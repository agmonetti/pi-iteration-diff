import { createHash } from "node:crypto";

export interface BinaryEntry {
  readonly size: number;
  /** SHA-256 hex digest; undefined only when exceeding the streaming hash cap. */
  readonly sha256?: string;
  /** Detected binary format (e.g. "PNG", "JPEG", "PDF", "ZIP", "WASM", "binary"). */
  readonly format: string;
}

export interface Snapshot {
  readonly root: string;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly files: ReadonlyMap<string, Buffer>;
  readonly binaries?: ReadonlyMap<string, BinaryEntry>;
  readonly symlinks?: ReadonlyMap<string, string>;
  readonly omitted: ReadonlyMap<string, string>;
  /** Opt-in Git-ignored path prefixes whose contents were enumerated despite ignored ancestors. */
  readonly included?: readonly string[];
  readonly enumerationComplete: boolean;
  readonly issues: readonly string[];
  readonly bytes: number;
}

export interface FileDelta {
  readonly path: string;
  readonly previousPath?: string;
  readonly similarity?: number;
  readonly kind: "created" | "modified" | "deleted" | "renamed";
  readonly before?: Buffer;
  readonly after?: Buffer;
  readonly binary?: { readonly before?: BinaryEntry; readonly after?: BinaryEntry };
  readonly symlink?: { readonly before?: string; readonly after?: string };
}

export interface NetDelta {
  readonly status: "complete" | "partial";
  readonly changes: readonly FileDelta[];
  readonly issues: readonly string[];
}

const MAGIC_SIGNATURES: ReadonlyArray<readonly [number, readonly number[], string, boolean?]> = [
  [0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "PNG"],
  [0, [0xff, 0xd8, 0xff], "JPEG"],
  [0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61], "GIF"],
  [0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61], "GIF"],
  [0, [0x25, 0x50, 0x44, 0x46, 0x2d], "PDF"],
  [0, [0x50, 0x4b, 0x03, 0x04], "ZIP"],
  [0, [0x50, 0x4b, 0x05, 0x06], "ZIP"],
  [0, [0x50, 0x4b, 0x07, 0x08], "ZIP"],
  [0, [0x1f, 0x8b], "GZIP"],
  [0, [0x28, 0xb5, 0x2f, 0xfd], "ZSTD"],
  [0, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], "XZ"],
  [0, [0x42, 0x5a, 0x68], "BZIP2"],
  [0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], "7Z"],
  [0, [0x7f, 0x45, 0x4c, 0x46], "ELF"],
  [0, [0x00, 0x61, 0x73, 0x6d], "WASM"],
  [0, [0xfe, 0xed, 0xfa, 0xce], "Mach-O"],
  [0, [0xfe, 0xed, 0xfa, 0xcf], "Mach-O"],
  [0, [0xce, 0xfa, 0xed, 0xfe], "Mach-O"],
  [0, [0xcf, 0xfa, 0xed, 0xfe], "Mach-O"],
  [0, [0xca, 0xfe, 0xba, 0xbe], "Mach-O"],
  [0, [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00], "SQLite"],
  [4, [0x66, 0x74, 0x79, 0x70], "MP4"],
  [0, [0x4f, 0x67, 0x67, 0x53], "OGG"],
  [0, [0x66, 0x4c, 0x61, 0x43], "FLAC"],
  [0, [0x49, 0x44, 0x33], "MP3"],
  [0, [0x77, 0x4f, 0x46, 0x46], "WOFF"],
  [0, [0x77, 0x4f, 0x46, 0x32], "WOFF2"],
  [0, [0x4f, 0x54, 0x54, 0x4f], "OTF"],
  [0, [0x00, 0x01, 0x00, 0x00], "TTF"],
  [0, [0x00, 0x00, 0x01, 0x00], "ICO"],
  [0, [0x42, 0x4d], "BMP", true],
  [0, [0x4d, 0x5a], "PE", true],
];

function matchesBytes(buf: Buffer, offset: number, sig: readonly number[]): boolean {
  if (buf.length < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (buf[offset + i] !== sig[i]) return false;
  return true;
}

/** Identify common binary container/media/executable formats by magic bytes. */
export function detectBinaryFormat(buf: Buffer): string | undefined {
  if (matchesBytes(buf, 0, [0x52, 0x49, 0x46, 0x46])) {
    if (matchesBytes(buf, 8, [0x57, 0x45, 0x42, 0x50])) return "WebP";
    if (matchesBytes(buf, 8, [0x57, 0x41, 0x56, 0x45])) return "WAV";
  }
  for (const [offset, sig, label, needsNul] of MAGIC_SIGNATURES) {
    if (matchesBytes(buf, offset, sig) && (!needsNul || buf.includes(0))) return label;
  }
  return undefined;
}

const RENAME_MIN_SIMILARITY = 50;
const RENAME_FUZZY_CAP = 200;

function basename(path: string): string {
  const index = path.lastIndexOf("/");
  return index >= 0 ? path.slice(index + 1) : path;
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

function exactKey(delta: FileDelta): string | undefined {
  const buf = delta.kind === "deleted" ? delta.before : delta.after;
  if (buf) {
    if (buf.length === 0) return undefined;
    return `t:${buf.length}:${createHash("sha256").update(buf).digest("hex")}`;
  }
  const bin = delta.kind === "deleted" ? delta.binary?.before : delta.binary?.after;
  if (bin?.sha256 && bin.size > 0) return `b:${bin.size}:${bin.sha256}`;
  const sym = delta.kind === "deleted" ? delta.symlink?.before : delta.symlink?.after;
  if (sym !== undefined) return `s:${sym}`;
  return undefined;
}

function lineByteWeights(buf: Buffer): Map<string, number> {
  const map = new Map<string, number>();
  let start = 0;
  for (let i = 0; i <= buf.length; i++) {
    if (i === buf.length || buf[i] === 10) {
      const end = i < buf.length ? i + 1 : i;
      if (end > start) {
        const line = buf.subarray(start, end).toString("utf8");
        map.set(line, (map.get(line) ?? 0) + (end - start));
      }
      start = end;
    }
  }
  return map;
}

function lineSimilarity(a: Map<string, number>, aBytes: number, b: Map<string, number>, bBytes: number): number {
  const denom = Math.max(aBytes, bBytes);
  if (denom === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let matched = 0;
  for (const [line, weight] of small) {
    const other = large.get(line);
    if (other !== undefined) matched += Math.min(weight, other);
  }
  return Math.floor((matched * 100) / denom);
}

function makeRenamed(del: FileDelta, cre: FileDelta, similarity: number): FileDelta {
  const binary = del.binary?.before || cre.binary?.after
    ? { ...(del.binary?.before ? { before: del.binary.before } : {}), ...(cre.binary?.after ? { after: cre.binary.after } : {}) }
    : undefined;
  let symlink: { before?: string; after?: string } | undefined;
  if (del.symlink?.before !== undefined || cre.symlink?.after !== undefined) {
    symlink = {};
    if (del.symlink?.before !== undefined) symlink.before = del.symlink.before;
    if (cre.symlink?.after !== undefined) symlink.after = cre.symlink.after;
  }
  return {
    path: cre.path,
    previousPath: del.path,
    similarity,
    kind: "renamed",
    ...(del.before ? { before: del.before } : {}),
    ...(cre.after ? { after: cre.after } : {}),
    ...(binary ? { binary } : {}),
    ...(symlink ? { symlink } : {}),
  };
}

function detectRenames(changes: FileDelta[]): FileDelta[] {
  const deleted: FileDelta[] = [];
  const created: FileDelta[] = [];
  const rest: FileDelta[] = [];
  for (const change of changes) {
    if (change.kind === "deleted") deleted.push(change);
    else if (change.kind === "created") created.push(change);
    else rest.push(change);
  }
  if (!deleted.length || !created.length) return changes;

  const matchedDeleted = new Set<number>();
  const matchedCreated = new Set<number>();
  const renamed: FileDelta[] = [];

  // Phase 1: exact matches (100% content, binary hash, or symlink target).
  const byKey = new Map<string, number[]>();
  for (let i = 0; i < deleted.length; i++) {
    const key = exactKey(deleted[i]!);
    if (!key) continue;
    const list = byKey.get(key);
    if (list) list.push(i); else byKey.set(key, [i]);
  }
  const exactPairs: { d: number; c: number; sameName: number; prefix: number }[] = [];
  for (let c = 0; c < created.length; c++) {
    const key = exactKey(created[c]!);
    const list = key ? byKey.get(key) : undefined;
    if (!list) continue;
    const crePath = created[c]!.path;
    const creName = basename(crePath);
    for (const d of list) {
      const delPath = deleted[d]!.path;
      exactPairs.push({ d, c, sameName: basename(delPath) === creName ? 1 : 0, prefix: commonPrefixLength(delPath, crePath) });
    }
  }
  exactPairs.sort((a, b) => b.sameName - a.sameName || b.prefix - a.prefix ||
    created[a.c]!.path.localeCompare(created[b.c]!.path) || deleted[a.d]!.path.localeCompare(deleted[b.d]!.path));
  for (const { d, c } of exactPairs) {
    if (matchedDeleted.has(d) || matchedCreated.has(c)) continue;
    matchedDeleted.add(d);
    matchedCreated.add(c);
    renamed.push(makeRenamed(deleted[d]!, created[c]!, 100));
  }

  // Phase 2: modified text renames (similarity >= 50%), bounded for massive refactors.
  const openDel = deleted.map((item, i) => ({ item, i }))
    .filter(({ item, i }) => !matchedDeleted.has(i) && item.before && item.before.length > 0 && !item.binary && !item.symlink);
  const openCre = created.map((item, i) => ({ item, i }))
    .filter(({ item, i }) => !matchedCreated.has(i) && item.after && item.after.length > 0 && !item.binary && !item.symlink);

  if (openDel.length > 0 && openCre.length > 0 && openDel.length <= RENAME_FUZZY_CAP && openCre.length <= RENAME_FUZZY_CAP) {
    const delWeights = openDel.map(({ item }) => ({ bytes: item.before!.length, weights: lineByteWeights(item.before!) }));
    const creWeights = openCre.map(({ item }) => ({ bytes: item.after!.length, weights: lineByteWeights(item.after!) }));
    const fuzzyPairs: { d: number; c: number; score: number; sameName: number; prefix: number }[] = [];
    for (let di = 0; di < openDel.length; di++) {
      const dw = delWeights[di]!;
      const delPath = openDel[di]!.item.path;
      const delName = basename(delPath);
      for (let ci = 0; ci < openCre.length; ci++) {
        const cw = creWeights[ci]!;
        if (Math.min(dw.bytes, cw.bytes) * 100 < Math.max(dw.bytes, cw.bytes) * RENAME_MIN_SIMILARITY) continue;
        const score = lineSimilarity(dw.weights, dw.bytes, cw.weights, cw.bytes);
        if (score < RENAME_MIN_SIMILARITY) continue;
        const crePath = openCre[ci]!.item.path;
        fuzzyPairs.push({ d: openDel[di]!.i, c: openCre[ci]!.i, score, sameName: delName === basename(crePath) ? 1 : 0, prefix: commonPrefixLength(delPath, crePath) });
      }
    }
    fuzzyPairs.sort((a, b) => b.score - a.score || b.sameName - a.sameName || b.prefix - a.prefix ||
      created[a.c]!.path.localeCompare(created[b.c]!.path) || deleted[a.d]!.path.localeCompare(deleted[b.d]!.path));
    for (const { d, c, score } of fuzzyPairs) {
      if (matchedDeleted.has(d) || matchedCreated.has(c)) continue;
      matchedDeleted.add(d);
      matchedCreated.add(c);
      renamed.push(makeRenamed(deleted[d]!, created[c]!, score));
    }
  }

  for (let i = 0; i < deleted.length; i++) if (!matchedDeleted.has(i)) rest.push(deleted[i]!);
  for (let i = 0; i < created.length; i++) if (!matchedCreated.has(i)) rest.push(created[i]!);
  return [...rest, ...renamed];
}

/** Missing content is absence only after a full enumeration, never after omission. */
export function compareSnapshots(before: Snapshot, after: Snapshot): NetDelta {
  if (before.root !== after.root) throw new Error("Snapshot roots differ");
  const issues = [...new Set([...before.issues, ...after.issues])];
  const changes: FileDelta[] = [];
  const unknown = (snapshot: Snapshot, path: string): boolean => {
    if (!snapshot.enumerationComplete) return true;
    if (snapshot.omitted.has(path)) return true;
    // An ignored ancestor hides absence, unless an opt-in include enumerated this path.
    if (snapshot.included?.some(p => path === p || path.startsWith(`${p}/`))) return false;
    const parts = path.split("/");
    return parts.some((_, i) => {
      const prefix = parts.slice(0, i + 1).join("/");
      return snapshot.omitted.has(prefix) || snapshot.omitted.has(`${prefix}/`);
    });
  };
  for (const path of new Set([...before.omitted.keys(), ...after.omitted.keys()])) {
    const old = before.omitted.get(path);
    const next = after.omitted.get(path);
    if ((old?.startsWith("symlink:") || next?.startsWith("symlink:")) && old !== next &&
        !issues.includes("unknown-endpoint")) issues.push("unknown-endpoint");
  }
  const allPaths = new Set<string>([
    ...before.files.keys(), ...after.files.keys(),
    ...(before.binaries?.keys() ?? []), ...(after.binaries?.keys() ?? []),
    ...(before.symlinks?.keys() ?? []), ...(after.symlinks?.keys() ?? []),
  ]);
  for (const path of allPaths) {
    const oldText = before.files.get(path);
    const nextText = after.files.get(path);
    const oldBin = before.binaries?.get(path);
    const nextBin = after.binaries?.get(path);
    const oldSym = before.symlinks?.get(path);
    const nextSym = after.symlinks?.get(path);
    const hasBefore = !!(oldText || oldBin || oldSym !== undefined);
    const hasAfter = !!(nextText || nextBin || nextSym !== undefined);
    if ((!hasBefore && unknown(before, path)) || (!hasAfter && unknown(after, path))) {
      if (!issues.includes("unknown-endpoint")) issues.push("unknown-endpoint");
      continue;
    }
    if (oldText && nextText && oldText.equals(nextText)) continue;
    if (oldSym !== undefined && nextSym !== undefined && oldSym === nextSym) continue;
    if (oldBin && nextBin) {
      if (oldBin.sha256 && nextBin.sha256) {
        if (oldBin.size === nextBin.size && oldBin.sha256 === nextBin.sha256) continue;
      } else if (oldBin.size === nextBin.size) {
        if (!issues.includes("unknown-endpoint")) issues.push("unknown-endpoint");
        continue;
      }
    }
    let kind: "created" | "deleted" | "modified";
    if (!hasBefore) kind = "created";
    else if (!hasAfter) kind = "deleted";
    else kind = "modified";
    const binary = oldBin || nextBin
      ? { ...(oldBin ? { before: oldBin } : {}), ...(nextBin ? { after: nextBin } : {}) }
      : undefined;
    let symlink: { before?: string; after?: string } | undefined;
    if (oldSym !== undefined || nextSym !== undefined) {
      symlink = {};
      if (oldSym !== undefined) symlink.before = oldSym;
      if (nextSym !== undefined) symlink.after = nextSym;
    }
    changes.push({
      path,
      kind,
      ...(oldText ? { before: oldText } : {}),
      ...(nextText ? { after: nextText } : {}),
      ...(binary ? { binary } : {}),
      ...(symlink ? { symlink } : {}),
    });
  }
  const resolved = detectRenames(changes);
  resolved.sort((a, b) => a.path.localeCompare(b.path));
  return { status: issues.length || !before.enumerationComplete || !after.enumerationComplete ? "partial" : "complete", changes: resolved, issues };
}
