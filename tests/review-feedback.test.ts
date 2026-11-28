import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { initTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, ScrollView, TuiAltScreen, VStack, stripTerminalSequences, type Component, type Terminal } from "@earendil-works/pi-tui";
import type { DiffRow, IterationView } from "../src/diffs/iteration-diff.js";
import iterationDiff from "../src/index.js";
import { ReviewQueue } from "../src/review/feedback.js";
import type { GitFileStatus } from "../src/snapshots/git-ops.js";
import { DiffPanel } from "../src/ui/diff-panel.js";
import { DEFAULT_SETTINGS, SETTINGS_ENTRY } from "../src/ui/diff-settings.js";
import { workspace } from "./fixtures/workspace.js";

class TestTerminal implements Terminal {
  columns = 120; rows = 24; kittyProtocolActive = false;
  start(): void {} stop(): void {} async drainInput(): Promise<void> {}
  write(): void {} moveBy(): void {} hideCursor(): void {} showCursor(): void {}
  clearLine(): void {} clearFromCursor(): void {} clearScreen(): void {}
  setTitle(): void {} setProgress(): void {} setProgramStatus(): void {}
}

test("ReviewQueue stages FIX/DISCUSS items, attaches comments, tags stale items and formats cleanly", () => {
  const queue = new ReviewQueue();
  assert.equal(queue.count, 0);
  assert.equal(queue.formatForEditor("k1"), undefined);

  queue.add({ viewKey: "k1", intent: "fix", filePath: "src/a.ts", snippet: "[src/a.ts | diff | old:2]\n-old\n+new" });
  queue.add({ viewKey: "k1", intent: "discuss", filePath: "src/b.ts", snippet: "[src/b.ts | diff | new:5]\n+added", comment: "is this intentional?" });
  assert.equal(queue.count, 2);
  assert.equal(queue.summary(), "2 staged (1 FIX, 1 DISCUSS)");

  queue.setLastComment("updated question");
  const formatted = queue.formatForEditor("k1")!;
  assert.ok(formatted.includes("[FIX] [src/a.ts | diff | old:2]"));
  assert.ok(formatted.includes("[DISCUSS] [src/b.ts | diff | new:5]\n+added\nComment: updated question"));

  const stale = queue.formatForEditor("k2")!;
  assert.ok(stale.includes("[FIX · stale]"));
  assert.ok(stale.includes("[DISCUSS · stale]"));

  queue.clear();
  assert.equal(queue.count, 0);
});

test("DiffPanel stages multiple FIX/DISCUSS snippets with f/?/m/X and flushes with a without overwriting draft", async () => {
  const rowsA: DiffRow[] = [
    { kind: "hunk", text: "@@ -1,2 +1,2 @@" },
    { kind: "removed", oldLine: 1, text: "const a = 1;" },
    { kind: "added", newLine: 1, text: "const a = 2;" },
  ];
  const rowsB: DiffRow[] = [
    { kind: "hunk", text: "@@ -1,1 +1,1 @@" },
    { kind: "added", newLine: 1, text: "export const b = true;" },
  ];
  const appended: string[] = [];
  const notices: string[] = [];
  let editorFocuses = 0;

  const panel = new DiffPanel({
    render() {},
    editor() { editorFocuses++; },
    close() {},
    style: (_role, text) => text,
    appendContext(snippet) { appended.push(snippet); },
    notify(msg) { notices.push(msg); },
    async promptComment() { return "please verify null check"; },
  });
  const view: IterationView = {
    key: "iter-1",
    title: "Última iteración",
    notices: [],
    files: [
      { path: "src/a.ts", kind: "modified", added: 1, removed: 1, getRows: () => rowsA },
      { path: "src/b.ts", kind: "created", added: 1, removed: 0, getRows: () => rowsB },
    ],
  };
  panel.setView(view);

  // Select removed+added in src/a.ts and stage as FIX.
  panel.handleInput("\r");
  panel.handleInput("\x1b[B"); // hunk
  panel.handleInput("\x1b[B"); // removed
  panel.handleInput("\x1b[1;2B"); // select added
  panel.handleInput("f");
  assert.equal(panel.stagedCount, 1);
  assert.equal(panel.hasSelection(), false);
  assert.ok(notices.at(-1)?.includes("Staged FIX"));

  // Attach comment to the staged FIX item via m.
  panel.handleInput("m");
  await new Promise(resolve => setImmediate(resolve));

  // Jump to src/b.ts, expand, select added line, stage as DISCUSS via '?'.
  panel.handleInput("]");
  panel.handleInput("\r");
  panel.handleInput("\x1b[B"); // hunk
  panel.handleInput("\x1b[B"); // added
  panel.handleInput("?");
  assert.equal(panel.stagedCount, 2);
  assert.ok(stripTerminalSequences(panel.render(120).at(-1)!).includes("2 staged (1 FIX, 1 DISCUSS)"));

  // Flush staged feedback via 'a'.
  panel.handleInput("a");
  assert.equal(panel.stagedCount, 0);
  assert.equal(editorFocuses, 1);
  assert.equal(appended.length, 1);
  assert.ok(appended[0]!.includes("[FIX] [src/a.ts | diff | old:1 | new:1]"));
  assert.ok(appended[0]!.includes("Comment: please verify null check"));
  assert.ok(appended[0]!.includes("[DISCUSS] [src/b.ts | diff | new:1]"));

  // Stage one more and clear with 'X'.
  panel.handleInput("f");
  assert.equal(panel.stagedCount, 1);
  panel.handleInput("X");
  assert.equal(panel.stagedCount, 0);
});

test("DiffPanel hotkey g toggles Git status badges and summary per file", () => {
  const statusMap = new Map<string, GitFileStatus>([
    ["committed.ts", "committed"],
    ["unstaged.ts", "unstaged"],
    ["staged.ts", "staged"],
    ["untracked.ts", "untracked"],
  ]);
  const panel = new DiffPanel({
    render() {},
    editor() {},
    close() {},
    style: (_role, text) => text,
    loadGitStatus: () => statusMap,
  });
  panel.setView({
    key: "iter-git",
    title: "Última iteración",
    notices: [],
    files: [
      { path: "committed.ts", kind: "modified", added: 1, removed: 0, getRows: () => [] },
      { path: "unstaged.ts", kind: "modified", added: 2, removed: 1, getRows: () => [] },
      { path: "staged.ts", kind: "modified", added: 1, removed: 1, getRows: () => [] },
      { path: "untracked.ts", kind: "created", added: 3, removed: 0, getRows: () => [] },
    ],
  });

  // Off by default: no git status badges.
  let out = panel.render(140).map(stripTerminalSequences).join("\n");
  assert.equal(panel.isGitStatusShown, false);
  assert.ok(!out.includes("[committed]"));

  // Press 'g': shows committed, uncommitted, staged, untracked badges and summary.
  panel.handleInput("g");
  assert.equal(panel.isGitStatusShown, true);
  out = panel.render(140).map(stripTerminalSequences).join("\n");
  assert.ok(out.includes("[committed]"));
  assert.ok(out.includes("[uncommitted]"));
  assert.ok(out.includes("[staged]"));
  assert.ok(out.includes("[untracked]"));
  assert.ok(out.includes("git: 1 committed, 1 staged, 1 uncommitted, 1 untracked"));

  // Press 'g' again: hides badges cleanly.
  panel.handleInput("g");
  assert.equal(panel.isGitStatusShown, false);
  out = panel.render(140).map(stripTerminalSequences).join("\n");
  assert.ok(!out.includes("[committed]"));
});

test("end-to-end source cycling (s) and live Git status (g) across Last iteration, Current (HEAD) and History", async () => {
  initTheme("dark");
  const agentDir = await mkdtemp(join(tmpdir(), "pi-diff-sources-agent-"));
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
    cwd: w.root,
    mode: "tui",
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => "source-session",
      getBranch: () => [{ type: "custom", customType: SETTINGS_ENTRY, data: { version: 1, ...DEFAULT_SETTINGS } }],
    },
    ui: {
      theme,
      notify() {},
      getEditorText: () => "draft",
      setEditorText() {},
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
    await w.write("base.txt", "initial\n");
    await w.git("add", "--", "base.txt");
    await w.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "init");

    iterationDiff(pi);
    await dispatch("session_start");

    // Iteration 1: modify base.txt AND commit it inside the iteration.
    await dispatch("input", { text: "iter1", source: "interactive" });
    await dispatch("before_agent_start", { messageType: "user", prompt: "iter1" });
    await dispatch("message_start", { message: { role: "user", content: "iter1" } });
    await writeFile(join(w.root, "base.txt"), "iter1-committed\n");
    execFileSync("git", ["-C", w.root, "add", "--", "base.txt"]);
    execFileSync("git", ["-C", w.root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "iter1"]);
    await dispatch("agent_settled", { aborted: false });

    // Iteration 2: create untracked.txt and modify base.txt (uncommitted).
    await dispatch("input", { text: "iter2", source: "interactive" });
    await dispatch("before_agent_start", { messageType: "user", prompt: "iter2" });
    await dispatch("message_start", { message: { role: "user", content: "iter2" } });
    await writeFile(join(w.root, "base.txt"), "iter2-uncommitted\n");
    await writeFile(join(w.root, "untracked.txt"), "hello\n");
    await dispatch("agent_settled", { aborted: false });

    await commands.get("diff")!.handler("", ctx);
    const panel = tui.getFocusedComponent()!;

    // Default: Last iteration (iter2)
    let screen = panel.render(120).map(stripTerminalSequences).join("\n");
    assert.ok(screen.includes("DIFF · Last iteration"));
    assert.ok(screen.includes("untracked.txt"));

    // Press 'g': verify real Git status shows uncommitted + untracked.
    panel.handleInput?.("g");
    await new Promise(resolve => setTimeout(resolve, 150));
    screen = panel.render(120).map(stripTerminalSequences).join("\n");
    assert.ok(screen.includes("[uncommitted]"));
    assert.ok(screen.includes("[untracked]"));

    // Press 's': switch to Current (HEAD)
    panel.handleInput?.("s");
    await new Promise(resolve => setTimeout(resolve, 250));
    screen = panel.render(120).map(stripTerminalSequences).join("\n");
    assert.ok(screen.includes("DIFF · Current (HEAD)"));
    assert.ok(screen.includes("base.txt"));
    assert.ok(screen.includes("untracked.txt"));

    // Press 's': switch to History #1 (iter1, which only touched base.txt)
    panel.handleInput?.("s");
    await new Promise(resolve => setTimeout(resolve, 150));
    screen = panel.render(120).map(stripTerminalSequences).join("\n");
    assert.ok(screen.includes("DIFF · History #1 (2/2)"));
    assert.ok(screen.includes("base.txt"));
    assert.ok(!screen.includes("untracked.txt"));

    // Press 's': cycles back to Last iteration
    panel.handleInput?.("s");
    screen = panel.render(120).map(stripTerminalSequences).join("\n");
    assert.ok(screen.includes("DIFF · Last iteration"));
  } finally {
    await dispatch("session_shutdown");
    await w.close();
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(agentDir, { recursive: true, force: true });
  }
});
