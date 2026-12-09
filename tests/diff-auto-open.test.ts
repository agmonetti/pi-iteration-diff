import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { initTheme, type ExtensionAPI, type ExtensionContext, type TerminalInputHandler } from "@earendil-works/pi-coding-agent";
import { Container, ScrollView, TuiAltScreen, VStack, getKeybindings, matchesKey, stripTerminalSequences,
  type Component, type Terminal, type TuiMouseEvent } from "@earendil-works/pi-tui";
import iterationDiff from "../src/index.js";
import { DiffPanel } from "../src/ui/diff-panel.js";
import { defaultLimits } from "../src/snapshots/capture.js";
import { DEFAULT_SETTINGS, SETTINGS_ENTRY } from "../src/ui/diff-settings.js";
import { DOCK_WIDTH_FILE } from "../src/ui/dock-width-store.js";
import { KEYMAP_FILE, saveKeymap } from "../src/ui/keymap-store.js";
import { ResizableDockRoot } from "../src/ui/layout-adapter.js";
import { workspace } from "./fixtures/workspace.js";

class TestTerminal implements Terminal {
  columns = 120; rows = 24; kittyProtocolActive = false;
  input: (data: string) => void = () => {};
  start(onInput: (data: string) => void): void { this.input = onInput; }
  stop(): void {} async drainInput(): Promise<void> {}
  write(): void {} moveBy(): void {} hideCursor(): void {} showCursor(): void {}
  clearLine(): void {} clearFromCursor(): void {} clearScreen(): void {}
  setTitle(): void {} setProgress(): void {} setProgramStatus(): void {}
}

type Handler = (event: never, ctx: ExtensionContext) => unknown;
type Command = { handler: (args: string, ctx: ExtensionContext) => Promise<void> };
async function fixture(autoOpen: boolean, agentDir?: string, nonGit = false) {
  const dir = agentDir ?? await mkdtemp(join(tmpdir(), "diff-width-agent-"));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  initTheme("dark");
  const w = await workspace();
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, Command>();
  const shortcuts = new Map<string, (ctx: ExtensionContext) => Promise<void>>();
  let entries = [{ type: "custom", customType: SETTINGS_ENTRY, data: { version: 1, ...DEFAULT_SETTINGS, autoOpen } }];
  let failPersistence = false;
  const notifications: string[] = [];
  const pi = {
    on(name: string, handler: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); return () => {}; },
    registerCommand(name: string, command: Command) { commands.set(name, command); },
    getCommands: () => [...commands.keys()].map(name => ({ name })),
    appendEntry(customType: string, data: typeof entries[number]["data"]) {
      if (failPersistence) throw new Error("fixture storage failure");
      entries.push({ type: "custom", customType, data });
    },
  } as unknown as ExtensionAPI;
  const terminal = new TestTerminal();
  const tui = new TuiAltScreen(terminal);
  let foreignF7 = false;
  let foreignPresses = 0;
  const editor = { invalidate() {}, render: () => ["draft"], onExtensionShortcut(data: string) {
    if (!foreignF7 || !matchesKey(data, "f7")) return false;
    foreignPresses++;
    return true;
  } };
  const chat = new Container();
  tui.addChild(chat); tui.addChild(editor);
  const native = new VStack([new ScrollView(chat), new VStack([editor])]);
  tui.setLayoutRoot(native); tui.setFocus(editor);
  let widget: (Component & { dispose?: () => void }) | undefined;
  let opens = 0;
  let terminalInput: TerminalInputHandler | undefined;
  let draft = "existing draft";
  let writes = 0;
  let settingsKeys: string[] = [];
  const theme = { fg: (_r: string, text: string) => text, bg: (_r: string, text: string) => text, bold: (text: string) => text };
  const cwd = nonGit ? join(dir, "non-git") : w.root;
  if (nonGit) await mkdir(cwd);
  const ctx = { cwd, mode: "tui", isIdle: () => true,
    sessionManager: { getSessionId: () => "test-session", getBranch: () => entries },
    ui: { theme,
      async custom(factory: (tui: TuiAltScreen, theme: unknown, keys: unknown, done: () => void) => Component) {
        let done = false;
        const component = factory(tui, theme, {}, () => { done = true; });
        const previous = tui.getFocusedComponent();
        tui.setFocus(component);
        try {
          for (const key of settingsKeys) if (!terminalInput?.(key)?.consume) component.handleInput?.(key);
          component.handleInput?.("\x1b");
          assert.ok(done);
        } finally { tui.setFocus(previous); }
      },
      notify(message: string) { notifications.push(message); }, getEditorText: () => draft, setEditorText(text: string) { writes++; draft = text; },
      onTerminalInput(handler: TerminalInputHandler) {
        terminalInput = handler;
        return () => { terminalInput = undefined; };
      },
      setWidget(id: string, factory?: (tui: TuiAltScreen) => Component & { dispose?: () => void }) {
        if (id !== "iteration-diff") { factory?.(tui); return; }
        widget?.dispose?.(); widget = undefined;
        if (factory) { widget = factory(tui); opens++; }
      },
    },
  } as unknown as ExtensionContext;
  const dispatch = async (name: string, event: object = {}) => {
    for (const handler of handlers.get(name) ?? []) await handler(event as never, ctx);
  };
  iterationDiff(pi);
  await dispatch("session_start");
  shortcuts.set("f6", async () => {
    assert.deepEqual(terminalInput?.("\x1b[17~"), { consume: true });
    for (let i = 0; i < 100 && tui.getFocusedComponent() === editor; i++) await delay(20);
    assert.notEqual(tui.getFocusedComponent(), editor);
  });
  let sequence = 0;
  return { ctx, tui, terminal, editor, native, commands, shortcuts, handlers, dispatch, w,
    opens: () => opens, writes: () => writes, draft: () => draft,
    pressF7: () => terminalInput?.("\x1b[18~"),
    pressKey: (key: string) => terminalInput?.(key),
    bindForeignF7() { foreignF7 = true; },
    foreignPresses: () => foreignPresses,
    widgetOpen: () => widget !== undefined,
    entries: () => entries,
    failPersistence() { failPersistence = true; }, notifications,
    async settings(keys: string[]) { settingsKeys = keys; await commands.get("diff-settings")!.handler("", ctx); },
    async begin(grouped = false, write = true) {
      await dispatch("input", { text: "request", source: "interactive" });
      await dispatch("before_agent_start", { messageType: "user", prompt: "request" });
      await dispatch("message_start", { message: { role: "user", content: "request" } });
      if (grouped) await dispatch("input", { text: "queued", source: "interactive", streamingBehavior: "followUp" });
      if (write) await writeFile(join(cwd, "change.txt"), String(++sequence));
    },
    async finish(aborted = false) { await dispatch("agent_settled", { aborted }); },
    setBranch(autoOpen: boolean) { entries = [{ type: "custom", customType: SETTINGS_ENTRY,
      data: { version: 1, ...DEFAULT_SETTINGS, autoOpen } }]; },
    async close() {
      await dispatch("session_shutdown"); await w.close();
      if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
      if (!agentDir) await rm(dir, { recursive: true, force: true });
    },
  };
}

test("manual /diff focuses for keyboard navigation, closes to editor; F6 opens or refocuses", async () => {
  const f = await fixture(false);
  try {
    await f.begin(); await f.finish(); assert.equal(f.opens(), 0);
    assert.equal(f.commands.has("iteration-diff"), false);
    await f.commands.get("diff")!.handler("", f.ctx);
    const panel = f.tui.getFocusedComponent();
    assert.ok(panel && panel !== f.editor);
    panel.handleInput?.("\r");
    assert.match(panel.render(50).join("\n"), /@@/, "Enter navigates the diff immediately");
    await f.shortcuts.get("f6")!(f.ctx);
    assert.equal(f.opens(), 1); assert.equal(f.tui.getFocusedComponent(), panel);
    f.tui.setFocus(f.editor);
    await f.shortcuts.get("f6")!(f.ctx);
    assert.equal(f.tui.getFocusedComponent(), panel, "F6 refocuses an open dock");
    await f.commands.get("diff")!.handler("", f.ctx);
    assert.equal(f.tui.getFocusedComponent(), f.editor);
    await f.shortcuts.get("f6")!(f.ctx);
    assert.equal(f.opens(), 2); assert.notEqual(f.tui.getFocusedComponent(), f.editor);
    f.tui.getFocusedComponent()?.handleInput?.("\x1b");
    assert.equal(f.tui.getFocusedComponent(), f.editor, "Esc returns to editor");
    assert.equal(f.writes(), 0); assert.equal(f.draft(), "existing draft");
  } finally { await f.close(); }
});

test("F7 manually toggles the mounted dock from both focuses and suppresses auto-open for that iteration", async () => {
  const f = await fixture(true);
  try {
    await f.w.write("staged.txt", "preserve the index\n");
    await f.w.git("add", "--", "staged.txt");
    await f.begin();
    const before = await f.w.git("status", "--porcelain");
    const index = await readFile(join(f.w.root, ".git/index"));
    await f.commands.get("diff")!.handler("", f.ctx);
    assert.notEqual(f.tui.getFocusedComponent(), f.editor);
    assert.deepEqual(f.pressF7(), { consume: true });
    assert.equal(f.widgetOpen(), false);
    assert.equal(f.tui.getFocusedComponent(), f.editor);
    await f.finish();
    assert.equal(f.opens(), 1, "manual dismissal while capturing suppresses auto-open");
    assert.deepEqual(f.pressF7(), { consume: true });
    for (let i = 0; i < 100 && f.tui.getFocusedComponent() === f.editor; i++) await delay(20);
    assert.equal(f.opens(), 2);
    const panel = f.tui.getFocusedComponent()!;
    assert.notEqual(panel, f.editor);
    assert.match(panel.render(60).join("\n"), /change\.txt/);
    panel.handleInput?.("\t");
    assert.equal(f.tui.getFocusedComponent(), f.editor);
    assert.deepEqual(f.pressF7(), { consume: true });
    assert.equal(f.widgetOpen(), false);
    assert.equal((f.tui as unknown as { layoutRoot: Component }).layoutRoot, f.native);
    assert.equal(f.tui.getFocusedComponent(), f.editor);
    assert.equal(f.writes(), 0);
    assert.equal(f.draft(), "existing draft");
    assert.deepEqual(await f.w.git("status", "--porcelain"), before);
    assert.deepEqual(await readFile(join(f.w.root, ".git/index")), index);
    await f.dispatch("session_shutdown");
    assert.equal(f.pressF7(), undefined, "shutdown detaches the shortcut listener");
  } finally { await f.close(); }
});

test("F7 defers to another extension without opening or closing the dock", async () => {
  const f = await fixture(false);
  try {
    f.bindForeignF7();
    assert.deepEqual(f.pressF7(), { consume: true });
    assert.equal(f.foreignPresses(), 1, "the real press is delivered exactly once");
    assert.equal(f.opens(), 0);
    assert.match(f.notifications.join("\n"), /F7 is occupied by another extension/);
    await f.shortcuts.get("f6")!(f.ctx);
    assert.deepEqual(f.pressF7(), { consume: true });
    assert.equal(f.foreignPresses(), 2);
    assert.equal(f.widgetOpen(), true);
  } finally { await f.close(); }
});

test("a Pi action bound to F7 is reported and the key is not consumed", async () => {
  const bindings = getKeybindings();
  const previous = bindings.getUserBindings();
  bindings.setUserBindings({ ...previous, "tui.editor.cursorLeft": "f7" });
  try {
    const f = await fixture(false);
    try {
      assert.match(f.notifications.join("\n"), /F7 is bound to a Pi action/);
      assert.equal(f.pressF7(), undefined);
      assert.equal(f.opens(), 0);
      await f.shortcuts.get("f6")!(f.ctx);
      assert.equal(f.widgetOpen(), true);
    } finally { await f.close(); }
  } finally { bindings.setUserBindings(previous); }
});

test("JSON and settings keymaps apply without editing the draft; global changes wait for a new session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "diff-keys-agent-"));
  const enterMenu = ["\x1b[A", "\r"];
  try {
    saveKeymap({ "panel.close": ["x"], "nav.pageDown": ["p"] }, dir);
    const f = await fixture(false, dir);
    f.tui.start();
    try {
      await f.begin();
      for (let i = 0; i < 30; i++) await f.w.write(`added-${i}.txt`, "line\n");
      await f.finish();
      await f.shortcuts.get("f6")!(f.ctx);
      const panel = f.tui.getFocusedComponent()!;
      assert.ok(panel instanceof DiffPanel);
      const active = (): string | undefined => stripTerminalSequences(panel.render(90).join("\n")).match(/▏> .*added-\d+\.txt/)?.[0];
      const first = active(); assert.ok(first);
      f.terminal.input("\x1b[6~"); assert.equal(active(), first, "old PageDown does not reach Pi's dock paging shim");
      f.terminal.input("p"); assert.notEqual(active(), first, "remapped PageDown advances the dock cursor");
      const status = await f.w.git("status", "--porcelain");
      panel.handleInput?.("q"); assert.equal(f.widgetOpen(), true);
      // Capture F7 in the toggle row (without toggling), then replace it with F8.
      await f.settings([...enterMenu, "\x1b[B", "\r", "\x1b[18~", "\r", "\x1b[19~", "\x1b"]);
      assert.deepEqual(JSON.parse(await readFile(join(dir, KEYMAP_FILE), "utf8")).keybindings["global.toggle"], ["f8"]);
      assert.equal(f.opens(), 1); assert.equal(f.tui.getFocusedComponent(), panel);
      assert.equal(f.pressKey("\x1b[19~"), undefined, "global remap requires reload");
      assert.match(panel.render(90).join("\n"), /F7: toggle/);
      // Capture a conflicting append key, then replace close with y in the same dock.
      await f.settings([...enterMenu, "\x1b[B", "\x1b[B", "\r", "a", "y", "\x1b"]);
      assert.equal(f.tui.getFocusedComponent(), panel);
      panel.handleInput?.("x"); panel.handleInput?.("q");
      assert.equal(f.widgetOpen(), true);
      assert.equal(f.writes(), 0); assert.equal(f.draft(), "existing draft");
      assert.deepEqual(await f.w.git("status", "--porcelain"), status);
      panel.handleInput?.("y"); assert.equal(f.widgetOpen(), false);
      await f.dispatch("session_tree");
      await f.shortcuts.get("f6")!(f.ctx);
      f.tui.getFocusedComponent()?.handleInput?.("y"); assert.equal(f.widgetOpen(), false);
    } finally { f.tui.stop(); await f.close(); }
    const next = await fixture(false, dir);
    try {
      assert.equal(next.pressF7(), undefined);
      assert.deepEqual(next.pressKey("\x1b[19~"), { consume: true });
      for (let i = 0; i < 100 && next.tui.getFocusedComponent() === next.editor; i++) await delay(20);
      const panel = next.tui.getFocusedComponent()!;
      assert.notEqual(panel, next.editor);
      assert.match(panel.render(90).join("\n"), /F8: toggle/);
      panel.handleInput?.("x"); assert.equal(next.widgetOpen(), true);
      panel.handleInput?.("y"); assert.equal(next.widgetOpen(), false);
    } finally { await next.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

async function waitForPanel(panel: Component, pattern: RegExp): Promise<void> {
  const until = Date.now() + 4_000;
  let rendered: string;
  do {
    rendered = stripTerminalSequences(panel.render(90).join("\n"));
    if (pattern.test(rendered)) return;
    await delay(20);
  } while (Date.now() < until);
  assert.match(rendered, pattern);
}

test("grouping toggles on the same open Current view and restores on tree changes and reload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "diff-grouping-agent-"));
  try {
    const f = await fixture(false, dir);
    try {
      await f.w.write("z-tracked.txt", "before\n");
      await f.w.git("add", "--", "z-tracked.txt");
      await f.w.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "init");
      await f.begin();
      await f.w.write("z-tracked.txt", "after\n");
      await f.finish();
      const indexPath = join(f.w.root, ".git/index");
      const indexBefore = await readFile(indexPath);
      await f.shortcuts.get("f6")!(f.ctx);
      const panel = f.tui.getFocusedComponent()!;
      panel.handleInput?.("s");
      await waitForPanel(panel, /Current \(HEAD\)/);
      const before = panel.render(90);
      const toggleGrouping = ["\x1b[A", "\x1b[A", "\r"];
      await f.settings(toggleGrouping);
      await waitForPanel(panel, /Current \(HEAD\)[\s\S]*Tracked \(1 file\)[\s\S]*Untracked \(1 file\)/);
      assert.equal(f.tui.getFocusedComponent(), panel);
      assert.equal(f.opens(), 1);
      assert.equal(f.writes(), 0);
      assert.equal(f.draft(), "existing draft");
      await f.settings(toggleGrouping);
      assert.deepEqual(panel.render(90), before);
      // Only the latest toggle is allowed to update the panel.
      await f.settings(toggleGrouping);
      await f.settings(toggleGrouping);
      await f.settings(toggleGrouping);
      f.setBranch(false);
      await f.dispatch("session_tree");
      await f.shortcuts.get("f6")!(f.ctx);
      const reopened = f.tui.getFocusedComponent()!;
      reopened.handleInput?.("s");
      await waitForPanel(reopened, /Current \(HEAD\)[\s\S]*── Untracked/);
      assert.deepEqual(await readFile(indexPath), indexBefore);
    } finally { await f.close(); }
    const reloaded = await fixture(false, dir);
    try {
      await reloaded.begin(); await reloaded.finish();
      await reloaded.shortcuts.get("f6")!(reloaded.ctx);
      await waitForPanel(reloaded.tui.getFocusedComponent()!, /── Untracked \(1 file\)/);
    } finally { await reloaded.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("grouping is inert with a notice in non-Git workspaces", async () => {
  const f = await fixture(false, undefined, true);
  try {
    await f.settings(["\x1b[A", "\x1b[A", "\r"]);
    await f.begin(); await f.finish();
    await f.shortcuts.get("f6")!(f.ctx);
    const panel = f.tui.getFocusedComponent()!;
    await waitForPanel(panel, /Separate untracked files requires a Git repository\.[\s\S]*change\.txt/);
    assert.doesNotMatch(panel.render(90).join("\n"), /── (Tracked|Untracked) \(/);
  } finally { await f.close(); }
});

test("opt-in opens only final individual results, preserves focus and respects manual closure until next iteration", async () => {
  const f = await fixture(true);
  try {
    await f.begin(); assert.equal(f.opens(), 0);
    await f.finish(); assert.equal(f.opens(), 1);
    await f.finish(); assert.equal(f.opens(), 1, "duplicate settled does not replace an open dock");
    assert.equal(f.tui.getFocusedComponent(), f.editor, "auto-open does not steal focus");
    await f.commands.get("diff")!.handler("", f.ctx);
    await f.finish(); assert.equal(f.opens(), 1);
    await f.begin();
    await f.commands.get("diff")!.handler("", f.ctx);
    await f.commands.get("diff")!.handler("", f.ctx);
    await f.finish(); assert.equal(f.opens(), 2, "manual close while capturing suppresses automatic reopen");
    await f.begin(); await f.finish(); assert.equal(f.opens(), 3);
    assert.equal(f.writes(), 0); assert.equal(f.draft(), "existing draft");
  } finally { await f.close(); }
});

test("commit-only and conversation iterations stay closed; manual empty view still works", async () => {
  const f = await fixture(true);
  try {
    await writeFile(join(f.ctx.cwd, "README.md"), "pre-existing change\n");
    execFileSync("git", ["-C", f.ctx.cwd, "add", "--", "README.md"]);
    await f.begin(false, false);
    execFileSync("git", ["-C", f.ctx.cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "pre-existing change"]);
    await f.finish();
    assert.equal(f.opens(), 0, "committing existing content does not create an iteration delta");
    await f.begin(false, false); await f.finish();
    assert.equal(f.opens(), 0, "conversation without file changes does not auto-open");
    assert.equal(f.tui.getFocusedComponent(), f.editor);
    assert.equal(f.writes(), 0); assert.equal(f.draft(), "existing draft");
    await f.commands.get("diff")!.handler("", f.ctx);
    assert.equal(f.opens(), 1, "manual /diff still opens the empty result");
    assert.match(f.tui.getFocusedComponent()!.render(60).join("\n"), /No changes/);
    await f.commands.get("diff")!.handler("", f.ctx);
    await f.begin(); await f.finish();
    assert.equal(f.opens(), 2, "a later text delta still auto-opens");
    assert.equal(f.tui.getFocusedComponent(), f.editor);
  } finally { await f.close(); }
});

test("already open dock remains open and refreshes after an empty iteration", async () => {
  const f = await fixture(true);
  try {
    await f.begin(); await f.finish();
    assert.equal(f.opens(), 1);
    await f.begin(false, false); await f.finish();
    assert.equal(f.opens(), 1);
    assert.equal(f.tui.getFocusedComponent(), f.editor);
    assert.equal(f.writes(), 0); assert.equal(f.draft(), "existing draft");
    await f.shortcuts.get("f6")!(f.ctx);
    assert.match(f.tui.getFocusedComponent()!.render(60).join("\n"), /No changes/);
  } finally { await f.close(); }
});

test("auto-open with oversized PNG/PDF/2MiB text and internal config link retains editor and draft", async () => {
  const f = await fixture(true);
  try {
    await writeFile(join(f.ctx.cwd, "wallpaper.png"), Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(1024 * 1024),
    ]));
    await writeFile(join(f.ctx.cwd, "manual.pdf"), Buffer.concat([
      Buffer.from("%PDF-1.7\n"), Buffer.alloc(defaultLimits.maxFileBytes + 128),
    ]));
    await writeFile(join(f.ctx.cwd, "large-doc.txt"), "x".repeat(2 * 1024 * 1024));
    await writeFile(join(f.ctx.cwd, "theme.conf"), "theme\n");
    await symlink("theme.conf", join(f.ctx.cwd, "active.conf"));
    await f.begin();
    assert.equal(f.opens(), 0);
    await f.finish();
    assert.equal(f.opens(), 1);
    assert.equal(f.tui.getFocusedComponent(), f.editor);
    assert.equal(f.writes(), 0);
    assert.equal(f.draft(), "existing draft");
    await f.commands.get("diff")!.handler("", f.ctx);
    await writeFile(join(f.ctx.cwd, "too-large.txt"), "x".repeat(defaultLimits.maxFileBytes + 1));
    await f.begin(); await f.finish();
    assert.equal(f.opens(), 1, "oversized text above maxFileBytes must still block opening");
  } finally { await f.close(); }
});

test("auto-open tolerates binary assets without stealing focus or changing the draft", async () => {
  const f = await fixture(true);
  try {
    await writeFile(join(f.ctx.cwd, "image.png"), Buffer.from([137, 80, 78, 71, 0, 255]));
    await f.begin();
    assert.equal(f.opens(), 0);
    await f.finish();
    assert.equal(f.opens(), 1);
    assert.equal(f.tui.getFocusedComponent(), f.editor);
    assert.equal(f.writes(), 0);
    assert.equal(f.draft(), "existing draft");
  } finally { await f.close(); }
});

for (const outcome of ["grouped", "aborted", "failed"] as const) {
  test(`auto-open rejects ${outcome} windows`, async () => {
    const f = await fixture(true);
    try {
      await f.begin(outcome === "grouped");
      if (outcome === "failed") await f.dispatch("turn_end", { outcome: "error" });
      await f.finish(outcome === "aborted");
      assert.equal(f.opens(), 0);
    } finally { await f.close(); }
  });
}

test("shutdown or branch change while automatic root validation awaits cannot mount stale UI", async () => {
  for (const action of ["session_shutdown", "session_tree"]) {
    const f = await fixture(true);
    try {
      await f.begin();
      const settled = f.handlers.get("agent_settled")!;
      await settled[0]!({ aborted: false } as never, f.ctx);
      const opening = settled[1]!({ aborted: false } as never, f.ctx);
      f.setBranch(false);
      await f.dispatch(action);
      await opening;
      assert.equal(f.opens(), 0);
    } finally { await f.close(); }
  }
});

test("explicit SettingsList consent persists; Off during pending automatic opening cancels it", async () => {
  const f = await fixture(false);
  const down = "\x1b[B";
  try {
    await f.settings([down, down, down, down, down, "\r"]);
    assert.equal(f.entries().at(-1)!.data.autoOpen, true);
    assert.equal(f.opens(), 0, "consent is not retroactive opening");
    await f.begin();
    const settled = f.handlers.get("agent_settled")!;
    await settled[0]!({ aborted: false } as never, f.ctx);
    const opening = settled[1]!({ aborted: false } as never, f.ctx);
    await f.settings([down, down, down, down, down, "\r"]);
    await opening;
    assert.equal(f.entries().at(-1)!.data.autoOpen, false);
    assert.equal(f.opens(), 0);
    assert.equal(f.writes(), 0);
  } finally { await f.close(); }
});

test("auto-open persists locally across sessions and can be disabled", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "diff-auto-open-shared-"));
  const toggle = Array(5).fill("\x1b[B").concat("\r");
  try {
    const first = await fixture(false, agentDir);
    try {
      await first.settings(toggle);
      assert.equal(JSON.parse(await readFile(join(agentDir, DOCK_WIDTH_FILE), "utf8")).autoOpen, true);
    } finally { await first.close(); }
    const second = await fixture(false, agentDir);
    try {
      await second.begin(); await second.finish();
      assert.equal(second.opens(), 1);
      assert.equal(second.tui.getFocusedComponent(), second.editor);
      await second.settings(toggle);
      assert.equal(JSON.parse(await readFile(join(agentDir, DOCK_WIDTH_FILE), "utf8")).autoOpen, false);
    } finally { await second.close(); }
    const third = await fixture(true, agentDir);
    try {
      await third.begin(); await third.finish();
      assert.equal(third.opens(), 0, "local opt-out overrides an older branch opt-in");
    } finally { await third.close(); }
  } finally { await rm(agentDir, { recursive: true, force: true }); }
});
test("settings adopts inherited Auto-open On when the local preference is legacy", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "diff-auto-open-legacy-"));
  try {
    await writeFile(join(agentDir, DOCK_WIDTH_FILE), JSON.stringify({
      version: 1, dockWidth: 55.00000000000001, rememberWidth: true,
    }));
    const f = await fixture(true, agentDir);
    try {
      await f.settings([]);
      assert.equal(JSON.parse(await readFile(join(agentDir, DOCK_WIDTH_FILE), "utf8")).autoOpen, true);
    } finally { await f.close(); }
  } finally { await rm(agentDir, { recursive: true, force: true }); }
});

test("manual open then close supersedes pending automatic open", async () => {
  const f = await fixture(true);
  try {
    await f.begin();
    const settled = f.handlers.get("agent_settled")!;
    await settled[0]!({ aborted: false } as never, f.ctx);
    const opening = settled[1]!({ aborted: false } as never, f.ctx);
    await f.commands.get("diff")!.handler("", f.ctx);
    assert.notEqual(f.tui.getFocusedComponent(), f.editor);
    await f.commands.get("diff")!.handler("", f.ctx);
    await opening;
    await f.finish();
    assert.equal(f.opens(), 1);
    assert.equal(f.tui.getFocusedComponent(), f.editor);
  } finally { await f.close(); }
});

test("Remember width persists resize only when On; branch restoration resets defaults and consent", async () => {
  const f = await fixture(false);
  const ratio = () => (f.tui as unknown as { layoutRoot: ResizableDockRoot }).layoutRoot.dockRatio;
  try {
    await f.shortcuts.get("f6")!(f.ctx);
    f.tui.getFocusedComponent()!.handleInput!(">");
    const saved = ratio();
    assert.ok(saved > 0.45);
    assert.equal(f.entries().at(-1)!.data.dockWidth, saved * 100);
    await f.commands.get("diff")!.handler("", f.ctx);
    await f.shortcuts.get("f6")!(f.ctx);
    assert.equal(ratio(), saved);
    await f.settings(Array(4).fill("\x1b[B").concat("\r"));
    assert.equal(f.entries().at(-1)!.data.rememberWidth, false);
    const count = f.entries().length;
    f.tui.getFocusedComponent()!.handleInput!(">");
    assert.ok(ratio() > saved);
    await f.commands.get("diff")!.handler("", f.ctx);
    assert.equal(f.entries().length, count, "transient width was not persisted");
    await f.shortcuts.get("f6")!(f.ctx);
    assert.equal(ratio(), 0.45, "Off uses default on next opening");
    f.setBranch(false);
    await f.dispatch("session_tree");
    await f.shortcuts.get("f6")!(f.ctx);
    assert.equal(ratio(), 0.45, "Off restores default even with a saved global width");
    await f.settings(Array(4).fill("\x1b[B").concat("\r")); // On
    f.failPersistence();
    f.tui.getFocusedComponent()!.handleInput!(">");
    await f.commands.get("diff")!.handler("", f.ctx);
    assert.equal(f.tui.getFocusedComponent(), f.editor, "storage failure cannot prevent cleanup");
    assert.ok(f.notifications.some(text => text.includes("could not be saved")));
    assert.equal(f.writes(), 0);
  } finally { await f.close(); }
});

test("width and Remember follow the user across branches, sessions, projects and process restarts", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "diff-width-shared-"));
  try {
    const first = await fixture(false, agentDir);
    try {
      await assert.rejects(stat(join(agentDir, DOCK_WIDTH_FILE)), { code: "ENOENT" });
      await first.shortcuts.get("f6")!(first.ctx);
      first.tui.getFocusedComponent()!.handleInput!(">");
      const saved = (first.tui as unknown as { layoutRoot: ResizableDockRoot }).layoutRoot.dockRatio;
      first.setBranch(false);
      await first.dispatch("session_tree");
      await first.shortcuts.get("f6")!(first.ctx);
      assert.equal((first.tui as unknown as { layoutRoot: ResizableDockRoot }).layoutRoot.dockRatio, saved);
      assert.equal(first.entries().at(-1)!.data.autoOpen, false);
      const before = (await stat(join(agentDir, DOCK_WIDTH_FILE))).mtimeMs;
      await first.commands.get("diff")!.handler("", first.ctx);
      assert.equal((await stat(join(agentDir, DOCK_WIDTH_FILE))).mtimeMs, before, "unchanged width does not rewrite");
    } finally { await first.close(); }
    let configured = 0;
    const second = await fixture(false, agentDir); // fresh extension + workspace, same agent dir
    try {
      await second.shortcuts.get("f6")!(second.ctx);
      assert.ok((second.tui as unknown as { layoutRoot: ResizableDockRoot }).layoutRoot.dockRatio > 0.45);
      await second.settings(["\r", "\x1b[C", "\r"]);
      configured = (second.tui as unknown as { layoutRoot: ResizableDockRoot }).layoutRoot.dockRatio;
      assert.equal(JSON.parse(await readFile(join(agentDir, DOCK_WIDTH_FILE), "utf8")).dockWidth, configured * 100);
      const moduleUrl = pathToFileURL(join(process.cwd(), "src/ui/dock-width-store.ts")).href;
      const restarted = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
        `import { loadDockWidth } from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify(loadDockWidth()))`],
      { env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, encoding: "utf8" });
      assert.equal(JSON.parse(restarted).value.dockWidth, configured * 100, "fresh Node process reads saved width");
      await second.settings(Array(4).fill("\x1b[B").concat("\r")); // Off
      assert.equal(JSON.parse(await readFile(join(agentDir, DOCK_WIDTH_FILE), "utf8")).dockWidth, configured * 100);
      await second.commands.get("diff")!.handler("", second.ctx);
      await second.shortcuts.get("f6")!(second.ctx);
      assert.equal((second.tui as unknown as { layoutRoot: ResizableDockRoot }).layoutRoot.dockRatio, 0.45);
      await second.commands.get("diff")!.handler("", second.ctx);
    } finally { await second.close(); }
    const third = await fixture(false, agentDir);
    try {
      await third.shortcuts.get("f6")!(third.ctx);
      assert.equal((third.tui as unknown as { layoutRoot: ResizableDockRoot }).layoutRoot.dockRatio, 0.45);
      await third.settings(Array(4).fill("\x1b[B").concat("\r")); // On
      await third.commands.get("diff")!.handler("", third.ctx);
      await third.shortcuts.get("f6")!(third.ctx);
      assert.equal((third.tui as unknown as { layoutRoot: ResizableDockRoot }).layoutRoot.dockRatio, configured);
    } finally { await third.close(); }
  } finally { await rm(agentDir, { recursive: true, force: true }); }
});

test("Maximized full view persists per user and hides the native column only while the dock holds focus", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "diff-maximized-e2e-"));
  const f = await fixture(false, agentDir);
  f.tui.start();
  try {
    await f.settings([...Array(6).fill("\x1b[B"), "\r"]); // Maximized: On
    assert.equal(f.entries().at(-1)!.data.maximized, true, "branch entry records the opt-in");
    assert.equal(JSON.parse(await readFile(join(agentDir, DOCK_WIDTH_FILE), "utf8")).maximized, true);
    await f.shortcuts.get("f6")!(f.ctx);
    const root = (f.tui as unknown as { layoutRoot: ResizableDockRoot }).layoutRoot;
    assert.equal(root.dockRatio, 0.45, "maximized never rewrites the stored width");
    assert.equal(root.getDockWidth(120), 120, "focused dock takes the full view");
    f.tui.renderNow(true);
    const screen = (): string[] => f.tui.getScreenLines().map(stripTerminalSequences);
    assert.ok(!screen().some(line => line.includes("draft")), "maximized hides the editor while focused");
    f.tui.getFocusedComponent()?.handleInput?.("\x1b");
    f.tui.renderNow(true);
    assert.ok(screen().some(line => line.includes("draft")), "Esc restores the native layout");
    assert.equal(f.widgetOpen(), false, "Esc dismisses the maximized dock entirely");
    f.setBranch(false);
    await f.dispatch("session_tree");
    await f.shortcuts.get("f6")!(f.ctx);
    assert.equal((f.tui as unknown as { layoutRoot: ResizableDockRoot }).layoutRoot.isMaximized, true,
      "maximized follows the user across branches");
  } finally { f.tui.stop(); await f.close(); await rm(agentDir, { recursive: true, force: true }); }
});

test("auto-open with Maximized full view opens focused on the full-width dock", async () => {
  const f = await fixture(true);
  try {
    f.setBranch(true); // Auto-open: On
    f.entries()[0]!.data.maximized = true;
    await f.dispatch("session_tree");
    await f.begin(); await f.finish();
    assert.equal(f.opens(), 1);
    assert.notEqual(f.tui.getFocusedComponent(), f.editor, "maximized auto-open takes dock focus by consent");
    const root = (f.tui as unknown as { layoutRoot: ResizableDockRoot }).layoutRoot;
    assert.equal(root.getDockWidth(120), 120, "auto-opened dock fills the pane immediately");
    assert.equal(root.dockRatio, 0.45, "stored width survives the maximized opening");
    f.tui.getFocusedComponent()?.handleInput?.("\x1b");
    assert.equal(f.tui.getFocusedComponent(), f.editor, "Esc closes the maximized dock to the editor");
    assert.equal(f.widgetOpen(), false, "Esc dismisses the dock entirely");
    assert.equal(f.writes(), 0);
    assert.equal(f.draft(), "existing draft");
    await f.shortcuts.get("f6")!(f.ctx);
    assert.equal(f.opens(), 2, "F6 reopens the dock maximized");
    assert.notEqual(f.tui.getFocusedComponent(), f.editor);
    const reopened = (f.tui as unknown as { layoutRoot: ResizableDockRoot }).layoutRoot;
    assert.equal(reopened.getDockWidth(120), 120, "F6 toggles the maximized view back");
  } finally { await f.close(); }
});

test("separator drag writes once on release, not on each motion", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "diff-width-mouse-"));
  const f = await fixture(false, agentDir);
  try {
    await f.shortcuts.get("f6")!(f.ctx);
    const panel = f.tui.getFocusedComponent()!;
    const mouse = (type: TuiMouseEvent["type"], width: number): TuiMouseEvent => ({
      type, button: "left", x: 0, y: 3, screenX: 60, screenY: 3, width, height: 24,
      ctrl: false, alt: false, shift: false,
    });
    panel.handleMouse?.(mouse("press", 54));
    panel.handleMouse?.(mouse("drag", 59));
    await assert.rejects(stat(join(agentDir, DOCK_WIDTH_FILE)), { code: "ENOENT" });
    panel.handleMouse?.(mouse("drag", 60));
    panel.handleMouse?.(mouse("release", 60));
    assert.equal(JSON.parse(await readFile(join(agentDir, DOCK_WIDTH_FILE), "utf8")).dockWidth, 50);
  } finally { await f.close(); await rm(agentDir, { recursive: true, force: true }); }
});

test("missing global config uses legacy branch; invalid or inaccessible config falls back safely", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "diff-width-invalid-"));
  try {
    let f = await fixture(false, agentDir);
    try {
      f.setBranch(false);
      f.entries()[0]!.data.dockWidth = 53; // M3.5 legacy branch, no global file
      await f.dispatch("session_tree");
      await f.shortcuts.get("f6")!(f.ctx);
      assert.equal((f.tui as unknown as { layoutRoot: ResizableDockRoot }).layoutRoot.dockRatio, 0.53);
      assert.equal(JSON.parse(await readFile(join(agentDir, DOCK_WIDTH_FILE), "utf8")).dockWidth, 53);
    } finally { await f.close(); }
    await writeFile(join(agentDir, DOCK_WIDTH_FILE), JSON.stringify({ version: 1, dockWidth: 900, rememberWidth: true }));
    f = await fixture(false, agentDir);
    try {
      await f.shortcuts.get("f6")!(f.ctx);
      assert.equal((f.tui as unknown as { layoutRoot: ResizableDockRoot }).layoutRoot.dockRatio, 0.45);
      assert.ok(f.notifications.some(text => text.includes("invalid or inaccessible")));
    } finally { await f.close(); }
    await rm(join(agentDir, DOCK_WIDTH_FILE));
    await mkdir(join(agentDir, DOCK_WIDTH_FILE));
    f = await fixture(false, agentDir);
    try {
      await f.shortcuts.get("f6")!(f.ctx);
      assert.equal((f.tui as unknown as { layoutRoot: ResizableDockRoot }).layoutRoot.dockRatio, 0.45);
      assert.ok(f.notifications.some(text => text.includes("invalid or inaccessible")));
      f.tui.getFocusedComponent()!.handleInput!(">");
      assert.ok(f.notifications.some(text => text.includes("Local diff preferences could not be saved")));
    } finally { await f.close(); }
  } finally { await rm(agentDir, { recursive: true, force: true }); }
});

test("layout updates dock width on hot settings change without altering editor draft", async () => {
  const f = await fixture(false);
  try {
    await f.begin();
    await f.finish();
    await f.shortcuts.get("f6")!(f.ctx);
    assert.equal(f.opens(), 1);

    const inspectedTui = f.tui as unknown as { layoutRoot: ResizableDockRoot };
    const root = inspectedTui.layoutRoot;
    assert.equal(root.dockRatio, 0.45);

    const initialDraft = f.draft();
    const initialWrites = f.writes();

    // Enter settings: item 0 is dockWidth. Enter edit mode (\r), left arrow twice (45% -> 43%), Enter (\r) confirms.
    await f.settings(["\r", "\x1b[D", "\x1b[D", "\r"]);

    // 1. Layout updated in-place
    assert.equal(root.dockRatio, 0.43);
    // 2. Editor draft completely unchanged
    assert.equal(f.draft(), initialDraft);
    assert.equal(f.writes(), initialWrites);
    // 3. Persisted to session branch
    assert.equal(f.entries().at(-1)!.data.dockWidth, 43);
  } finally {
    await f.close();
  }
});

test("submitting a new editor message auto-closes the open dock and frees the full conversation width", async () => {
  const f = await fixture(true);
  try {
    // Iteration 1: with file change -> auto-opens
    await f.begin(false, true);
    await f.finish();
    assert.equal(f.widgetOpen(), true, "Dock should auto-open after iteration with changes");

    // User submits next message (input event)
    await f.dispatch("input", { text: "next question", source: "interactive" });

    // Dock should now be closed immediately
    assert.equal(f.widgetOpen(), false, "Dock should close on user input");

    // Iteration 2: conversation only (no file changes)
    await f.dispatch("before_agent_start", { messageType: "user", prompt: "next question" });
    await f.dispatch("message_start", { message: { role: "user", content: "next question" } });
    await f.finish();

    // Dock remains closed because there were no net changes
    assert.equal(f.widgetOpen(), false, "Dock remains closed on changeless iteration");
  } finally {
    await f.close();
  }
});

test("wrapLines setting persists globally in iteration-diff.json across sessions", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "diff-wrap-agent-"));
  try {
    let f = await fixture(false, agentDir);
    try {
      // SETTING_ITEMS: 0 dockWidth, 1 lineNumbers, 2 filePaths, 3 collapseFiles,
      // 4 rememberWidth, 5 autoOpen, 6 maximized, 7 wrapLines
      await f.settings(["\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", " "]);
    } finally {
      await f.close();
    }

    const saved = JSON.parse(await readFile(join(agentDir, DOCK_WIDTH_FILE), "utf8"));
    assert.equal(saved.wrapLines, true);

    f = await fixture(false, agentDir);
    try {
      await f.begin();
      await f.finish();
      await f.shortcuts.get("f6")!(f.ctx);
      const panel = f.tui.getFocusedComponent() as unknown as { getPreferences(): { wrapLines: boolean } };
      assert.equal(panel.getPreferences().wrapLines, true, "New session should inherit wrapLines: true");
    } finally {
      await f.close();
    }
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});
