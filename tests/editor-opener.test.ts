import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { initTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, ScrollView, TuiAltScreen, VStack, stripTerminalSequences, type Component, type Terminal } from "@earendil-works/pi-tui";
import type { DiffRow } from "../src/diffs/iteration-diff.js";
import iterationDiff from "../src/index.js";
import { DiffPanel, localizeNotice } from "../src/ui/diff-panel.js";
import { DEFAULT_SETTINGS, SETTINGS_ENTRY, parseSettings } from "../src/ui/diff-settings.js";
import { buildEditorCommand, openInExternalEditor, parseEditorCommand, type EditorSpawner, type EditorTui } from "../src/ui/editor-opener.js";
import { workspace } from "./fixtures/workspace.js";

class TestTerminal implements Terminal {
  columns = 120; rows = 24; kittyProtocolActive = false;
  start(): void {} stop(): void {} async drainInput(): Promise<void> {}
  write(): void {} moveBy(): void {} hideCursor(): void {} showCursor(): void {}
  clearLine(): void {} clearFromCursor(): void {} clearScreen(): void {}
  setTitle(): void {} setProgress(): void {} setProgramStatus(): void {}
}

test("parseEditorCommand and buildEditorCommand handle quotes, GUI editors and terminal editors at exact lines", () => {
  assert.deepEqual(parseEditorCommand(`"code" --reuse-window`), { binary: "code", baseArgs: ["--reuse-window"] });
  assert.deepEqual(buildEditorCommand("code --reuse-window", "/repo/a.ts", 42), {
    binary: "code", args: ["--reuse-window", "--goto", "/repo/a.ts:42"], isGui: true,
  });
  assert.deepEqual(buildEditorCommand("zed", "/repo/a.ts", 12), {
    binary: "zed", args: ["/repo/a.ts:12"], isGui: true,
  });
  assert.deepEqual(buildEditorCommand("idea", "/repo/a.ts", 7), {
    binary: "idea", args: ["--line", "7", "/repo/a.ts"], isGui: true,
  });
  assert.deepEqual(buildEditorCommand("nvim", "/repo/a.ts", 99), {
    binary: "nvim", args: ["+99", "/repo/a.ts"], isGui: false,
  });
  assert.deepEqual(buildEditorCommand("hx", "/repo/a.ts", 5), {
    binary: "hx", args: ["/repo/a.ts:5"], isGui: false,
  });
  assert.deepEqual(buildEditorCommand("custom-ed", "/repo/a.ts", 5), {
    binary: "custom-ed", args: ["/repo/a.ts"], isGui: false,
  });
});

test("openInExternalEditor validates workspace containment, handles GUI detached and terminal TUI suspend/resume", async () => {
  const w = await workspace();
  try {
    await mkdir(join(w.root, "src"), { recursive: true });
    await w.write("src/app.ts", "line 1\nline 2\n");
    const calls: string[] = [];
    const tui: EditorTui = {
      stop() { calls.push("stop"); },
      start() { calls.push("start"); },
      requestRender(force) { calls.push(`render:${String(force)}`); },
    };
    const spawned: Array<{ kind: "gui" | "term"; binary: string; args: readonly string[] }> = [];
    const spawner: EditorSpawner = {
      spawnGui(binary, args) { spawned.push({ kind: "gui", binary, args }); return true; },
      spawnTerminal(binary, args) { spawned.push({ kind: "term", binary, args }); return { status: 0 }; },
    };

    // Missing editor env
    assert.match(String(openInExternalEditor(w.root, "src/app.ts", 2, tui, {}, spawner)), /No \$VISUAL or \$EDITOR/);
    // Path traversal rejected
    assert.match(String(openInExternalEditor(w.root, "../outside.ts", 1, tui, { EDITOR: "nvim" }, spawner)), /outside workspace/);
    // Deleted/missing file rejected
    assert.match(String(openInExternalEditor(w.root, "missing.ts", 1, tui, { EDITOR: "nvim" }, spawner)), /does not exist/);

    // GUI editor opens detached without touching TUI
    assert.equal(openInExternalEditor(w.root, "src/app.ts", 2, tui, { VISUAL: "code" }, spawner), true);
    assert.deepEqual(calls, []);
    assert.equal(spawned[0]?.kind, "gui");
    assert.deepEqual(spawned[0]?.args, ["--goto", `${join(w.root, "src/app.ts")}:2`]);

    // Terminal editor suspends TUI via stop(), runs, and always resumes start() + render(true)
    assert.equal(openInExternalEditor(w.root, "src/app.ts", 2, tui, { EDITOR: "nvim" }, spawner), true);
    assert.deepEqual(calls, ["stop", "start", "render:true"]);
    assert.equal(spawned[1]?.kind, "term");
    assert.deepEqual(spawned[1]?.args, ["+2", join(w.root, "src/app.ts")]);
  } finally { await w.close(); }
});

test("DiffPanel hotkey o passes file path and exact line number for rows, hunks and side-by-side rows", () => {
  const opened: Array<{ path: string; line?: number }> = [];
  const notices: string[] = [];
  const rows: DiffRow[] = [
    { kind: "hunk", text: "@@ -10,2 +15,3 @@" },
    { kind: "removed", oldLine: 10, text: "old" },
    { kind: "added", newLine: 15, text: "new" },
  ];
  const panel = new DiffPanel({
    render() {}, editor() {}, close() {}, style: (_r, t) => t,
    openInEditor(path, line) { opened.push({ path, line }); return true; },
    notify(m) { notices.push(m); },
  });
  panel.setView({
    key: "open-test",
    title: "Última iteración",
    notices: [],
    files: [{ path: "src/app.ts", kind: "modified", added: 1, removed: 1, getRows: () => rows }],
  });

  // On file header: opens file with undefined line
  panel.handleInput("o");
  assert.deepEqual(opened.at(-1), { path: "src/app.ts", line: undefined });

  // Expand, move to hunk header: extracts +15
  panel.handleInput("\r");
  panel.handleInput("\x1b[B"); // hunk
  panel.handleInput("o");
  assert.deepEqual(opened.at(-1), { path: "src/app.ts", line: 15 });

  // Move to removed row (oldLine 10) and added row (newLine 15)
  panel.handleInput("\x1b[B"); // removed
  panel.handleInput("o");
  assert.deepEqual(opened.at(-1), { path: "src/app.ts", line: 10 });
  panel.handleInput("\x1b[B"); // added
  panel.handleInput("o");
  assert.deepEqual(opened.at(-1), { path: "src/app.ts", line: 15 });
  assert.ok(notices.at(-1)?.includes("Opened src/app.ts:15"));
});

test("empty-capture notice hints pressing s, and fallbackToCurrent loads Current (HEAD) automatically", async () => {
  assert.ok(localizeNotice("No hay una captura de iteración disponible.").includes("Press s for Current (HEAD)"));
  assert.equal(parseSettings({ version: 1, ...DEFAULT_SETTINGS, fallbackToCurrent: true })?.fallbackToCurrent, true);
  assert.equal(parseSettings({ version: 1, ...DEFAULT_SETTINGS, fallbackToCurrent: "yes" }), undefined);

  initTheme("dark");
  const agentDir = await mkdtemp(join(tmpdir(), "pi-diff-fallback-cur-"));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const w = await workspace();
  type Handler = (event: never, ctx: ExtensionContext) => unknown;
  type Command = { handler: (args: string, ctx: ExtensionContext) => Promise<void> };
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, Command>();
  const tui = new TuiAltScreen(new TestTerminal());
  const editor: Component = { invalidate() {}, render: () => ["draft"] };
  const chat = new Container();
  tui.addChild(chat); tui.addChild(editor);
  tui.setLayoutRoot(new VStack([new ScrollView(chat), new VStack([editor])]));
  tui.setFocus(editor);
  let widget: (Component & { dispose?: () => void }) | undefined;
  const theme = { fg: (_r: string, text: string) => text, bg: (_r: string, text: string) => text, bold: (text: string) => text };
  const ctx = {
    cwd: w.root, mode: "tui", isIdle: () => true,
    sessionManager: {
      getSessionId: () => "fallback-cur",
      getBranch: () => [{ type: "custom", customType: SETTINGS_ENTRY, data: { version: 1, ...DEFAULT_SETTINGS, fallbackToCurrent: true } }],
    },
    ui: {
      theme, notify() {}, getEditorText: () => "", setEditorText() {},
      setWidget(_id: string, factory?: (tui: TuiAltScreen) => Component & { dispose?: () => void }) {
        widget?.dispose?.();
        widget = factory ? factory(tui) : undefined;
      },
    },
  } as unknown as ExtensionContext;
  const pi = {
    on(name: string, handler: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); return () => {}; },
    registerCommand(name: string, command: Command) { commands.set(name, command); },
    registerShortcut() {},
    getCommands: () => [...commands.keys()].map(name => ({ name })),
    appendEntry() {},
  } as unknown as ExtensionAPI;
  const dispatch = async (name: string, event: object = {}) => {
    for (const handler of handlers.get(name) ?? []) await handler(event as never, ctx);
  };

  try {
    await w.write("dirty.ts", "v1\n");
    await w.git("add", "--", "dirty.ts");
    await w.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "init");
    await writeFile(join(w.root, "dirty.ts"), "v2\n");

    iterationDiff(pi);
    await dispatch("session_start");
    // Open /diff immediately without any iteration capture!
    await commands.get("diff")!.handler("", ctx);
    await new Promise(resolve => setTimeout(resolve, 250));
    const screen = tui.getFocusedComponent()!.render(120).map(stripTerminalSequences).join("\n");
    assert.ok(screen.includes("DIFF · Current (HEAD)"));
    assert.ok(screen.includes("dirty.ts"));
  } finally {
    await dispatch("session_shutdown");
    await w.close();
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(agentDir, { recursive: true, force: true });
  }
});
