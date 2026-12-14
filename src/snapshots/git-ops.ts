import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { detectBinaryFormat, compareSnapshots, type BinaryEntry, type NetDelta, type Snapshot } from "./model.js";

export type GitFileStatus =
  | "committed"
  | "staged"
  | "unstaged"
  | "staged+unstaged"
  | "untracked"
  | "ignored"
  | "not-git";

/** Bounded, read-only Git subprocess; stderr and contents never enter diagnostics. */
export async function runGit(
  root: string,
  args: string[],
  signal: AbortSignal,
  cap: number,
  stdinData?: Buffer | string,
): Promise<Buffer> {
  return new Promise((fulfill, reject) => {
    // Metadata/read-only commands must not inherit repository overrides or launch fsmonitor/pagers.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
    const child = spawn("git", ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", "-C", root, ...args], {
      shell: false,
      windowsHide: true,
      stdio: [stdinData !== undefined ? "pipe" : "ignore", "pipe", "ignore"],
      env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: Error | undefined;
    const stop = (): void => { failure ??= new Error("capture-cancelled-or-timeout"); child.kill("SIGKILL"); };
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > cap) { failure = new Error("enumeration-limit"); child.kill("SIGKILL"); }
      else if (!failure) chunks.push(chunk);
    });
    child.on("error", () => { failure = new Error("git-unavailable"); });
    child.on("close", code => {
      signal.removeEventListener("abort", stop);
      if (failure || code !== 0) reject(failure ?? new Error("git-enumeration-failed"));
      else fulfill(Buffer.concat(chunks, size));
    });
    if (stdinData !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(stdinData);
    }
  });
}

export async function gitTopLevel(cwd: string, signal: AbortSignal): Promise<string | undefined> {
  try {
    const out = await runGit(cwd, ["rev-parse", "--show-toplevel"], signal, 16_384);
    const trimmed = out.toString("utf8").replace(/\r?\n$/, "");
    return trimmed || undefined;
  } catch (error) {
    if (error instanceof Error && (error.message === "capture-cancelled-or-timeout" || error.message === "enumeration-limit")) {
      throw error;
    }
    return undefined;
  }
}

interface PorcelainEntry {
  readonly x: string;
  readonly y: string;
  readonly path: string;
  readonly origPath?: string;
}

function parsePorcelainZ(buf: Buffer): PorcelainEntry[] {
  const entries: PorcelainEntry[] = [];
  const raw = buf.toString("utf8");
  let i = 0;
  while (i < raw.length) {
    const nul = raw.indexOf("\0", i);
    const record = nul >= 0 ? raw.slice(i, nul) : raw.slice(i);
    i = nul >= 0 ? nul + 1 : raw.length;
    if (record.length < 4) continue;
    const x = record[0] ?? " ";
    const y = record[1] ?? " ";
    const path = record.slice(3);
    let origPath: string | undefined;
    // In porcelain v1 -z, renames/copies emit a second NUL-terminated original path.
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const nextNul = raw.indexOf("\0", i);
      origPath = nextNul >= 0 ? raw.slice(i, nextNul) : raw.slice(i);
      i = nextNul >= 0 ? nextNul + 1 : raw.length;
    }
    entries.push({ x, y, path, ...(origPath ? { origPath } : {}) });
  }
  return entries;
}

function classifyPorcelain(x: string, y: string): GitFileStatus {
  if (x === "?" && y === "?") return "untracked";
  if (x === "!" && y === "!") return "ignored";
  const hasStaged = x !== " " && x !== "?";
  const hasUnstaged = y !== " " && y !== "?";
  if (hasStaged && hasUnstaged) return "staged+unstaged";
  if (hasStaged) return "staged";
  if (hasUnstaged) return "unstaged";
  return "committed";
}

/**
 * Inspect read-only Git status for a list of workspace-relative paths.
 * Distinguishes committed (clean tracked), staged, unstaged, staged+unstaged,
 * untracked, ignored, and non-Git workspaces without mutating Git state.
 */
export async function getGitFileStatuses(
  root: string,
  paths: readonly string[],
  signal: AbortSignal = AbortSignal.timeout(5_000),
): Promise<ReadonlyMap<string, GitFileStatus>> {
  const result = new Map<string, GitFileStatus>();
  if (paths.length === 0) return result;
  const top = await gitTopLevel(root, signal);
  if (!top) {
    for (const p of paths) result.set(p, "not-git");
    return result;
  }
  try {
    return await readGitStatuses(root, paths, signal, "--ignored=matching");
  } catch {
    for (const p of paths) result.set(p, "not-git");
    return result;
  }
}

/** Review-time classification: undefined for non-Git; status failures are not empty results. */
export async function classifyDiffPaths(
  root: string, paths: readonly string[], signal: AbortSignal,
): Promise<ReadonlyMap<string, GitFileStatus> | undefined> {
  if (!await gitTopLevel(root, signal)) return undefined;
  if (!paths.length) return new Map();
  const statuses = await readGitStatuses(root, paths, signal, "--ignored=traditional");
  // Porcelain omits ignore matches for indexed files; honor the snapshot policy here too.
  for (const chunk of pathspecChunks(paths)) {
    const ignoredTracked = await runGit(root, ["ls-files", "-z", "--cached", "--ignored", "--exclude-standard", "--", ...chunk],
      signal, 16 * 1024 * 1024);
    for (const path of ignoredTracked.toString("utf8").split("\0")) {
      if (statuses.has(path)) statuses.set(path, "ignored");
    }
  }
  return statuses;
}

async function readGitStatuses(
  root: string, paths: readonly string[], signal: AbortSignal, ignoredMode: string,
): Promise<Map<string, GitFileStatus>> {
  const result = new Map<string, GitFileStatus>();
  if (!paths.length) return result;
  const byPath = new Map<string, GitFileStatus>();
  // Restrict status to the requested paths: a whole-repo `--ignored` listing can
  // enumerate every ignored dependency file and exceed the output cap.
  for (const chunk of pathspecChunks(paths)) {
    const out = await runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", ignoredMode, "--", ...chunk],
      signal, 16 * 1024 * 1024);
    for (const entry of parsePorcelainZ(out)) {
      const status = classifyPorcelain(entry.x, entry.y);
      byPath.set(entry.path, status);
      if (entry.origPath && !byPath.has(entry.origPath)) byPath.set(entry.origPath, status);
    }
  }
  for (const p of paths) {
    result.set(p, byPath.get(p) ?? "committed");
  }
  return result;
}

/** Literal pathspecs split to stay under native Windows command-line limits. */
export function pathspecChunks(paths: readonly string[], maxChars = 8_000): string[][] {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let size = 0;
  for (const path of new Set(paths)) {
    const spec = `:(literal)${path}`;
    if (chunk.length && size + spec.length + 1 > maxChars) { chunks.push(chunk); chunk = []; size = 0; }
    chunk.push(spec);
    size += spec.length + 1;
  }
  if (chunk.length) chunks.push(chunk);
  return chunks;
}

interface TreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly oid: string;
  readonly size: number;
  readonly path: string;
}

function parseLsTreeZ(buf: Buffer): TreeEntry[] {
  const entries: TreeEntry[] = [];
  const raw = buf.toString("utf8");
  for (const record of raw.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const meta = record.slice(0, tab).trim().split(/\s+/);
    const path = record.slice(tab + 1);
    if (meta.length < 4 || !path) continue;
    const size = meta[3] === "-" ? 0 : Number.parseInt(meta[3] ?? "0", 10);
    entries.push({ mode: meta[0] ?? "", type: meta[1] ?? "", oid: meta[2] ?? "", size: Number.isFinite(size) ? size : 0, path });
  }
  return entries;
}

function parseCatFileBatch(buf: Buffer): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>();
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) break;
    const header = buf.subarray(pos, nl).toString("utf8");
    pos = nl + 1;
    const parts = header.split(" ");
    if (parts.length < 3 || parts[1] === "missing") continue;
    const oid = parts[0] ?? "";
    const size = Number.parseInt(parts[2] ?? "0", 10);
    if (!Number.isFinite(size) || size < 0 || pos + size > buf.length) break;
    blobs.set(oid, buf.subarray(pos, pos + size));
    pos += size + 1; // trailing LF
  }
  return blobs;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export interface CurrentGitDiffResult {
  readonly before: Snapshot;
  readonly after: Snapshot;
  readonly delta: NetDelta;
  readonly hasHead: boolean;
}

/**
 * Build a read-only Current (working tree vs HEAD) delta by fetching only dirty
 * paths from HEAD via `git ls-tree` + `git cat-file --batch` and reading the
 * corresponding working-tree files through the caller-supplied secure capture.
 */
export async function captureCurrentGitDiff(
  root: string,
  captureSelectedPaths: (root: string, paths: readonly string[], signal: AbortSignal) => Promise<Snapshot>,
  signal: AbortSignal = AbortSignal.timeout(10_000),
  maxFileBytes = 8 * 1024 * 1024,
  maxBytes = 128 * 1024 * 1024,
): Promise<CurrentGitDiffResult | undefined> {
  const top = await gitTopLevel(root, signal);
  if (!top) return undefined;

  const startedAt = Date.now();
  const statusOut = await runGit(
    root,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    signal,
    16 * 1024 * 1024,
  );
  const porcelain = parsePorcelainZ(statusOut);
  const dirtyPaths = new Set<string>();
  for (const entry of porcelain) {
    if (entry.path && !entry.path.endsWith("/")) dirtyPaths.add(entry.path);
    if (entry.origPath && !entry.origPath.endsWith("/")) dirtyPaths.add(entry.origPath);
  }

  let hasHead = true;
  try {
    await runGit(root, ["rev-parse", "--verify", "HEAD"], signal, 1024);
  } catch (error) {
    if (error instanceof Error && error.message === "capture-cancelled-or-timeout") throw error;
    hasHead = false;
  }

  const headFiles = new Map<string, Buffer>();
  const headBinaries = new Map<string, BinaryEntry>();
  const headSymlinks = new Map<string, string>();
  const headOmitted = new Map<string, string>();
  const headIssues = new Set<string>();
  let headBytes = 0;

  const pathList = [...dirtyPaths];
  if (hasHead && pathList.length > 0) {
    const treeBuf = await runGit(root, ["ls-tree", "-r", "-z", "-l", "HEAD", "--", ...pathList], signal, 16 * 1024 * 1024);
    const treeEntries = parseLsTreeZ(treeBuf);
    const toFetch: TreeEntry[] = [];
    let plannedBytes = 0;
    for (const entry of treeEntries) {
      if (entry.mode === "160000" || entry.type !== "blob") {
        headOmitted.set(entry.path, "unsupported-file-type");
        headIssues.add("unsupported-file-type");
        continue;
      }
      if (entry.size > maxFileBytes) {
        // Still fetch small header or skip oversized HEAD blob cleanly.
        if (entry.size > 64 * 1024 * 1024) {
          headBinaries.set(entry.path, { size: entry.size, format: "binary" });
          continue;
        }
      }
      if (plannedBytes + entry.size > maxBytes) {
        headOmitted.set(entry.path, "memory-limit");
        headIssues.add("memory-limit");
        continue;
      }
      plannedBytes += entry.size;
      toFetch.push(entry);
    }
    if (toFetch.length > 0) {
      const oids = `${toFetch.map(e => e.oid).join("\n")}\n`;
      const batchCap = Math.min(maxBytes + toFetch.length * 128 + 65_536, 256 * 1024 * 1024);
      const batchBuf = await runGit(root, ["cat-file", "--batch"], signal, batchCap, oids);
      const blobs = parseCatFileBatch(batchBuf);
      for (const entry of toFetch) {
        const content = blobs.get(entry.oid);
        if (!content) {
          headOmitted.set(entry.path, "file-unavailable");
          headIssues.add("file-unavailable");
          continue;
        }
        if (entry.mode === "120000") {
          headSymlinks.set(entry.path, content.toString("utf8"));
          continue;
        }
        let isText = false;
        if (!content.includes(0)) {
          try { utf8Decoder.decode(content); isText = true; } catch { isText = false; }
        }
        if (!isText) {
          const sha256 = createHash("sha256").update(content).digest("hex");
          headBinaries.set(entry.path, { size: content.length, sha256, format: detectBinaryFormat(content) ?? "binary" });
        } else if (content.length > maxFileBytes) {
          headOmitted.set(entry.path, "file-size-limit");
          headIssues.add("file-size-limit");
        } else {
          headFiles.set(entry.path, content);
          headBytes += content.length;
        }
      }
    }
  }

  const before: Snapshot = {
    root,
    startedAt,
    finishedAt: Date.now(),
    files: headFiles,
    binaries: headBinaries,
    symlinks: headSymlinks,
    omitted: headOmitted,
    enumerationComplete: true,
    issues: [...headIssues],
    bytes: headBytes,
  };
  const after = await captureSelectedPaths(root, pathList, signal);
  const delta = compareSnapshots(before, after);
  return { before, after, delta, hasHead };
}
