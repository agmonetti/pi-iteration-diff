import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { initTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, ScrollView, TuiAltScreen, VStack, stripTerminalSequences, type Component, type Terminal, type TUI } from "@earendil-works/pi-tui";
import iterationDiff from "../src/index.js";
import { DiffPanel } from "../src/ui/diff-panel.js";
import { DEFAULT_SETTINGS, SETTINGS_ENTRY } from "../src/ui/diff-settings.js";
import { workspace } from "./fixtures/workspace.js";

class TestTerminal implements Terminal {
  constructor(public columns = 120, public rows = 24) {}
  kittyProtocolActive = false;
  start(): void {} stop(): void {} async drainInput(): Promise<void> {}
  write(): void {} moveBy(): void {} hideCursor(): void {} showCursor(): void {}
  clearLine(): void {} clearFromCursor(): void {} clearScreen(): void {}
  setTitle(): void {} setProgress(): void {} setProgramStatus(): void {}
}

type FallbackMode = "narrow" | "regular" | "occupied";

async function modalFixture(mode: FallbackMode, autoOpen = false) {
  initTheme("dark");
  const agentDir = await mkdtemp(join(tmpdir(), "pi-diff-modal-agent-"));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const w = await workspace();

  type Handler = (event: never, ctx: ExtensionContext) => unknown;
  type Command = { handler: (args: string, ctx: ExtensionContext) => Promise<void> };
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, Command>();

  const terminal = new TestTerminal(mode === "narrow" ? 72 : 120, 24);
  const tui = mode === "regular"
    ? ({ terminal, children: [], addChild() {}, requestRender() {}, setFocus() {} } as unknown as TUI)
    : new TuiAltScreen(terminal);
  const editor: Component = { invalidate() {}, render: () => ["draft"] };
  const chat = new Container();
  tui.addChild(chat); tui.addChild(editor);
  const foreignRoot = new Container();
  if (tui instanceof TuiAltScreen) {
    tui.setLayoutRoot(mode === "occupied" ? foreignRoot : new VStack([new ScrollView(chat), new VStack([editor])]));
    tui.setFocus(editor);
  }

  let draft = "keep me";
  let modalCalls = 0;
  let modalPanel: Component | undefined;
  let modalDone = false;
  let widget: (Component & { dispose?: () => void }) | undefined;
  const notifications: string[] = [];
  const theme = { fg: (_r: string, text: string) => text, bg: (_r: string, text: string) => text, bold: (text: string) => text };
  let modalAction: ((panel: Component) => void) | undefined;

  const ctx = {
    cwd: w.root,
    mode: "tui",
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => `modal-${mode}`,
      getBranch: () => [{ type: "custom", customType: SETTINGS_ENTRY, data: { version: 1, ...DEFAULT_SETTINGS, autoOpen } }],
    },
    ui: {
      theme,
      notify(msg: string) { notifications.push(msg); },
      getEditorText: () => draft,
      setEditorText(text: string) { draft = text; },
      setWidget(_id: string, factory?: (tui: TUI) => Component & { dispose?: () => void }) {
        widget?.dispose?.();
        widget = factory ? factory(tui) : undefined;
      },
      async custom(factory: (tui: TUI, theme: unknown, keys: unknown, done: () => void) => Component,
          options?: { overlay?: boolean }) {
        assert.equal(options?.overlay, true, "inline Pi dialogs reset the editor cursor when dismissed");
        modalCalls++;
        modalDone = false;
        modalPanel = factory(tui, theme, {}, () => { modalDone = true; });
        modalAction?.(modalPanel);
        if (!modalDone) modalPanel.handleInput?.("\x1b");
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

  iterationDiff(pi);
  await dispatch("session_start");

  await dispatch("input", { text: "edit", source: "interactive" });
  await dispatch("before_agent_start", { messageType: "user", prompt: "edit" });
  await dispatch("message_start", { message: { role: "user", content: "edit" } });
  await writeFile(join(w.root, "file.ts"), "export const ok = true;\n");
  await dispatch("agent_settled", { aborted: false });

  return {
    ctx, commands, tui, foreignRoot, notifications,
    draft: () => draft,
    modalCalls: () => modalCalls,
    modalPanel: () => modalPanel,
    modalDone: () => modalDone,
    setModalAction(fn: (panel: Component) => void) { modalAction = fn; },
    async close() {
      await dispatch("session_shutdown");
      await w.close();
      if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
      await rm(agentDir, { recursive: true, force: true });
    },
  };
}

for (const mode of ["narrow", "regular", "occupied"] as const) {
  test(`manual /diff falls back to interactive modal view when ${mode}, preserving draft and foreign layout`, async () => {
    const f = await modalFixture(mode);
    try {
      let renderedText = "";
      f.setModalAction(panel => {
        assert.ok(panel instanceof DiffPanel);
        panel.handleInput?.("\r"); // expand file.ts
        renderedText = panel.render(70).map(stripTerminalSequences).join("\n");
        panel.handleInput?.("\x1b[B"); // hunk
        panel.handleInput?.("\x1b[B"); // added line
        panel.handleInput?.("a"); // append and close modal
      });

      await f.commands.get("diff")!.handler("", f.ctx);
      assert.equal(f.modalCalls(), 1);
      assert.equal(f.modalDone(), true, "append closes modal cleanly");
      assert.ok(renderedText.includes("file.ts"));
      assert.ok(renderedText.includes("export const ok = true;"));
      assert.ok(f.draft().startsWith("keep me\n\n[file.ts | diff | new:1]"));
      assert.ok(f.notifications.some(n => n.includes("opened modal diff view")));
      if (mode === "occupied" && f.tui instanceof TuiAltScreen) {
        assert.equal((f.tui as unknown as { layoutRoot: unknown }).layoutRoot, f.foreignRoot, "foreign layoutRoot is never replaced");
      }
    } finally { await f.close(); }
  });
}

test("auto-open never opens an intrusive modal when side dock cannot mount", async () => {
  const f = await modalFixture("occupied", true);
  try {
    assert.equal(f.modalCalls(), 0, "auto-open must not pop a modal over the user");
  } finally { await f.close(); }
});
