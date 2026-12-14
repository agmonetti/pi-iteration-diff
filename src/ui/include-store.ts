import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { MAX_INCLUDED_IGNORED } from "../snapshots/capture.js";

/** Per-repository opt-in list of Git-ignored paths to capture, keyed by worktree root. */
export const INCLUDE_FILE = "iteration-diff-includes.json";
const MAX_BYTES = 256 * 1024;
const MAX_REPOS = 256;
const MAX_PATH_BYTES = 1024;

export type IncludeMap = Readonly<Record<string, readonly string[]>>;
export type IncludeLoad = { status: "ok"; value: IncludeMap } | { status: "invalid" | "error"; value: IncludeMap };

/** Normalizes one user-entered path: repository-relative, `/`-separated, no `.`/`..`/`.git` segments. */
export function normalizeIncludePath(raw: string): string | undefined {
  const path = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!path || isAbsolute(path) || /^[a-z]:/i.test(path) || path.includes("\0") ||
      Buffer.byteLength(path) > MAX_PATH_BYTES) return undefined;
  if (path.split("/").some(p => p === "" || p === "." || p === ".." || p.toLowerCase() === ".git")) return undefined;
  return path;
}

/** One path per line; blank lines and `#` comments are skipped. Returns rejected lines too. */
export function parseIncludeText(text: string): { paths: string[]; rejected: string[] } {
  const paths: string[] = [];
  const rejected: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const path = normalizeIncludePath(trimmed);
    if (!path) rejected.push(trimmed);
    else if (!paths.includes(path)) paths.push(path);
  }
  if (paths.length > MAX_INCLUDED_IGNORED) rejected.push(...paths.splice(MAX_INCLUDED_IGNORED));
  return { paths, rejected };
}

function parseMap(data: unknown): IncludeMap | undefined {
  if (!data || typeof data !== "object" || (data as { version?: unknown }).version !== 1) return;
  const repos = (data as { repos?: unknown }).repos;
  if (!repos || typeof repos !== "object" || Array.isArray(repos)) return;
  const entries = Object.entries(repos as Record<string, unknown>);
  if (entries.length > MAX_REPOS) return;
  const value: Record<string, readonly string[]> = {};
  for (const [root, list] of entries) {
    if (!isAbsolute(root) || !Array.isArray(list) || list.length > MAX_INCLUDED_IGNORED) return;
    const paths = list.map(item => (typeof item === "string" ? normalizeIncludePath(item) : undefined));
    if (paths.some(p => p === undefined)) return;
    if (paths.length) value[root] = [...new Set(paths as string[])];
  }
  return value;
}

export function loadIncludes(dir = getAgentDir()): IncludeLoad {
  let fd: number | undefined;
  try {
    fd = openSync(join(dir, INCLUDE_FILE), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) return { status: "invalid", value: {} };
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (!count) return { status: "invalid", value: {} };
      offset += count;
    }
    const value = parseMap(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer)));
    return value ? { status: "ok", value } : { status: "invalid", value: {} };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "ok", value: {} };
    if (error instanceof SyntaxError || error instanceof TypeError) return { status: "invalid", value: {} };
    return { status: "error", value: {} };
  } finally { if (fd !== undefined) closeSync(fd); }
}

/** Replaces one repository's list; refuses to overwrite a file it could not parse. */
export function saveIncludes(root: string, paths: readonly string[], dir = getAgentDir()): IncludeMap {
  const current = loadIncludes(dir);
  if (current.status !== "ok") throw new Error(`Fix or remove ${INCLUDE_FILE} first.`);
  const repos: Record<string, readonly string[]> = { ...current.value };
  if (paths.length) repos[root] = [...paths]; else delete repos[root];
  if (Object.keys(repos).length > MAX_REPOS) throw new Error("Too many repositories with included ignored paths.");
  const json = JSON.stringify({ version: 1, repos }, null, 2) + "\n";
  if (Buffer.byteLength(json) > MAX_BYTES) throw new Error("Included paths file would exceed its size limit.");
  const target = join(dir, INCLUDE_FILE);
  const temp = `${target}.${randomUUID()}.tmp`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temp, json, { flag: "wx", mode: 0o600 });
    renameSync(temp, target);
  } finally {
    try { unlinkSync(temp); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return repos;
}
