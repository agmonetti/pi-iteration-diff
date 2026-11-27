import assert from "node:assert/strict";
import { test } from "node:test";
import { compareSnapshots, type Snapshot } from "../src/snapshots/model.js";

function snapshot(contents: Record<string, string>, extra: Partial<Snapshot> = {}): Snapshot {
  return { root: "/fixture", startedAt: 0, finishedAt: 1, files: new Map(Object.entries(contents).map(([p, s]) => [p, Buffer.from(s)])),
    omitted: new Map(), enumerationComplete: true, issues: [], bytes: 0, ...extra };
}

test("net byte comparison preserves preexisting content and ignores intermediate edits", () => {
  const before = snapshot({ dirty: "user edit", same: "A", modified: "before", deleted: "old" });
  const after = snapshot({ dirty: "user edit", same: "A", modified: "after\r\n😀", created: "new" });
  const delta = compareSnapshots(before, after);
  assert.equal(delta.status, "complete");
  assert.deepEqual(delta.changes.map(c => [c.path, c.kind]), [["created", "created"], ["deleted", "deleted"], ["modified", "modified"]]);
  assert.equal(compareSnapshots(before, before).changes.length, 0);
  assert.equal(delta.changes[2].before?.toString(), "before");
});

test("partial enumeration and per-path omissions never invent absence", () => {
  const full = snapshot({ known: "old", missing: "old" });
  const partial = snapshot({ known: "next", new: "next" }, { enumerationComplete: false, issues: ["limit"] });
  assert.deepEqual(compareSnapshots(full, partial).changes.map(c => c.path), ["known", "new"]);
  assert.deepEqual(compareSnapshots(partial, full).changes.map(c => c.path), ["known", "new"]);
  const omitted = snapshot({}, { omitted: new Map([["known", "binary"], ["missing", "size"]]), issues: ["omitted"] });
  assert.deepEqual(compareSnapshots(full, omitted).changes, []);
  assert.equal(compareSnapshots(full, omitted).status, "partial");
  assert.throws(() => compareSnapshots(full, snapshot({}, { root: "/other" })));
});

test("rename detection matches exact text, edited text (>=50%), binaries and symlinks without false positives", () => {
  const before = snapshot({
    "src/exact.ts": "export const value = 42;\n",
    "src/edited.ts": "line 1\nline 2\nline 3\nline 4\n",
    "src/deleted.ts": "totally unrelated old file\n",
    "empty-old.txt": "",
  }, {
    binaries: new Map([["img/old.png", { size: 512, sha256: "abc123", format: "PNG" }]]),
    symlinks: new Map([["old-link", "target.conf"]]),
  });
  const after = snapshot({
    "lib/exact.ts": "export const value = 42;\n",
    "lib/edited.ts": "line 1\nline 2\nline 3 modified\nline 4\n",
    "src/created.ts": "brand new different content\n",
    "empty-new.txt": "",
  }, {
    binaries: new Map([["img/new.png", { size: 512, sha256: "abc123", format: "PNG" }]]),
    symlinks: new Map([["new-link", "target.conf"]]),
  });

  const delta = compareSnapshots(before, after);
  assert.equal(delta.status, "complete");
  const byPath = new Map(delta.changes.map(c => [c.path, c]));

  const exact = byPath.get("lib/exact.ts")!;
  assert.equal(exact.kind, "renamed");
  assert.equal(exact.previousPath, "src/exact.ts");
  assert.equal(exact.similarity, 100);

  const edited = byPath.get("lib/edited.ts")!;
  assert.equal(edited.kind, "renamed");
  assert.equal(edited.previousPath, "src/edited.ts");
  assert.ok((edited.similarity ?? 0) >= 50 && (edited.similarity ?? 100) < 100);

  const binRename = byPath.get("img/new.png")!;
  assert.equal(binRename.kind, "renamed");
  assert.equal(binRename.previousPath, "img/old.png");
  assert.equal(binRename.similarity, 100);

  const symRename = byPath.get("new-link")!;
  assert.equal(symRename.kind, "renamed");
  assert.equal(symRename.previousPath, "old-link");
  assert.equal(symRename.similarity, 100);

  // Unrelated and empty files must never produce false renames.
  assert.equal(byPath.get("src/deleted.ts")?.kind, "deleted");
  assert.equal(byPath.get("src/created.ts")?.kind, "created");
  assert.equal(byPath.get("empty-old.txt")?.kind, "deleted");
  assert.equal(byPath.get("empty-new.txt")?.kind, "created");
});
