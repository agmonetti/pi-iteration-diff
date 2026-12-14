import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { gitTopLevel, pathspecChunks, runGit } from "./git-ops.js";
import { detectBinaryFormat, type BinaryEntry, type Snapshot } from "./model.js";

export interface CaptureLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxBytes: number;
  maxEnumerationBytes: number;
  maxDepth: number;
  maxMs: number;
  /** Literal relative path prefixes; no glob engine or filesystem discovery. */
  exclude: readonly string[];
  /**
   * Opt-in literal relative paths or directory prefixes to capture even when Git
   * ignores them. Sensitive-path, content and size policies still apply.
   */
  includeIgnored: readonly string[];
}

export const defaultLimits: Readonly<CaptureLimits> = {
  maxFiles: 50_000,
  maxFileBytes: 8 * 1024 * 1024,
  maxBytes: 128 * 1024 * 1024,
  maxEnumerationBytes: 16 * 1024 * 1024,
  maxDepth: 64,
  maxMs: 10_000,
  exclude: [],
  includeIgnored: [],
};

export const MAX_INCLUDED_IGNORED = 64;

const BINARY_PROBE_BYTES = 8_192;
const BINARY_STREAM_CHUNK = 65_536;
const MAX_BINARY_HASH_BYTES = 64 * 1024 * 1024;
const CAPTURE_CONCURRENCY = 16;
const NON_GIT_SKIP_DIRS = new Set([
  ".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv", "venv", "target", ".next", ".cache",
]);

export async function workspaceRoot(cwd: string, signal: AbortSignal = AbortSignal.timeout(defaultLimits.maxMs)): Promise<string> {
  const gitRoot = await gitTopLevel(cwd, signal);
  const root = await realpath(gitRoot ?? cwd);
  if (await unsafeRoot(root)) throw new Error("unsafe-workspace-root");
  const stat = await lstat(root, { bigint: true });
  if (!stat.isDirectory() || stat.ino === 0n) throw new Error("unverifiable-root-identity");
  return root;
}

async function unsafeRoot(root: string): Promise<boolean> {
  return root === parse(root).root || root === await realpath(homedir());
}

function validPath(path: string): boolean {
  return Boolean(path) && !path.includes("\0") && !isAbsolute(path) && !path.split("/").some(p =>
    p === ".." || p === "." || p === "" || p.toLowerCase() === ".git" ||
    process.platform === "win32" && (/[\\\\:]/.test(p) || /[. ]$/.test(p) ||
      /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(p)));
}

function sameIdentity(a: BigIntStats, b: BigIntStats): boolean {
  return a.ino !== 0n && b.ino !== 0n && a.ino === b.ino && a.dev === b.dev;
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return sameIdentity(a, b) && b.isFile() && b.nlink === 1n && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function verifyPath(root: string, absolute: string, expected: BigIntStats): Promise<void> {
  const canonical = await realpath(absolute);
  // Compare canonical spelling, not blanket lowercasing (Windows can have case-sensitive directories).
  if (!canonical.startsWith(`${root}${sep}`) || !sameFile(expected, await lstat(absolute, { bigint: true })) ||
      !sameFile(expected, await lstat(canonical, { bigint: true }))) throw new Error("file-raced");
}

async function verifyParents(parents: readonly { path: string; stat: BigIntStats }[]): Promise<void> {
  for (const parent of parents) {
    const current = await lstat(parent.path, { bigint: true });
    if (!current.isDirectory() || !sameIdentity(parent.stat, current)) throw new Error("unsafe-parent");
  }
}

function sensitivePath(path: string): boolean {
  return path.split("/").some(part => /^(?:\.env.*|\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.npmrc|\.netrc|\.pypirc|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519|ecdsa)(?:\..*)?)$/i.test(part) || /\.(?:pem|key|p12|pfx|keystore)$/i.test(part));
}

function sensitiveContent(text: string): boolean {
  return /-----BEGIN (?:[A-Z ]*PRIVATE KEY|OPENSSH PRIVATE KEY)-----|(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[=:]\s*["']?[^\s"']{8,}/i.test(text);
}

/** Drop a split multi-byte UTF-8 sequence at the end of a partial prefix read. */
function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  const len = buf.length;
  if (len === 0) return buf;
  let i = len - 1;
  while (i >= Math.max(0, len - 4) && ((buf[i] ?? 0) & 0xc0) === 0x80) i--;
  if (i < 0) return buf;
  const lead = buf[i] ?? 0;
  if ((lead & 0x80) === 0) return buf;
  let expected = 0;
  if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  return expected > 0 && len - i < expected ? buf.subarray(0, i) : buf;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function classifyPrefix(probe: Buffer, partialEnd: boolean): { binary: true; format: string } | { binary: false } {
  const format = detectBinaryFormat(probe);
  if (format) return { binary: true, format };
  if (probe.includes(0)) return { binary: true, format: "binary" };
  try {
    utf8Decoder.decode(partialEnd ? trimIncompleteUtf8Tail(probe) : probe);
    return { binary: false };
  } catch {
    return { binary: true, format: "binary" };
  }
}

async function probeAndStreamBinary(
  handle: Awaited<ReturnType<typeof open>>,
  root: string,
  absolute: string,
  before: BigIntStats,
  parents: readonly { path: string; stat: BigIntStats }[],
  check: () => void,
): Promise<BinaryEntry | undefined> {
  const probeSize = Math.min(BINARY_PROBE_BYTES, Number(before.size));
  const probe = Buffer.alloc(probeSize);
  let probeRead = 0;
  while (probeRead < probeSize) {
    check();
    const res = await handle.read(probe, probeRead, probeSize - probeRead, probeRead);
    if (!res.bytesRead) break;
    probeRead += res.bytesRead;
  }
  const probeSlice = probe.subarray(0, probeRead);
  const classified = classifyPrefix(probeSlice, BigInt(probeRead) < before.size);
  if (!classified.binary) {
    const after = await handle.stat({ bigint: true });
    await verifyParents(parents);
    await verifyPath(root, absolute, before);
    check();
    if (!sameFile(before, after)) throw new Error("file-raced");
    return undefined;
  }
  if (before.size <= BigInt(MAX_BINARY_HASH_BYTES)) {
    const hash = createHash("sha256");
    hash.update(probeSlice);
    let streamed = BigInt(probeRead);
    const chunk = Buffer.alloc(BINARY_STREAM_CHUNK);
    while (streamed < before.size) {
      check();
      const res = await handle.read(chunk, 0, chunk.length, Number(streamed));
      if (!res.bytesRead) break;
      hash.update(chunk.subarray(0, res.bytesRead));
      streamed += BigInt(res.bytesRead);
    }
    const extra = await handle.read(chunk, 0, 1, Number(streamed));
    streamed += BigInt(extra.bytesRead);
    const after = await handle.stat({ bigint: true });
    await verifyParents(parents);
    if (streamed !== before.size || !sameFile(before, after)) throw new Error("file-raced");
    await verifyPath(root, absolute, before);
    check();
    return { size: Number(before.size), sha256: hash.digest("hex"), format: classified.format };
  }
  const after = await handle.stat({ bigint: true });
  await verifyParents(parents);
  await verifyPath(root, absolute, before);
  check();
  if (!sameFile(before, after)) throw new Error("file-raced");
  return { size: Number(before.size), format: classified.format };
}

/** Safe, bounded directory walk for non-Git workspaces (never follows directory symlinks). */
async function enumerateNonGitWorkspace(
  root: string,
  limits: CaptureLimits,
  omitted: Map<string, string>,
  check: () => void,
): Promise<{ paths: string[]; complete: boolean }> {
  const paths: string[] = [];
  let complete = true;
  let enumBytes = 0;

  const walk = async (relDir: string, depth: number): Promise<void> => {
    check();
    if (depth > limits.maxDepth) {
      omitted.set(relDir ? `${relDir}/` : ".", "depth-limit");
      complete = false;
      return;
    }
    const absDir = relDir ? join(root, relDir) : root;
    const entries = await readdir(absDir, { withFileTypes: true });
    for (const entry of entries) {
      check();
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (NON_GIT_SKIP_DIRS.has(entry.name) || limits.exclude.some(p => relPath === p || relPath.startsWith(`${p}/`))) {
          omitted.set(`${relPath}/`, "policy");
          continue;
        }
        await walk(relPath, depth + 1);
      } else {
        enumBytes += Buffer.byteLength(relPath) + 1;
        if (enumBytes > limits.maxEnumerationBytes) throw new Error("enumeration-limit");
        if (paths.length >= limits.maxFiles) {
          complete = false;
          return;
        }
        paths.push(relPath);
      }
    }
  };

  await walk("", 1);
  return { paths, complete };
}

function validateLimits(limits: CaptureLimits): void {
  for (const [key, value] of Object.entries(limits)) {
    if (key !== "exclude" && key !== "includeIgnored" && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)) {
      throw new Error("invalid-capture-limit");
    }
  }
  if (limits.exclude.length > limits.maxFiles || !limits.exclude.every(p => validPath(p)) ||
      limits.exclude.reduce((n, p) => n + Buffer.byteLength(p), 0) > limits.maxEnumerationBytes) {
    throw new Error("invalid-exclusion-prefix");
  }
  if (limits.includeIgnored.length > MAX_INCLUDED_IGNORED || !limits.includeIgnored.every(p => validPath(p))) {
    throw new Error("invalid-included-path");
  }
}

async function capturePathSet(
  root: string,
  rootStat: BigIntStats,
  paths: readonly string[],
  ignored: ReadonlySet<string>,
  limits: CaptureLimits,
  signal: AbortSignal,
  omitted: Map<string, string>,
  issues: Set<string>,
): Promise<{ files: Map<string, Buffer>; binaries: Map<string, BinaryEntry>; symlinks: Map<string, string>; bytes: number }> {
  const files = new Map<string, Buffer>();
  const binaries = new Map<string, BinaryEntry>();
  const symlinks = new Map<string, string>();
  let bytes = 0;
  let reservedBytes = 0n;
  const check = (): void => { if (signal.aborted) throw new Error("capture-cancelled-or-timeout"); };

  const processPath = async (path: string): Promise<void> => {
    check();
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    let observed = false;
    let reserved = 0n;
    let kept = false;
    try {
      if (!validPath(path)) throw new Error("unsupported-path");
      if (ignored.has(path) || sensitivePath(path) || limits.exclude.some(p => path === p || path.startsWith(`${p}/`))) {
        omitted.set(path, "policy"); return;
      }
      const parts = path.split("/");
      if (parts.length > limits.maxDepth) throw new Error("depth-limit");
      const parents = [{ path: root, stat: rootStat }];
      for (let i = 1; i < parts.length; i++) {
        const parent = join(root, ...parts.slice(0, i));
        const stat = await lstat(parent, { bigint: true });
        if (!stat.isDirectory() || stat.ino === 0n) throw new Error("unsafe-parent");
        parents.push({ path: parent, stat });
      }
      const absolute = resolve(root, path);
      const local = relative(root, absolute);
      if (!local || isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)) throw new Error("unsupported-path");
      const metadata = await lstat(absolute, { bigint: true });
      observed = true;
      if (metadata.isSymbolicLink() && metadata.ino !== 0n) {
        const target = await readlink(absolute);
        await verifyParents(parents);
        const current = await lstat(absolute, { bigint: true });
        if (!sameIdentity(metadata, current) || !current.isSymbolicLink() || metadata.size !== current.size ||
            metadata.mtimeNs !== current.mtimeNs || metadata.ctimeNs !== current.ctimeNs) throw new Error("file-raced");
        const linked = relative(root, resolve(dirname(absolute), target)).split(sep).join("/");
        if (!isAbsolute(target) && validPath(linked)) symlinks.set(path, target);
        else throw new Error("unsupported-file-type");
        return;
      }
      if (!metadata.isFile() || metadata.nlink !== 1n) throw new Error("unsupported-file-type");
      if (metadata.ino === 0n) throw new Error("unverifiable-file-identity");
      check();
      const flags = process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      handle = await open(absolute, flags);
      if (process.platform === "linux" && await realpath(`/proc/self/fd/${handle.fd}`) !== absolute) throw new Error("unsafe-open-file");
      const before = await handle.stat({ bigint: true });
      if (!sameFile(metadata, before)) throw new Error("file-raced");
      await verifyParents(parents);
      await verifyPath(root, absolute, before);
      check();
      if (before.size > BigInt(limits.maxFileBytes)) {
        const binary = await probeAndStreamBinary(handle, root, absolute, before, parents, check);
        if (binary) { binaries.set(path, binary); return; }
        throw new Error("file-size-limit");
      }
      if (reservedBytes + before.size > BigInt(limits.maxBytes)) {
        const binary = await probeAndStreamBinary(handle, root, absolute, before, parents, check);
        if (binary) { binaries.set(path, binary); return; }
        throw new Error("memory-limit");
      }
      reserved = before.size;
      reservedBytes += reserved;
      const buffer = Buffer.alloc(Number(before.size) + 1);
      let read = 0;
      while (read < buffer.length) {
        check();
        const result = await handle.read(buffer, read, buffer.length - read, read);
        if (!result.bytesRead) break;
        read += result.bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      await verifyParents(parents);
      if (BigInt(read) !== before.size || !sameFile(before, after)) throw new Error("file-raced");
      await verifyPath(root, absolute, before);
      check();
      const content = buffer.subarray(0, read);
      let text: string | undefined;
      if (!content.includes(0)) {
        try { text = utf8Decoder.decode(content); } catch { text = undefined; }
      }
      if (text === undefined) {
        const sha256 = createHash("sha256").update(content).digest("hex");
        const format = detectBinaryFormat(content) ?? "binary";
        binaries.set(path, { size: content.length, sha256, format });
        return;
      }
      if (sensitiveContent(text)) { omitted.set(path, "policy"); return; }
      files.set(path, content);
      bytes += content.length;
      kept = true;
    } catch (error) {
      if (!observed && (error as NodeJS.ErrnoException).code === "ENOENT") return;
      const reason = error instanceof Error && !("code" in error) ? error.message : "file-unavailable";
      omitted.set(path, reason);
      issues.add(reason);
      if (reason === "capture-cancelled-or-timeout") throw error;
    } finally {
      if (!kept && reserved > 0n) reservedBytes -= reserved;
      await handle?.close();
    }
  };

  let nextIndex = 0;
  const workerCount = Math.min(CAPTURE_CONCURRENCY, paths.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (!signal.aborted) {
      const idx = nextIndex++;
      if (idx >= paths.length) break;
      const target = paths[idx];
      if (target !== undefined) await processPath(target);
    }
  });
  const results = await Promise.allSettled(workers);
  const fatal = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (fatal) throw fatal.reason;
  check();
  return { files, binaries, symlinks, bytes };
}

/** Securely capture a specific set of relative paths (used by Current Git diff). */
export async function captureWorkspacePaths(
  root: string,
  paths: readonly string[],
  options: Partial<CaptureLimits> = {},
  cancellation?: AbortSignal,
): Promise<Snapshot> {
  const limits = { ...defaultLimits, ...options };
  validateLimits(limits);
  const startedAt = Date.now();
  const signal = AbortSignal.any([AbortSignal.timeout(limits.maxMs), ...(cancellation ? [cancellation] : [])]);
  const omitted = new Map<string, string>(limits.exclude.map(p => [p, "policy"]));
  const issues = new Set<string>();
  let files = new Map<string, Buffer>();
  let binaries = new Map<string, BinaryEntry>();
  let symlinks = new Map<string, string>();
  let bytes = 0;
  let enumerationComplete = false;
  try {
    if (signal.aborted) throw new Error("capture-cancelled-or-timeout");
    if (root !== await realpath(root) || await unsafeRoot(root)) throw new Error("unsafe-workspace-root");
    const rootStat = await lstat(root, { bigint: true });
    if (!rootStat.isDirectory() || rootStat.ino === 0n) throw new Error("unverifiable-root-identity");
    const capped = [...new Set(paths)].slice(0, limits.maxFiles);
    enumerationComplete = paths.length <= limits.maxFiles;
    if (!enumerationComplete) issues.add("file-count-limit");
    ({ files, binaries, symlinks, bytes } = await capturePathSet(
      root, rootStat, capped, new Set(), limits, signal, omitted, issues,
    ));
  } catch (error) {
    enumerationComplete = false;
    issues.add(error instanceof Error && !("code" in error) ? error.message : "capture-unavailable");
  }
  return { root, startedAt, finishedAt: Date.now(), files, binaries, symlinks, omitted, enumerationComplete, issues: [...issues], bytes };
}

export async function captureSnapshot(root: string, options: Partial<CaptureLimits> = {}, cancellation?: AbortSignal): Promise<Snapshot> {
  const limits = { ...defaultLimits, ...options };
  validateLimits(limits);
  const startedAt = Date.now();
  const signal = AbortSignal.any([AbortSignal.timeout(limits.maxMs), ...(cancellation ? [cancellation] : [])]);
  const omitted = new Map<string, string>(limits.exclude.map(p => [p, "policy"]));
  const issues = new Set<string>();
  let files = new Map<string, Buffer>();
  let binaries = new Map<string, BinaryEntry>();
  let symlinks = new Map<string, string>();
  let enumerationComplete = false;
  let bytes = 0;
  let included: string[] | undefined;
  const check = (): void => { if (signal.aborted) throw new Error("capture-cancelled-or-timeout"); };
  try {
    check();
    if (root !== await realpath(root) || await unsafeRoot(root)) throw new Error("unsafe-workspace-root");
    const rootStat = await lstat(root, { bigint: true });
    if (!rootStat.isDirectory() || rootStat.ino === 0n) throw new Error("unverifiable-root-identity");
    check();

    const gitRoot = await gitTopLevel(root, signal);
    let paths: string[];
    const ignored = new Set<string>();

    if (gitRoot) {
      // Inside a Git repo, require the worktree root so we never mix sibling projects.
      if (root !== await realpath(gitRoot)) throw new Error("workspace-root-mismatch");
      const listing = await runGit(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"], signal, limits.maxEnumerationBytes);
      const ignoredList = new TextDecoder("utf-8", { fatal: true }).decode(await runGit(
        root,
        ["ls-files", "-z", "--cached", "--others", "--ignored", "--exclude-standard", "--directory"],
        signal,
        limits.maxEnumerationBytes,
      )).split("\0").filter(Boolean);
      if (ignoredList.length + limits.exclude.length > limits.maxFiles) throw new Error("exclusion-count-limit");
      for (const path of ignoredList) { ignored.add(path); omitted.set(path, "policy"); }
      paths = [...new Set(new TextDecoder("utf-8", { fatal: true }).decode(listing).split("\0").filter(Boolean))];
      if (limits.includeIgnored.length) {
        const extra = new Set<string>();
        for (const chunk of pathspecChunks(limits.includeIgnored)) {
          const out = new TextDecoder("utf-8", { fatal: true }).decode(await runGit(
            root, ["ls-files", "-z", "--cached", "--others", "--ignored", "--exclude-standard", "--", ...chunk],
            signal, limits.maxEnumerationBytes,
          ));
          for (const path of out.split("\0")) if (path) extra.add(path);
        }
        for (const path of extra) { ignored.delete(path); omitted.delete(path); }
        paths = [...new Set([...paths, ...extra])];
        included = [...new Set(limits.includeIgnored)].sort();
      }
      enumerationComplete = paths.length <= limits.maxFiles;
      if (!enumerationComplete) issues.add("file-count-limit");
    } else {
      // Non-Git workspace fallback: bounded, symlink-safe filesystem enumeration.
      const walked = await enumerateNonGitWorkspace(root, limits, omitted, check);
      paths = walked.paths;
      enumerationComplete = walked.complete;
      if (!enumerationComplete) issues.add("file-count-limit");
    }

    ({ files, binaries, symlinks, bytes } = await capturePathSet(
      root, rootStat, paths.slice(0, limits.maxFiles), ignored, limits, signal, omitted, issues,
    ));
  } catch (error) {
    enumerationComplete = false;
    issues.add(error instanceof Error && !("code" in error) ? error.message : "capture-unavailable");
  }
  return { root, startedAt, finishedAt: Date.now(), files, binaries, symlinks, omitted,
    ...(included ? { included } : {}), enumerationComplete, issues: [...issues], bytes };
}
