import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { parseKeymap, type KeyOverrides } from "./keymap.js";

export const KEYMAP_FILE = "iteration-diff-keys.json";
const MAX_BYTES = 16_384;

type KeymapLoad = ReturnType<typeof parseKeymap> & { unknownActions?: Record<string, unknown> };

export function loadKeymap(dir = getAgentDir()): KeymapLoad {
  const path = join(dir, KEYMAP_FILE);
  let fd: number | undefined;
  const fail = (error: string): ReturnType<typeof parseKeymap> => ({ overrides: {}, warnings: [], error });
  try {
    const parent = statSync(dir, { bigint: true });
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile() || before.size > MAX_BYTES) return fail("Invalid or oversized keybindings file.");
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd, { bigint: true });
    const same = (stat: typeof opened): boolean => stat.isFile() && stat.ino === opened.ino && stat.dev === opened.dev &&
      stat.size === opened.size && stat.mtimeNs === opened.mtimeNs && stat.ctimeNs === opened.ctimeNs;
    if (parent.ino === 0n || opened.ino === 0n || !same(before)) return fail("Could not verify the keybindings file.");
    const buffer = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (!count) return fail("Keybindings file changed while reading.");
      offset += count;
    }
    const parentAfter = statSync(dir, { bigint: true });
    if (parent.dev !== parentAfter.dev || parent.ino !== parentAfter.ino ||
        !same(fstatSync(fd, { bigint: true })) || !same(lstatSync(path, { bigint: true }))) return fail("Keybindings file changed while reading.");
    const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
    if (!data || typeof data !== "object" || !("version" in data) || data.version !== 2 || !("keybindings" in data)) {
      return fail("Unsupported keybindings file format.");
    }
    const parsed = parseKeymap(data.keybindings);
    if (!parsed.warnings.length || parsed.error) return parsed;
    return { ...parsed, unknownActions: Object.fromEntries(Object.entries(data.keybindings as object)
      .filter(([name]) => !Object.hasOwn(parsed.overrides, name))) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && fd === undefined) return { overrides: {}, warnings: [] };
    if (error instanceof SyntaxError) return fail("Malformed keybindings JSON.");
    return fail("Keybindings file could not be read safely.");
  } finally { if (fd !== undefined) closeSync(fd); }
}

export function saveKeymap(overrides: KeyOverrides, dir = getAgentDir()): void {
  const existing = loadKeymap(dir);
  if (existing.error) throw new Error(`${existing.error} Fix or remove ${KEYMAP_FILE} first.`);
  const parsed = parseKeymap(overrides);
  if (parsed.error) throw new Error(parsed.error);
  const target = join(dir, KEYMAP_FILE);
  const temp = `${target}.${randomUUID()}.tmp`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const json = JSON.stringify({ version: 2, keybindings: { ...existing.unknownActions, ...parsed.overrides } }) + "\n";
    if (Buffer.byteLength(json) > MAX_BYTES) throw new Error("Keybindings file would exceed its size limit.");
    writeFileSync(temp, json, { flag: "wx", mode: 0o600 });
    renameSync(temp, target);
  } finally {
    try { unlinkSync(temp); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
