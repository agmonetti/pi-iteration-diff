import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs, { chmod, mkdir, readFile, rm, symlink, link } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { mock, test } from "node:test";
import { promisify } from "node:util";
import { captureSnapshot, defaultLimits, workspaceRoot } from "../src/snapshots/capture.js";
import { createIterationView } from "../src/diffs/iteration-diff.js";
import { compareSnapshots } from "../src/snapshots/model.js";
import { workspace } from "./fixtures/workspace.js";

const exec = promisify(execFile);

test("capture two net iterations with dirty/staged files, shell edits and intact Git", async () => {
  const w = await workspace();
  try {
    await w.write("dirty.txt", "committed");
    await w.write("deleted.txt", "delete me");
    await w.git("add", "--", "dirty.txt", "deleted.txt");
    await w.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
    await w.write("dirty.txt", "staged user edit");
    await w.git("add", "--", "dirty.txt");
    await w.write("dirty.txt", "unstaged user edit");
    await w.write("preexisting.txt", "untracked user edit");
    const index = await readFile(join(w.root, ".git/index"));
    const head = await w.git("rev-parse", "HEAD");
    const before = await captureSnapshot(w.root);
    assert.deepEqual(before.issues, []);
    assert.equal(await workspaceRoot(w.root), w.root);
    await exec(process.execPath, ["-e", "const fs = require('node:fs'); fs.writeFileSync('dirty.txt', 'intermediate'); fs.writeFileSync('dirty.txt', 'final'); fs.writeFileSync('new 😀.txt', 'new'); fs.unlinkSync('deleted.txt')"], { cwd: w.root });
    const after = await captureSnapshot(w.root);
    const delta = compareSnapshots(before, after);
    assert.equal(delta.status, "complete");
    assert.deepEqual(delta.changes.map(c => [c.path, c.kind]), [["deleted.txt", "deleted"], ["dirty.txt", "modified"], ["new 😀.txt", "created"]]);
    assert.equal(delta.changes[1].before?.toString(), "unstaged user edit");
    const secondBefore = await captureSnapshot(w.root);
    await w.write("second.txt", "second run");
    assert.deepEqual(compareSnapshots(secondBefore, await captureSnapshot(w.root)).changes.map(c => c.path), ["second.txt"]);
    await w.write("second.txt", "intermediate");
    await w.write("second.txt", "second run");
    assert.equal(compareSnapshots(await captureSnapshot(w.root), await captureSnapshot(w.root)).changes.length, 0);
    assert.deepEqual(await readFile(join(w.root, ".git/index")), index);
    assert.deepEqual(await w.git("rev-parse", "HEAD"), head);
  } finally { await w.close(); }
});

test("capture and review dispersed edits in a large text file", async () => {
  const w = await workspace();
  try {
    const lines = Array.from({ length: 4391 }, (_, i) => `line-${i} ${"x".repeat(40)}\n`);
    await w.write("report.html", lines.join(""));
    const before = await captureSnapshot(w.root);
    for (const i of [75, 455, 980, 1030]) lines[i] = `changed-${i}\n`;
    await w.write("report.html", lines.join(""));
    const after = await captureSnapshot(w.root);
    const delta = compareSnapshots(before, after);
    assert.equal(delta.status, "complete");
    const view = createIterationView({ state: "individual", window: {
      id: { sessionId: "fixture", root: w.root, runtimeEpoch: "fixture", sequence: 1 },
      status: "complete", attribution: "individual", inputCount: 1, before, after, delta,
    } });
    assert.equal(view.files[0].added, 4);
    assert.equal(view.files[0].removed, 4);
    assert.equal(view.files[0].getRows().filter(row => row.kind === "hunk").length, 4);
  } finally { await w.close(); }
});

test("binary and non-UTF-8 files are tracked with metadata including binary-to-text transitions", async () => {
  const w = await workspace();
  try {
    await w.write("image.png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255]));
    await w.write("legacy.dat", Buffer.from([255]));
    await w.write("text.txt", "before\n");
    const before = await captureSnapshot(w.root);
    assert.deepEqual(before.issues, []);
    assert.equal(before.binaries?.get("image.png")?.format, "PNG");
    assert.equal(before.binaries?.get("image.png")?.size, 10);
    assert.equal(before.binaries?.get("legacy.dat")?.format, "binary");
    assert.equal(before.files.has("image.png"), false);
    assert.equal(before.files.has("legacy.dat"), false);

    // Unchanged binaries produce zero delta and keep capture complete.
    await w.write("text.txt", "after\n");
    const delta = compareSnapshots(before, await captureSnapshot(w.root));
    assert.equal(delta.status, "complete");
    assert.deepEqual(delta.changes.map(change => change.path), ["text.txt"]);

    // Modified binary produces a complete binary delta with distinct hashes.
    await w.write("legacy.dat", Buffer.from([255, 254, 0]));
    const modBin = compareSnapshots(before, await captureSnapshot(w.root));
    assert.equal(modBin.status, "complete");
    const binChange = modBin.changes.find(c => c.path === "legacy.dat")!;
    assert.equal(binChange.kind, "modified");
    assert.equal(binChange.binary?.before?.size, 1);
    assert.equal(binChange.binary?.after?.size, 3);
    assert.notEqual(binChange.binary?.before?.sha256, binChange.binary?.after?.sha256);

    // Binary <-> text transitions produce complete deltas with both endpoints populated.
    await w.write("image.png", "now text\n");
    const text = await captureSnapshot(w.root);
    const binToText = compareSnapshots(before, text);
    assert.equal(binToText.status, "complete");
    const forward = binToText.changes.find(c => c.path === "image.png")!;
    assert.equal(forward.kind, "modified");
    assert.equal(forward.binary?.before?.format, "PNG");
    assert.equal(forward.after?.toString(), "now text\n");

    const textToBin = compareSnapshots(text, before);
    assert.equal(textToBin.status, "complete");
    const backward = textToBin.changes.find(c => c.path === "image.png")!;
    assert.equal(backward.kind, "modified");
    assert.equal(backward.before?.toString(), "now text\n");
    assert.equal(backward.binary?.after?.format, "PNG");
  } finally { await w.close(); }
});

test("oversized binaries of any format and internal symlinks produce real complete deltas", async () => {
  const w = await workspace();
  try {
    await w.write("style.css", "before\n");
    await w.write("theme.conf", "theme\n");
    await symlink("theme.conf", join(w.root, "active.conf"));
    await w.write("wallpaper.png", Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(defaultLimits.maxFileBytes + 64)]));
    await w.write("doc.pdf", Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(defaultLimits.maxFileBytes + 64)]));
    const before = await captureSnapshot(w.root);
    assert.deepEqual(before.issues, []);
    assert.equal(before.binaries?.get("wallpaper.png")?.format, "PNG");
    assert.equal(before.binaries?.get("doc.pdf")?.format, "PDF");
    assert.ok(before.binaries?.get("doc.pdf")?.sha256);
    assert.equal(before.symlinks?.get("active.conf"), "theme.conf");

    await w.write("style.css", "after\n");
    const after = await captureSnapshot(w.root);
    assert.deepEqual(compareSnapshots(before, after).changes.map(c => c.path), ["style.css"]);
    assert.equal(compareSnapshots(before, after).status, "complete");

    // Retargeting, deleting, and replacing an internal symlink produce complete deltas.
    await rm(join(w.root, "active.conf"));
    await symlink("style.css", join(w.root, "active.conf"));
    const retargeted = compareSnapshots(after, await captureSnapshot(w.root));
    assert.equal(retargeted.status, "complete");
    assert.deepEqual(retargeted.changes[0]?.symlink, { before: "theme.conf", after: "style.css" });

    await rm(join(w.root, "active.conf"));
    const removedLink = compareSnapshots(after, await captureSnapshot(w.root));
    assert.equal(removedLink.status, "complete");
    assert.equal(removedLink.changes[0]?.kind, "deleted");
    assert.deepEqual(removedLink.changes[0]?.symlink, { before: "theme.conf" });

    await w.write("active.conf", "now a regular file\n");
    const textLinkTransition = compareSnapshots(after, await captureSnapshot(w.root));
    assert.equal(textLinkTransition.status, "complete");
    assert.equal(textLinkTransition.changes[0]?.kind, "modified");
    assert.equal(textLinkTransition.changes[0]?.symlink?.before, "theme.conf");
    assert.equal(textLinkTransition.changes[0]?.after?.toString(), "now a regular file\n");

    // Genuinely oversized text (> maxFileBytes) still reports file-size-limit honestly.
    await w.write("wallpaper.png", "text".repeat(defaultLimits.maxFileBytes / 4 + 10));
    const oversizedText = await captureSnapshot(w.root);
    assert.ok(oversizedText.issues.includes("file-size-limit"));
    assert.equal(compareSnapshots(after, oversizedText).status, "partial");
    assert.ok(!compareSnapshots(after, oversizedText).changes.some(c => c.path === "wallpaper.png"));
  } finally { await w.close(); }
});

test("internal symlinks to ignored targets stay safe while link races remain partial", async () => {
  const w = await workspace();
  let mocked: ReturnType<typeof mock.method> | undefined;
  try {
    await w.write("target.conf", "text\n");
    await symlink("target.conf", join(w.root, "active.conf"));
    await w.write(".gitignore", "target.conf\n");
    const safeLink = await captureSnapshot(w.root);
    assert.equal(safeLink.symlinks?.get("active.conf"), "target.conf");
    assert.equal(safeLink.files.has("target.conf"), false, "ignored target is never read through symlink");
    assert.deepEqual(safeLink.issues, []);

    await w.write(".gitignore", "");
    const original = fs.readlink;
    mocked = mock.method(fs, "readlink", async (...args: Parameters<typeof fs.readlink>) => {
      if (args[0] === join(w.root, "active.conf")) {
        await rm(args[0]);
        await symlink("target.conf", args[0]);
      }
      return original(...args);
    });
    syncBuiltinESMExports();
    const raced = await captureSnapshot(w.root);
    assert.equal(raced.omitted.get("active.conf"), "file-raced");
    assert.ok(raced.issues.includes("file-raced"));
  } finally {
    mocked?.mock.restore();
    syncBuiltinESMExports();
    await w.close();
  }
});

test("filters ignored (even tracked), secrets, binary, links, subtrees and external paths", async () => {
  const w = await workspace();
  const external = await workspace();
  try {
    await w.write("ignored.txt", "ignored");
    await w.git("add", "--", "ignored.txt");
    await w.write(".gitignore", "ignored.txt\nuntracked-ignored.txt\n");
    await w.write("untracked-ignored.txt", "ignored");
    for (const path of [".env", ".envrc", ".environment", ".env-local"]) await w.write(path, "fixture secret");
    await w.write("key.pem", "fixture");
    await w.write("tokens.txt", "api_key=synthetic-private-fixture");
    await w.write("nul.bin", Buffer.from([0, 1]));
    await w.write("utf8.bin", Buffer.from([255]));
    await w.write("text.txt", "é\r\n😀\t");
    await w.write("custom.txt", "excluded");
    await external.write("outside.txt", "must not capture");
    await symlink(join(external.root, "outside.txt"), join(w.root, "symbol.txt"));
    await symlink(external.root, join(w.root, "external"), process.platform === "win32" ? "junction" : "dir");
    await link(join(external.root, "outside.txt"), join(w.root, "hard.txt"));
    const capture = await captureSnapshot(w.root, { exclude: ["custom.txt"] });
    assert.deepEqual([...capture.files.keys()].sort(), [".gitignore", "text.txt"]);
    assert.equal(capture.omitted.get("ignored.txt"), "policy");
    for (const path of [".env", ".envrc", ".environment", ".env-local"]) assert.equal(capture.omitted.get(path), "policy");
    assert.ok(!capture.files.has("external/outside.txt"));
    assert.equal(capture.omitted.get("symbol.txt"), "unsupported-file-type");
    assert.ok(capture.issues.includes("unsupported-file-type"), "external link remains partial");
    assert.equal(capture.files.get("text.txt")?.toString(), "é\r\n😀\t");
    assert.equal(compareSnapshots(capture, capture).status, "partial");
    await assert.rejects(captureSnapshot(w.root, { exclude: ["../outside"] }));
    await assert.rejects(captureSnapshot(w.root, { maxFiles: 0 }));
  } finally { await w.close(); await external.close(); }
});

test("limits and cancellation expose partial results without invented deletions", async () => {
  const w = await workspace();
  try {
    await w.write("a", "1234"); await w.write("b", "5678");
    await mkdir(join(w.root, "nested")); await w.write("nested/deep", "nested");
    const full = await captureSnapshot(w.root);
    for (const options of [{ maxFiles: 1 }, { maxFileBytes: 2 }, { maxBytes: 5 }, { maxEnumerationBytes: 1 }, { maxDepth: 1 }]) {
      const capture = await captureSnapshot(w.root, options);
      assert.equal(compareSnapshots(full, capture).status, "partial");
      assert.ok(!compareSnapshots(full, capture).changes.some(c => c.kind === "deleted"));
      assert.ok(capture.bytes <= (options.maxBytes ?? 16 * 1024 * 1024));
    }
    const aborted = await captureSnapshot(w.root, {}, AbortSignal.abort());
    assert.equal(aborted.enumerationComplete, false);
    assert.equal(aborted.files.size, 0);
    assert.ok(aborted.issues.includes("capture-cancelled-or-timeout"));
    const timed = await captureSnapshot(w.root, { maxMs: 1 });
    assert.equal(timed.enumerationComplete, false);
    assert.ok(timed.issues.includes("capture-cancelled-or-timeout"));
  } finally { await w.close(); }
});

test("unreadable and special files are partial, and disappearing tracked files are absent", async () => {
  const w = await workspace();
  try {
    await w.write("private", "fixture");
    await w.write("pipe", "regular before run");
    await w.git("add", "--", "private", "pipe");
    const before = await captureSnapshot(w.root);
    await chmod(join(w.root, "private"), 0);
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const unavailable = await captureSnapshot(w.root);
      assert.equal(unavailable.omitted.get("private"), "file-unavailable");
      assert.equal(compareSnapshots(before, unavailable).status, "partial");
      assert.equal(compareSnapshots(before, unavailable).changes.length, 0);
    }
    await chmod(join(w.root, "private"), 0o600);
    await rm(join(w.root, "private"));
    await rm(join(w.root, "pipe"));
    if (process.platform === "win32") await mkdir(join(w.root, "pipe"));
    else await exec("mkfifo", [join(w.root, "pipe")]);
    const after = await captureSnapshot(w.root);
    assert.equal(after.omitted.get("pipe"), "unsupported-file-type");
    assert.deepEqual(compareSnapshots(before, after).changes.map(c => [c.path, c.kind]), [["private", "deleted"]]);
  } finally { await w.close(); }
});

test("disappearance after lstat is a partial race, not a confirmed deletion", async () => {
  const w = await workspace();
  let mocked: ReturnType<typeof mock.method> | undefined;
  try {
    await w.write("raced", "baseline");
    await w.git("add", "--", "raced");
    const before = await captureSnapshot(w.root);
    const original = fs.open;
    mocked = mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      if (args[0] === join(w.root, "raced")) await rm(args[0]);
      return original(...args);
    });
    syncBuiltinESMExports();
    const after = await captureSnapshot(w.root);
    assert.equal(mocked.mock.callCount(), 1, "file was observed before open raced with deletion");
    assert.ok(after.omitted.has("raced"));
    const delta = compareSnapshots(before, after);
    assert.equal(delta.status, "partial");
    assert.deepEqual(delta.changes, []);
  } finally {
    mocked?.mock.restore();
    syncBuiltinESMExports();
    await w.close();
  }
});

test("bounded capture measurement: 512 files / 2 MiB", async () => {
  const w = await workspace();
  try {
    for (let i = 0; i < 512; i++) await w.write(`file-${i}`, "x".repeat(4096));
    const start = performance.now();
    const snapshot = await captureSnapshot(w.root, { maxMs: 10_000 });
    const elapsed = performance.now() - start;
    assert.deepEqual(snapshot.issues, []);
    assert.equal(snapshot.files.size, 512);
    assert.equal(snapshot.bytes, 2 * 1024 * 1024);
    console.log(`M1 measurement: 512 files, ${snapshot.bytes} retained bytes, ${elapsed.toFixed(1)} ms; RSS ${process.memoryUsage().rss} bytes (whole test process, not capture allocation)`);
  } finally { await w.close(); }
});

test("changing ignore and exclusion policies never invents creation or deletion", async () => {
  const w = await workspace();
  try {
    await mkdir(join(w.root, "ignored"));
    await w.write("ignored/existing", "preexisting");
    await w.write(".gitignore", "ignored/\n");
    const before = await captureSnapshot(w.root);
    await w.write(".gitignore", "");
    const after = await captureSnapshot(w.root);
    assert.ok(!compareSnapshots(before, after).changes.some(c => c.path === "ignored/existing"));
    assert.ok(!compareSnapshots(after, before).changes.some(c => c.path === "ignored/existing"));
    assert.equal(compareSnapshots(before, after).status, "partial");
    const excluded = await captureSnapshot(w.root, { exclude: ["ignored"] });
    assert.ok(!compareSnapshots(excluded, after).changes.some(c => c.path === "ignored/existing"));
  } finally { await w.close(); }
});

test("linked worktree scope excludes sibling worktree and submodule contents", async () => {
  const w = await workspace();
  const parent = await workspace();
  const linked = join(parent.root, "linked");
  try {
    await w.write("base", "base"); await w.git("add", "--", "base");
    await w.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
    await w.git("worktree", "add", "-q", "-b", "fixture-linked", linked);
    await w.write("sibling", "not in linked");
    await mkdir(join(linked, "sub"));
    await exec("git", ["-C", linked, "update-index", "--add", "--cacheinfo", `160000,${(await w.git("rev-parse", "HEAD")).toString().trim()},sub`]);
    await exec(process.execPath, ["-e", "require('node:fs').writeFileSync('sub/hidden', 'hidden')"], { cwd: linked });
    const snapshot = await captureSnapshot(linked);
    assert.equal(await workspaceRoot(linked), linked);
    assert.deepEqual([...snapshot.files.keys()], ["base"]);
    assert.equal(snapshot.omitted.get("sub"), "unsupported-file-type");
  } finally {
    await w.git("worktree", "remove", "--force", linked).catch(() => undefined);
    await w.close(); await parent.close();
  }
});

test("end-to-end filesystem renames (exact, edited, binary) and UTF-8 probe boundary classification", async () => {
  const w = await workspace();
  try {
    await w.write("old.ts", "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n");
    await w.write("logo.png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]));
    const before = await captureSnapshot(w.root);
    assert.deepEqual(before.issues, []);

    await rm(join(w.root, "old.ts"));
    await w.write("renamed.ts", "export const a = 1;\nexport const b = 20;\nexport const c = 3;\nexport const d = 4;\n");
    await rm(join(w.root, "logo.png"));
    await w.write("brand.png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]));
    const after = await captureSnapshot(w.root);
    const delta = compareSnapshots(before, after);
    assert.equal(delta.status, "complete");
    assert.equal(delta.changes.length, 2);

    const view = createIterationView({
      state: "individual",
      window: {
        id: { sessionId: "fixture", root: w.root, runtimeEpoch: "fixture", sequence: 1 },
        status: "complete", attribution: "individual", inputCount: 1, before, after, delta,
      },
    });
    const tsFile = view.files.find(f => f.path === "renamed.ts")!;
    assert.equal(tsFile.kind, "renamed");
    assert.equal(tsFile.previousPath, "old.ts");
    assert.equal(tsFile.added, 1);
    assert.equal(tsFile.removed, 1);

    const binFile = view.files.find(f => f.path === "brand.png")!;
    assert.equal(binFile.kind, "renamed");
    assert.equal(binFile.previousPath, "logo.png");
    assert.equal(binFile.isBinary, true);
    assert.match(binFile.binarySummary ?? "", /PNG · 12 B/);

    // Oversized UTF-8 text with a 4-byte emoji straddling byte 8192 must classify as text (file-size-limit), not binary.
    const utf8Straddle = Buffer.concat([Buffer.from("a".repeat(8190)), Buffer.from("😀".repeat(200))]);
    await w.write("utf8-large.txt", utf8Straddle);
    const smallCap = await captureSnapshot(w.root, { maxFileBytes: 8_200 });
    assert.equal(smallCap.binaries?.has("utf8-large.txt"), false);
    assert.equal(smallCap.omitted.get("utf8-large.txt"), "file-size-limit");
    assert.ok(smallCap.issues.includes("file-size-limit"));
  } finally { await w.close(); }
});
