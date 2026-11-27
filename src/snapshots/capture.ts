import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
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
}

export const defaultLimits: Readonly<CaptureLimits> = {
  maxFiles: 50_000,
  maxFileBytes: 8 * 1024 * 1024,
  maxBytes: 128 * 1024 * 1024,
  maxEnumerationBytes: 16 * 1024 * 1024,
  maxDepth: 64,
  maxMs: 10_000,
  exclude: [],
};

const BINARY_PROBE_BYTES = 8_192;
const BINARY_STREAM_CHUNK = 65_536;
const MAX_BINARY_HASH_BYTES = 64 * 1024 * 1024;
const CAPTURE_CONCURRENCY = 16;

/** Bounded, read-only Git subprocess; stderr and contents never enter diagnostics. */
async function git(root: string, args: string[], signal: AbortSignal, cap: number): Promise<Buffer> {
  return new Promise((fulfill, reject) => {
    // These metadata-only commands must not inherit repository overrides or launch fsmonitor/pagers.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
    const child = spawn("git", ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", "-C", root, ...args], {
      shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
      env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: Error | undefined;
    const stop = (): void => { failure ??= new Error("capture-cancelled-or-timeout"); child.kill("SIGKILL"); };
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    child.stdout.on("data", (chunk: Buffer) => {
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
  });
}

export async function workspaceRoot(cwd: string, signal: AbortSignal = AbortSignal.timeout(defaultLimits.maxMs)): Promise<string> {
  const root = await realpath((await git(cwd, ["rev-parse", "--show-toplevel"], signal, 16_384)).toString("utf8").replace(/\r?\n$/, ""));
  if (await unsafeRoot(root)) throw new Error("unsafe-workspace-root");
  return root;
}

async function unsafeRoot(root: string): Promise<boolean> {
  return root === parse(root).root || root === await realpath(homedir());
}

function validPath(path: string): boolean {
  return !!path && !path.includes("\0") && !isAbsolute(path) && !path.split("/").some(p =>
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
  while (i >= Math.max(0, len - 4) && (buf[i]! & 0xc0) === 0x80) i--;
  if (i < 0) return buf;
  const lead = buf[i]!;
  if ((lead & 0x80) === 0) return buf;
  const expected = (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 0;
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
    // Probe one extra byte to detect silent growth before post-read stat.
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

export async function captureSnapshot(root: string, options: Partial<CaptureLimits> = {}, cancellation?: AbortSignal): Promise<Snapshot> {
  const limits = { ...defaultLimits, ...options };
  for (const [key, value] of Object.entries(limits)) {
    if (key !== "exclude" && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)) throw new Error("invalid-capture-limit");
  }
  if (limits.exclude.length > limits.maxFiles || !limits.exclude.every(p => validPath(p)) ||
      limits.exclude.reduce((n, p) => n + Buffer.byteLength(p), 0) > limits.maxEnumerationBytes) throw new Error("invalid-exclusion-prefix");
  const startedAt = Date.now();
  const signal = AbortSignal.any([AbortSignal.timeout(limits.maxMs), ...(cancellation ? [cancellation] : [])]);
  const files = new Map<string, Buffer>();
  const binaries = new Map<string, BinaryEntry>();
  const symlinks = new Map<string, string>();
  const omitted = new Map<string, string>(limits.exclude.map(p => [p, "policy"]));
  const issues = new Set<string>();
  let enumerationComplete = false;
  let bytes = 0;
  let reservedBytes = 0n;
  const check = (): void => { if (signal.aborted) throw new Error("capture-cancelled-or-timeout"); };
  try {
    check();
    if (root !== await realpath(root) || await unsafeRoot(root)) throw new Error("unsafe-workspace-root");
    const rootStat = await lstat(root, { bigint: true });
    if (!rootStat.isDirectory() || rootStat.ino === 0n) throw new Error("unverifiable-root-identity");
    // Require the worktree root, not a directory prefix that could include sibling projects.
    if (root !== await workspaceRoot(root, signal)) throw new Error("workspace-root-mismatch");
    check();
    const listing = await git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"], signal, limits.maxEnumerationBytes);
    const ignored = new Set(new TextDecoder("utf-8", { fatal: true }).decode(await git(root,
      ["ls-files", "-z", "--cached", "--others", "--ignored", "--exclude-standard", "--directory"], signal, limits.maxEnumerationBytes)).split("\0").filter(Boolean));
    if (ignored.size + limits.exclude.length > limits.maxFiles) throw new Error("exclusion-count-limit");
    for (const path of ignored) omitted.set(path, "policy");
    const paths = [...new Set(new TextDecoder("utf-8", { fatal: true }).decode(listing).split("\0").filter(Boolean))];
    enumerationComplete = paths.length <= limits.maxFiles;
    if (!enumerationComplete) issues.add("file-count-limit");
    const capped = paths.slice(0, limits.maxFiles);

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
        // Windows does not implement POSIX no-follow/non-blocking open flags.
        const flags = process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
        handle = await open(absolute, flags);
        // Retain Linux's additional descriptor-path guarantee; other hosts use the shared identity protocol.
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
    const workerCount = Math.min(CAPTURE_CONCURRENCY, capped.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (!signal.aborted) {
        const idx = nextIndex++;
        if (idx >= capped.length) break;
        await processPath(capped[idx]!);
      }
    });
    const results = await Promise.allSettled(workers);
    const fatal = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (fatal) throw fatal.reason;
    check();
  } catch (error) {
    enumerationComplete = false;
    issues.add(error instanceof Error && !("code" in error) ? error.message : "capture-unavailable");
  }
  return { root, startedAt, finishedAt: Date.now(), files, binaries, symlinks, omitted, enumerationComplete, issues: [...issues], bytes };
}
