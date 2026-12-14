import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { separateUntrackedFiles, type DiffFile, type IterationView } from "../src/diffs/iteration-diff.js";
import { captureSnapshot } from "../src/snapshots/capture.js";
import { classifyDiffPaths } from "../src/snapshots/git-ops.js";
import { compareSnapshots } from "../src/snapshots/model.js";
import { DEFAULT_SETTINGS, DiffSettingsComponent } from "../src/ui/diff-settings.js";
import { INCLUDE_FILE, loadIncludes, normalizeIncludePath, parseIncludeText, saveIncludes } from "../src/ui/include-store.js";
import { workspace } from "./fixtures/workspace.js";

async function ignoredRepo() {
  const w = await workspace();
  await w.write(".gitignore", "RUNBOOK.md\nprivate/\nnotes.md\n");
  await w.write("tracked.txt", "old\n");
  await w.write("RUNBOOK.md", "step 1\n");
  await w.write("notes.md", "not included\n");
  await mkdir(join(w.root, "private"));
  await w.write("private/plan.md", "plan\n");
  await w.write("private/.env", "TOKEN=1\n");
  await w.git("add", "--", ".gitignore", "tracked.txt");
  await w.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "init");
  return w;
}

test("opt-in included ignored paths are captured while other ignored and sensitive files stay out", async () => {
  const w = await ignoredRepo();
  try {
    const index = await readFile(join(w.root, ".git/index"));
    const options = { includeIgnored: ["RUNBOOK.md", "private"] };
    const before = await captureSnapshot(w.root, options);
    await w.write("RUNBOOK.md", "step 1\nstep 2\n");
    await w.write("notes.md", "changed but ignored\n");
    await w.write("private/new.md", "created under an ignored directory\n");
    await w.write("private/.env", "TOKEN=2\n");
    const after = await captureSnapshot(w.root, options);
    const delta = compareSnapshots(before, after);
    assert.deepEqual(delta.issues, []);
    assert.equal(delta.status, "complete");
    assert.deepEqual(delta.changes.map(c => [c.path, c.kind]), [["private/new.md", "created"], ["RUNBOOK.md", "modified"]]);
    // Default policy is unchanged: nothing ignored is captured.
    const plainBefore = await captureSnapshot(w.root);
    await w.write("RUNBOOK.md", "step 3\n");
    assert.deepEqual(compareSnapshots(plainBefore, await captureSnapshot(w.root)).changes, []);
    assert.deepEqual(await readFile(join(w.root, ".git/index")), index);
  } finally { await w.close(); }
});

test("changing the include list mid-request yields unknown endpoints, not false creations", async () => {
  const w = await ignoredRepo();
  try {
    const before = await captureSnapshot(w.root);
    await w.write("private/new.md", "created\n");
    const after = await captureSnapshot(w.root, { includeIgnored: ["RUNBOOK.md", "private"] });
    const delta = compareSnapshots(before, after);
    assert.deepEqual(delta.changes, []);
    assert.equal(delta.status, "partial");
    assert.ok(delta.issues.includes("unknown-endpoint"));
    await assert.doesNotReject(captureSnapshot(w.root, { includeIgnored: [] }));
    const invalid = await captureSnapshot(w.root, { includeIgnored: ["../outside"] }).catch((error: Error) => error.message);
    assert.equal(invalid, "invalid-included-path");
  } finally { await w.close(); }
});

function file(path: string): DiffFile {
  return { path, kind: "modified", added: 1, removed: 0, getRows: () => [] };
}

test("grouping puts included ignored files in an Ignored section and drops the rest", async () => {
  const w = await ignoredRepo();
  try {
    await w.write("tracked.txt", "new\n");
    await w.write("loose.txt", "untracked\n");
    const paths = ["tracked.txt", "loose.txt", "RUNBOOK.md", "notes.md", "private/plan.md"];
    const statuses = await classifyDiffPaths(w.root, paths, AbortSignal.timeout(10_000));
    assert.ok(statuses);
    const view: IterationView = { key: "last", title: "Last iteration", notices: [], files: paths.map(file) };
    const grouped = separateUntrackedFiles(view, statuses, ["RUNBOOK.md", "private"]);
    assert.deepEqual(grouped.files.map(f => f.path), ["tracked.txt", "loose.txt", "RUNBOOK.md", "private/plan.md"]);
    assert.deepEqual(grouped.sections, [
      { start: 0, count: 1, label: "Tracked" }, { start: 1, count: 1, label: "Untracked" }, { start: 2, count: 2, label: "Ignored" },
    ]);
    assert.deepEqual(separateUntrackedFiles(view, statuses).files.map(f => f.path), ["tracked.txt", "loose.txt"]);
  } finally { await w.close(); }
});

test("include paths normalize safely and persist per repository with private permissions", async () => {
  assert.equal(normalizeIncludePath("./docs/private/"), "docs/private");
  assert.equal(normalizeIncludePath("docs\\notes.md"), "docs/notes.md");
  for (const bad of ["", "/etc/passwd", "C:/x", "../x", "a/../b", ".git/config", "a//b"]) {
    assert.equal(normalizeIncludePath(bad), undefined, bad);
  }
  assert.deepEqual(parseIncludeText("# comment\nRUNBOOK.md\n\n../bad\nRUNBOOK.md\r\nprivate/\n"),
    { paths: ["RUNBOOK.md", "private"], rejected: ["../bad"] });
  const dir = await mkdtemp(join(tmpdir(), "pi-diff-includes-"));
  try {
    assert.deepEqual(loadIncludes(dir), { status: "ok", value: {} });
    saveIncludes("/repo/a", ["RUNBOOK.md"], dir);
    saveIncludes("/repo/b", ["notes"], dir);
    assert.deepEqual(loadIncludes(dir).value, { "/repo/a": ["RUNBOOK.md"], "/repo/b": ["notes"] });
    saveIncludes("/repo/b", [], dir);
    assert.deepEqual(loadIncludes(dir).value, { "/repo/a": ["RUNBOOK.md"] });
    if (process.platform !== "win32") assert.equal((await stat(join(dir, INCLUDE_FILE))).mode & 0o777, 0o600);
    await writeFile(join(dir, INCLUDE_FILE), JSON.stringify({ version: 1, repos: { "/repo/a": ["../escape"] } }));
    assert.equal(loadIncludes(dir).status, "invalid");
    assert.throws(() => saveIncludes("/repo/a", ["x"], dir), /Fix or remove/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("settings row shows the include summary and opens the editor request without breaking Keybindings wrap", () => {
  const tui = { terminal: { rows: 30 }, requestRender() {} } as unknown as TUI;
  const theme = { fg: (_role: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
  let edits = 0;
  const comp = new DiffSettingsComponent(tui, theme, DEFAULT_SETTINGS, () => {}, () => {},
    { current: () => ({}), save() {} }, { summary: () => "2 paths", edit: () => { edits++; } });
  comp.handleInput("\x1b[A"); // Wrap to Keybindings, still the last row.
  assert.match(comp.render(80).join("\n"), /→ Keybindings/);
  comp.handleInput("\x1b[A");
  assert.match(comp.render(80).join("\n"), /→ Include ignored paths\s+2 paths  ›/);
  comp.handleInput("\x1b[D"); // Arrows do not toggle or edit it.
  assert.equal(edits, 0);
  comp.handleInput("\r");
  assert.equal(edits, 1);
});
