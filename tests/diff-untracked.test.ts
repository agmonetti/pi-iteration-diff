import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import {
  createCurrentGitView, createHistoryWindowView, createIterationView, separateUntrackedFiles,
  type DiffFile, type IterationView,
} from "../src/diffs/iteration-diff.js";
import type { CapturedWindow } from "../src/lifecycle/iteration-capture.js";
import { captureSnapshot, captureWorkspacePaths } from "../src/snapshots/capture.js";
import { captureCurrentGitDiff, classifyDiffPaths, runGit } from "../src/snapshots/git-ops.js";
import { compareSnapshots } from "../src/snapshots/model.js";
import { DiffPanel } from "../src/ui/diff-panel.js";
import { workspace } from "./fixtures/workspace.js";

function file(path: string, text = "needle"): DiffFile {
  return { path, kind: "created", added: 1, removed: 0, getRows: () => [
    { kind: "hunk", text: "@@ -0,0 +1,1 @@" }, { kind: "added", newLine: 1, text },
  ] };
}

function view(...files: DiffFile[]): IterationView {
  return { key: "last", title: "Last iteration", notices: [], files };
}

const a = file("a-needle.txt", `needle\t${"🙂e\u0301 ".repeat(15)}`);
const b = file("b-needle.txt");
const statuses = new Map([[a.path, "untracked"], [b.path, "staged"]] as const);

test("section model preserves group order and skips empty groups", () => {
  const a2 = file("a2.txt");
  const b2 = file("b2.txt");
  const mixed = separateUntrackedFiles(view(a, b, a2, b2), new Map([...statuses, [a2.path, "untracked"]]));
  assert.deepEqual(mixed.files, [b, b2, a, a2]);
  assert.deepEqual(mixed.sections, [{ start: 0, count: 2, label: "Tracked" }, { start: 2, count: 2, label: "Untracked" }]);
  assert.deepEqual(separateUntrackedFiles(view(a), statuses).sections, [{ start: 0, count: 1, label: "Untracked" }]);
  assert.deepEqual(separateUntrackedFiles(view(b), statuses).sections, [{ start: 0, count: 1, label: "Tracked" }]);
  assert.deepEqual(separateUntrackedFiles(view(), statuses).sections, []);
  assert.deepEqual(separateUntrackedFiles(view(a), new Map([[a.path, "ignored"]])).files, []);
});

test("section rows do not interrupt navigation, selection, search, mouse, folding, or copy", () => {
  const copies: string[] = [];
  const drafts: string[] = [];
  const panel = new DiffPanel({
    render() {}, close() {}, editor() {}, style: (_role, text) => `\x1b[32m${text}\x1b[39m`,
    copyText: text => { copies.push(text); return true; }, appendContext: text => drafts.push(text),
  }, { wrapLines: true });
  const base = view(a, b);
  const grouped = separateUntrackedFiles(base, statuses);
  const lines = (width = 42): string[] => panel.render(width).map(stripTerminalSequences);
  const cursor = (): string => lines().find(line => line.startsWith("▏>")) ?? "";
  const down = "\x1b[B";
  const up = "\x1b[A";
  panel.setView(base);
  const legacy = panel.formatWholeDiff();
  assert.ok(legacy && legacy.indexOf(a.path) < legacy.indexOf(b.path));
  const legacyRender = panel.render(42);
  panel.setView(grouped, true);
  assert.match(cursor(), /a-needle/, "presentation changes keep the cursor on the same file");
  panel.handleInput(up);
  assert.match(cursor(), /b-needle/);
  panel.handleInput(down);
  assert.match(cursor(), /a-needle/);
  panel.handleInput("C");
  assert.match(copies[0]!, /^── Tracked \(1 file\) ──\n\n\[b-needle\.txt[\s\S]*── Untracked \(1 file\) ──\n\n\[a-needle\.txt/);
  panel.handleInput("/"); panel.handleInput("needle"); panel.handleInput("\r");
  assert.equal(panel.searchMatchCount, 2);
  assert.match(cursor(), /a-needle/);
  panel.handleInput("n"); assert.match(cursor(), /b-needle/);
  panel.handleInput("N"); assert.match(cursor(), /a-needle/);
  panel.handleInput("\r"); // Expand untracked file.
  panel.handleInput("]"); // At the last file; remains there.
  panel.handleInput(down); // Hunk.
  panel.handleInput("z"); assert.match(cursor(), /collapsed/);
  panel.handleInput("z");
  panel.handleInput(down); // Wrapped code row.
  panel.handleInput("c");
  const selected = copies.at(-1);
  assert.match(selected!, /^\[a-needle\.txt/);
  assert.ok(lines(24).every(line => visibleWidth(line) <= 24));
  const screen = lines();
  assert.equal(screen.filter(line => line.includes("── Untracked (1 file) ──")).length, 1);
  const click = (type: TuiMouseEvent["type"], y: number): void => {
    assert.ok(y >= 3);
    panel.handleMouse({ type, y, screenY: y, button: "left", x: 10, screenX: 10, width: 42, height: 24,
      shift: false, alt: false, ctrl: false });
  };
  click("click", screen.findIndex(line => line.includes("── Untracked")));
  assert.equal(panel.formatSelectedContext(), selected);
  click("press", screen.findIndex(line => line.includes("│")));
  assert.equal(panel.formatSelectedContext(), selected, "a wrapped continuation maps to the untracked code row");
  panel.handleInput("f"); panel.handleInput("?"); panel.handleInput("a");
  assert.match(drafts[0]!, /FIX[\s\S]*a-needle[\s\S]*DISCUSS[\s\S]*a-needle/);
  panel.clearSelection();
  panel.handleInput("\r"); // Select the active code row.
  panel.setView(base, true);
  assert.equal(panel.formatWholeDiff(), legacy);
  assert.equal(panel.formatSelectedContext(), selected);
  panel.handleInput("["); panel.handleInput("\r"); // Collapse the remaining expanded file.
  panel.handleInput("0"); panel.clearSelection();
  panel.handleInput("\x1b"); // Clear search.
  assert.deepEqual(panel.render(42), legacyRender);

  panel.setView(grouped, true);
  panel.handleInput("["); panel.handleInput("\r"); // Expand the tracked file.
  panel.handleInput("]"); panel.handleInput("\r"); // Expand the untracked file.
  panel.handleInput("["); panel.handleInput(down); panel.handleInput(down);
  for (let i = 0; i < 3; i++) panel.handleInput("\x1b[1;2B");
  panel.handleInput("c");
  assert.match(copies.at(-1)!, /^\[b-needle\.txt[\s\S]*\[a-needle\.txt/);
  assert.doesNotMatch(copies.at(-1)!, /── (Tracked|Untracked)/);
});

test("iteration, current and history split by review-time status without rewriting Git state", async () => {
  const w = await workspace();
  const signal = AbortSignal.timeout(10_000);
  try {
    await w.write(".gitignore", "ignored/\n");
    await w.write("z-tracked.txt", "old\n");
    await w.git("add", "--", ".gitignore", "z-tracked.txt");
    await mkdir(join(w.root, "ignored"));
    await w.write("ignored/indexed.txt", "tracked but ignored\n");
    await w.git("add", "-f", "--", "ignored/indexed.txt");
    await w.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "init");
    await w.write("a-old-untracked.txt", "old local file\n");
    const before = await captureSnapshot(w.root, { exclude: ["excluded.txt"] });
    await w.write("a-old-untracked.txt", "modified but not created\n");
    await w.write("b-new-untracked.txt", "created\n");
    await w.write("c-new-staged.txt", "created then staged\n");
    await w.write("ignored/text.txt", "not reviewed\n");
    await w.write("ignored/indexed.txt", "still not reviewed\n");
    await w.write("excluded.txt", "not reviewed\n");
    await w.write("z-tracked.txt", "changed\n");
    const after = await captureSnapshot(w.root, { exclude: ["excluded.txt"] });
    await w.git("add", "--", "c-new-staged.txt"); // After the snapshot; grouping follows current Git status.
    const index = await readFile(join(w.root, ".git/index"));
    const gitStatus = () => runGit(w.root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], signal, 16_384);
    const originalStatus = await gitStatus();
    const window: CapturedWindow = { id: { root: w.root, sessionId: "test", runtimeEpoch: "test", sequence: 1 },
      before, after, delta: compareSnapshots(before, after), attribution: "individual", status: "complete", inputCount: 1 };
    const state = { state: "individual" as const, window };
    const current = await captureCurrentGitDiff(w.root, (root, paths, sig) => captureWorkspacePaths(root, paths, { exclude: ["excluded.txt"] }, sig));
    assert.ok(current);
    const review = await classifyDiffPaths(w.root, [...current.delta.changes.map(change => change.path), "ignored/text.txt"], signal);
    assert.ok(review);
    assert.equal(review.get("ignored/text.txt"), "ignored");
    assert.equal(review.get("ignored/indexed.txt"), "ignored");
    assert.equal(review.get("c-new-staged.txt"), "staged");
    for (const base of [createIterationView(state), createHistoryWindowView(window, 0, 1), createCurrentGitView(w.root, current)]) {
      const grouped = separateUntrackedFiles(base, review);
      assert.deepEqual(grouped.files.map(f => f.path), ["c-new-staged.txt", "z-tracked.txt", "a-old-untracked.txt", "b-new-untracked.txt"]);
      assert.equal(grouped.key, base.key);
      assert.equal(grouped.title, base.title);
    }
    assert.equal(createIterationView(state).files.find(f => f.path === "a-old-untracked.txt")?.kind, "modified");
    const limited = separateUntrackedFiles(createIterationView(state, { files: 2, lines: 1 }), review);
    assert.deepEqual(limited.sections?.map(s => s.label), ["Untracked"]);
    assert.match(limited.notices[0]!, /^Tracked: 2 omitted by the shared file limit/);
    const panel = new DiffPanel({ render() {}, editor() {}, close() {}, style: (_role, text) => text });
    panel.setView(limited);
    assert.match(panel.render(85).join("\n"), /Untracked: Diff unavailable: .*lines viewer limit/);
    assert.deepEqual(await gitStatus(), originalStatus);
    assert.deepEqual(await readFile(join(w.root, ".git/index")), index);
  } finally { await w.close(); }
});

test("classification scopes Git status to the requested literal paths", async () => {
  const w = await workspace();
  const signal = AbortSignal.timeout(10_000);
  try {
    await w.git("init", "-q");
    await w.write(".gitignore", "deps/\n");
    await w.write("tracked.txt", "old\n");
    await w.git("add", "--", ".gitignore", "tracked.txt");
    await w.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "init");
    await mkdir(join(w.root, "deps"));
    await w.write("deps/unrelated.txt", "ignored dependency\n");
    await w.write("tracked.txt", "new\n");
    await w.write("star[1].txt", "literal glob characters\n");
    await w.write("star1.txt", "would match an unescaped glob\n");
    // Enough paths to cross the per-invocation pathspec chunk size.
    const padding = Array.from({ length: 400 }, (_, i) => `missing/${"x".repeat(20)}-${i}.txt`);
    const review = await classifyDiffPaths(w.root, ["tracked.txt", "star[1].txt", ...padding], signal);
    assert.ok(review);
    assert.equal(review.get("tracked.txt"), "unstaged");
    assert.equal(review.get("star[1].txt"), "untracked");
    assert.equal(review.has("star1.txt"), false);
    assert.equal(review.has("deps/unrelated.txt"), false);
    assert.equal(review.size, 402);
  } finally { await w.close(); }
});
