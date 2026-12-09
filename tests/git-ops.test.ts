import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { captureSnapshot, captureWorkspacePaths, workspaceRoot } from "../src/snapshots/capture.js";
import { captureCurrentGitDiff, getGitFileStatuses } from "../src/snapshots/git-ops.js";
import { compareSnapshots } from "../src/snapshots/model.js";
import { workspace } from "./fixtures/workspace.js";

test("getGitFileStatuses classifies committed, staged, unstaged, staged+unstaged, untracked and non-git without mutating index", async () => {
  const w = await workspace();
  try {
    await w.write("committed.txt", "clean\n");
    await w.write("staged.txt", "v1\n");
    await w.write("unstaged.txt", "v1\n");
    await w.write("both.txt", "v1\n");
    await w.git("add", "--", "committed.txt", "staged.txt", "unstaged.txt", "both.txt");
    await w.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "init");

    await w.write("staged.txt", "v2\n");
    await w.git("add", "--", "staged.txt");
    await w.write("unstaged.txt", "v2\n");
    await w.write("both.txt", "v2\n");
    await w.git("add", "--", "both.txt");
    await w.write("both.txt", "v3\n");
    await w.write("untracked.txt", "new\n");

    const indexBefore = await readFile(join(w.root, ".git/index"));
    const statuses = await getGitFileStatuses(w.root, ["committed.txt", "staged.txt", "unstaged.txt", "both.txt", "untracked.txt"]);
    assert.equal(statuses.get("committed.txt"), "committed");
    assert.equal(statuses.get("staged.txt"), "staged");
    assert.equal(statuses.get("unstaged.txt"), "unstaged");
    assert.equal(statuses.get("both.txt"), "staged+unstaged");
    assert.equal(statuses.get("untracked.txt"), "untracked");
    assert.deepEqual(await readFile(join(w.root, ".git/index")), indexBefore);
  } finally { await w.close(); }
});

test("captureCurrentGitDiff computes read-only HEAD vs working tree delta including untracked, staged, deleted, binary and renames", async () => {
  const w = await workspace();
  try {
    await w.write("a.txt", "line1\nline2\nline3\n");
    await w.write("old.txt", "move me 1\nmove me 2\nmove me 3\n");
    await w.write("logo.png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]));
    await w.git("add", "--", "a.txt", "old.txt", "logo.png");
    await w.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "init");

    await w.write("a.txt", "line1\nline2-changed\nline3\n");
    await rm(join(w.root, "old.txt"));
    await w.write("moved.txt", "move me 1\nmove me 2\nmove me 3\n");
    await w.write("logo.png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 2, 3]));
    await w.write("brand-new.txt", "hello\n");

    const indexBefore = await readFile(join(w.root, ".git/index"));
    const result = await captureCurrentGitDiff(w.root, (r, paths, sig) => captureWorkspacePaths(r, paths, {}, sig));
    assert.ok(result);
    assert.equal(result.hasHead, true);
    assert.equal(result.delta.status, "complete");
    const byPath = new Map(result.delta.changes.map(c => [c.path, c]));
    assert.equal(byPath.get("a.txt")?.kind, "modified");
    assert.equal(byPath.get("moved.txt")?.kind, "renamed");
    assert.equal(byPath.get("moved.txt")?.previousPath, "old.txt");
    assert.equal(byPath.get("logo.png")?.kind, "modified");
    assert.equal(byPath.get("logo.png")?.binary?.before?.size, 9);
    assert.equal(byPath.get("logo.png")?.binary?.after?.size, 10);
    assert.equal(byPath.get("brand-new.txt")?.kind, "created");
    assert.deepEqual(await readFile(join(w.root, ".git/index")), indexBefore);
  } finally { await w.close(); }
});

test("non-Git workspaces capture safely, skip node_modules, preserve symlink containment and report not-git status", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-diff-nongit-"));
  try {
    await mkdir(join(dir, "src"));
    await mkdir(join(dir, "node_modules/pkg"), { recursive: true });
    await writeFile(join(dir, "src/app.ts"), "export const x = 1;\n");
    await writeFile(join(dir, "node_modules/pkg/index.js"), "ignored noise\n");
    const linkTarget = join("src", "app.ts");
    await symlink(linkTarget, join(dir, "link.ts"));

    const root = await workspaceRoot(dir);
    const before = await captureSnapshot(root);
    assert.deepEqual(before.issues, []);
    assert.equal(before.files.get("src/app.ts")?.toString(), "export const x = 1;\n");
    assert.equal(before.files.has("node_modules/pkg/index.js"), false);
    assert.equal(before.omitted.get("node_modules/"), "policy");
    assert.equal(before.symlinks?.get("link.ts"), linkTarget);

    await writeFile(join(dir, "src/app.ts"), "export const x = 2;\n");
    const after = await captureSnapshot(root);
    const delta = compareSnapshots(before, after);
    assert.equal(delta.status, "complete");
    assert.deepEqual(delta.changes.map(c => [c.path, c.kind]), [["src/app.ts", "modified"]]);

    const statuses = await getGitFileStatuses(root, ["src/app.ts"]);
    assert.equal(statuses.get("src/app.ts"), "not-git");

    const gitDiff = await captureCurrentGitDiff(root, (r, paths, sig) => captureWorkspacePaths(r, paths, {}, sig));
    assert.equal(gitDiff, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
