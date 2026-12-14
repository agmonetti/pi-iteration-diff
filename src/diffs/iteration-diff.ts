import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";
import type { CaptureState, CapturedWindow } from "../lifecycle/iteration-capture.js";
import type { CurrentGitDiffResult, GitFileStatus } from "../snapshots/git-ops.js";
import { detectBinaryFormat, type BinaryEntry, type FileDelta } from "../snapshots/model.js";

export interface IterationView {
  readonly key: string;
  readonly title: string;
  readonly notices: readonly string[];
  readonly files: readonly DiffFile[];
  readonly omittedFilePaths?: readonly string[];
  readonly captureIncomplete?: boolean;
  readonly sections?: readonly DiffSection[];
}

export interface DiffSection {
  readonly start: number;
  readonly count: number;
  readonly label: "Tracked" | "Untracked" | "Ignored";
}

export function diffSectionTitle(section: DiffSection): string {
  return `── ${section.label} (${section.count} ${section.count === 1 ? "file" : "files"}) ──`;
}

/** Reorder the already budgeted view, never rebuild a separate diff per section. */
/**
 * Groups files as Tracked, Untracked and, for opt-in included ignored paths, Ignored.
 * Other Git-ignored files are dropped.
 */
export function separateUntrackedFiles(
  view: IterationView,
  statuses: ReadonlyMap<string, GitFileStatus>,
  includedIgnored: readonly string[] = [],
): IterationView {
  const tracked: DiffFile[] = [];
  const untracked: DiffFile[] = [];
  const ignored: DiffFile[] = [];
  const sections: DiffSection[] = [];
  const notices: string[] = [];
  const included = (path: string): boolean => includedIgnored.some(p => path === p || path.startsWith(`${p}/`));
  const group = (path: string): "tracked" | "untracked" | "ignored" | undefined => {
    const status = statuses.get(path);
    if (status === "ignored") return included(path) ? "ignored" : undefined;
    return status === "untracked" ? "untracked" : "tracked";
  };
  for (const file of view.files) {
    const kind = group(file.path);
    if (!kind || (file.previousPath && !group(file.previousPath))) continue;
    (kind === "untracked" ? untracked : kind === "ignored" ? ignored : tracked).push(file);
  }
  if (tracked.length) sections.push({ start: 0, count: tracked.length, label: "Tracked" });
  if (untracked.length) sections.push({ start: tracked.length, count: untracked.length, label: "Untracked" });
  if (ignored.length) sections.push({ start: tracked.length + untracked.length, count: ignored.length, label: "Ignored" });
  let omittedTracked = 0;
  let omittedUntracked = 0;
  let omittedIgnored = 0;
  for (const path of view.omittedFilePaths ?? []) {
    const kind = group(path);
    if (kind === "untracked") omittedUntracked++;
    else if (kind === "ignored") omittedIgnored++;
    else if (kind) omittedTracked++;
  }
  if (omittedTracked) notices.push(`Tracked: ${omittedTracked} omitted by the shared file limit.`);
  if (omittedUntracked) notices.push(`Untracked: ${omittedUntracked} omitted by the shared file limit.`);
  if (omittedIgnored) notices.push(`Ignored: ${omittedIgnored} omitted by the shared file limit.`);
  if (view.captureIncomplete) notices.push("Incomplete capture: tracked or untracked changes may be missing.");
  if (view.files.length && !sections.length && !notices.length) notices.push("No reviewable changes after Git exclusions.");
  return { ...view, files: [...tracked, ...untracked, ...ignored], sections, notices: [...notices, ...view.notices] };
}

export interface DiffFile {
  readonly path: string;
  readonly previousPath?: string;
  readonly similarity?: number;
  readonly kind: "created" | "modified" | "deleted" | "renamed";
  readonly isBinary?: boolean;
  readonly binarySummary?: string;
  readonly added?: number;
  readonly removed?: number;
  readonly notice?: string;
  getRows(): readonly DiffRow[];
}

export interface DiffRow {
  readonly kind: "hunk" | "context" | "added" | "removed" | "notice";
  readonly text: string;
  readonly oldLine?: number;
  readonly newLine?: number;
}

export interface IterationDiffLimits {
  readonly files: number;
  readonly fileBytes: number;
  readonly bytes: number;
  readonly fileLines: number;
  readonly lines: number;
  readonly fileWork: number;
  readonly work: number;
  readonly context: number;
  readonly rows: number;
}

/** Generous safety bounds; difficult files degrade to lossless block hunks instead of failing. */
export const iterationDiffLimits: Readonly<IterationDiffLimits> = Object.freeze({
  files: 500,
  fileBytes: 16 * 1024 * 1024,
  bytes: 128 * 1024 * 1024,
  fileLines: 200_000,
  lines: 500_000,
  fileWork: 4_000_000,
  work: 20_000_000,
  context: 3,
  rows: 500_000,
});

const MYERS_EXACT_MAX_D = 500;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface Budget { bytes: number; lines: number; work: number }
interface TextPair { old: readonly string[]; next: readonly string[]; prefix: number; suffix: number }
type EditKind = "context" | "added" | "removed";
interface Edit { kind: EditKind; token: string; oldLine: number; newLine: number }

function formatLimitsNotice(limits: IterationDiffLimits): string {
  const fileMiB = Math.round(limits.fileBytes / (1024 * 1024));
  const totalMiB = Math.round(limits.bytes / (1024 * 1024));
  return `Límites del visor: ${limits.files} archivos; ${fileMiB} MiB y ${limits.fileLines} líneas por archivo (ambos extremos); ` +
    `${totalMiB} MiB y ${limits.lines} líneas en total; salida máxima de ${limits.rows} filas; contexto de ${limits.context} líneas.`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatSignedBytes(delta: number): string {
  const sign = delta > 0 ? "+" : delta < 0 ? "-" : "";
  return `${sign}${formatBytes(Math.abs(delta))}`;
}

function shortHash(sha256?: string): string {
  return sha256 ? sha256.slice(0, 12) : "unhashed";
}

function unavailable(file: FileDelta, notice: string): DiffFile {
  let rows: readonly DiffRow[] | undefined;
  return {
    path: file.path,
    ...(file.previousPath ? { previousPath: file.previousPath } : {}),
    ...(file.similarity !== undefined ? { similarity: file.similarity } : {}),
    kind: file.kind,
    notice,
    getRows: () => rows ??= [{ kind: "notice", text: notice }],
  };
}

/** Tokens include LF and retain CR/BOM, so EOL-only byte changes are real changes. */
function lines(text: string, limit: number): string[] | undefined {
  const result: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      if (result.length === limit) return;
      result.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) {
    if (result.length === limit) return;
    result.push(text.slice(start));
  }
  return result;
}

function matchingEdges(old: readonly string[], next: readonly string[]): TextPair {
  let prefix = 0;
  while (prefix < old.length && prefix < next.length && old[prefix] === next[prefix]) prefix++;
  let suffix = 0;
  while (suffix < old.length - prefix && suffix < next.length - prefix &&
    old[old.length - suffix - 1] === next[next.length - suffix - 1]) suffix++;
  return { old, next, prefix, suffix };
}

interface WorkCounter { remaining: number }

/** Fast exact Int32Array Myers for bounded edit distances (guarantees minimal edit script). */
function myersExact(
  a: Int32Array, aStart: number, n: number,
  b: Int32Array, bStart: number, m: number,
  maxD: number, work: WorkCounter,
): EditKind[] | undefined {
  const limitD = Math.min(maxD, n + m);
  const offset = limitD;
  const v = new Int32Array(2 * limitD + 1);
  const trace: Int32Array[] = [];
  let distance = -1;

  outer: for (let d = 0; d <= limitD; d++) {
    for (let k = -d; k <= d; k += 2) {
      if (--work.remaining < 0) return undefined;
      let x: number;
      if (d === 0) {
        x = 0;
      } else if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!;
      } else {
        x = v[offset + k - 1]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[aStart + x] === b[bStart + y]) {
        x++;
        y++;
        if (--work.remaining < 0) return undefined;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        trace.push(v.slice(offset - d, offset + d + 1));
        distance = d;
        break outer;
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
  }
  if (distance < 0) return undefined;

  const reverse: EditKind[] = [];
  let x = n;
  let y = m;
  for (let d = distance; d > 0; d--) {
    const prev = trace[d - 1]!;
    const k = x - y;
    const fromDown = k === -d || (k !== d && prev[k - 1 + (d - 1)]! < prev[k + 1 + (d - 1)]!);
    const prevK = fromDown ? k + 1 : k - 1;
    const prevX = prev[prevK + (d - 1)]!;
    const prevY = prevX - prevK;
    const midX = fromDown ? prevX : prevX + 1;
    const midY = fromDown ? prevY + 1 : prevY;
    while (x > midX && y > midY) { reverse.push("context"); x--; y--; }
    reverse.push(fromDown ? "added" : "removed");
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) { reverse.push("context"); x--; y--; }
  return reverse.reverse();
}

/** Longest Increasing Subsequence of unique common lines (Patience anchoring). */
function patienceAnchors(
  a: Int32Array, aStart: number, n: number,
  b: Int32Array, bStart: number, m: number,
): Array<{ a: number; b: number }> {
  const aUnique = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const id = a[aStart + i]!;
    aUnique.set(id, aUnique.has(id) ? -1 : i);
  }
  const bUnique = new Map<number, number>();
  for (let j = 0; j < m; j++) {
    const id = b[bStart + j]!;
    const seen = aUnique.get(id);
    if (seen === undefined || seen < 0) continue;
    bUnique.set(id, bUnique.has(id) ? -1 : j);
  }
  const pairs: Array<{ a: number; b: number }> = [];
  for (let i = 0; i < n; i++) {
    const id = a[aStart + i]!;
    if (aUnique.get(id) !== i) continue;
    const bj = bUnique.get(id);
    if (bj !== undefined && bj >= 0) pairs.push({ a: i, b: bj });
  }
  if (pairs.length === 0) return [];
  // O(U log U) patience LIS on pairs[idx].b
  const tails: number[] = [];
  const prev = new Int32Array(pairs.length).fill(-1);
  for (let i = 0; i < pairs.length; i++) {
    const val = pairs[i]!.b;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]!]!.b < val) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1]!;
    tails[lo] = i;
  }
  const result: Array<{ a: number; b: number }> = [];
  for (let idx = tails[tails.length - 1]!; idx >= 0; idx = prev[idx]!) {
    result.push(pairs[idx]!);
  }
  return result.reverse();
}

function hasCommonElement(a: Int32Array, aStart: number, n: number, b: Int32Array, bStart: number, m: number): boolean {
  const seen = new Set<number>();
  if (n <= m) {
    for (let i = 0; i < n; i++) seen.add(a[aStart + i]!);
    for (let j = 0; j < m; j++) if (seen.has(b[bStart + j]!)) return true;
  } else {
    for (let j = 0; j < m; j++) seen.add(b[bStart + j]!);
    for (let i = 0; i < n; i++) if (seen.has(a[aStart + i]!)) return true;
  }
  return false;
}

interface Snake { sx: number; sy: number; ex: number; ey: number }

/** Myers (1986) linear-space middle snake for large edit distances. */
function findMiddleSnake(
  a: Int32Array, aStart: number, n: number,
  b: Int32Array, bStart: number, m: number,
  work: WorkCounter,
): Snake | undefined {
  const delta = n - m;
  const odd = (delta & 1) !== 0;
  const maxD = Math.ceil((n + m) / 2);
  const offset = maxD + 1;
  const vf = new Int32Array(2 * maxD + 3);
  const vb = new Int32Array(2 * maxD + 3);

  for (let d = 0; d <= maxD; d++) {
    for (let k = -d; k <= d; k += 2) {
      if (--work.remaining < 0) return undefined;
      let x: number;
      if (d === 0) x = 0;
      else if (k === -d || (k !== d && vf[offset + k - 1]! < vf[offset + k + 1]!)) x = vf[offset + k + 1]!;
      else x = vf[offset + k - 1]! + 1;
      const sx = x;
      let y = x - k;
      const sy = y;
      while (x < n && y < m && a[aStart + x] === b[bStart + y]) {
        x++;
        y++;
        if (--work.remaining < 0) return undefined;
      }
      vf[offset + k] = x;
      const c = delta - k;
      if (odd && c >= -(d - 1) && c <= d - 1 && x + vb[offset + c]! >= n) {
        return { sx, sy, ex: x, ey: y };
      }
    }
    for (let c = -d; c <= d; c += 2) {
      if (--work.remaining < 0) return undefined;
      let rx: number;
      if (d === 0) rx = 0;
      else if (c === -d || (c !== d && vb[offset + c - 1]! < vb[offset + c + 1]!)) rx = vb[offset + c + 1]!;
      else rx = vb[offset + c - 1]! + 1;
      const startRx = rx;
      let ry = rx - c;
      const startRy = ry;
      while (rx < n && ry < m && a[aStart + n - 1 - rx] === b[bStart + m - 1 - ry]) {
        rx++;
        ry++;
        if (--work.remaining < 0) return undefined;
      }
      vb[offset + c] = rx;
      const k = delta - c;
      if (!odd && k >= -d && k <= d && vf[offset + k]! + rx >= n) {
        return { sx: n - rx, sy: m - ry, ex: n - startRx, ey: m - startRy };
      }
    }
  }
  return undefined;
}

function emitBlock(out: EditKind[], removed: number, added: number): void {
  for (let i = 0; i < removed; i++) out.push("removed");
  for (let j = 0; j < added; j++) out.push("added");
}

function diffRange(
  a: Int32Array, aStart: number, n: number,
  b: Int32Array, bStart: number, m: number,
  work: WorkCounter, out: EditKind[], allowPatience: boolean,
): void {
  let pre = 0;
  while (pre < n && pre < m && a[aStart + pre] === b[bStart + pre]) pre++;
  let suf = 0;
  while (suf < n - pre && suf < m - pre && a[aStart + n - 1 - suf] === b[bStart + m - 1 - suf]) suf++;

  for (let i = 0; i < pre; i++) out.push("context");
  const midA = aStart + pre;
  const midN = n - pre - suf;
  const midB = bStart + pre;
  const midM = m - pre - suf;

  if (midN === 0) {
    for (let j = 0; j < midM; j++) out.push("added");
  } else if (midM === 0) {
    for (let i = 0; i < midN; i++) out.push("removed");
  } else if (!hasCommonElement(a, midA, midN, b, midB, midM)) {
    emitBlock(out, midN, midM);
  } else {
    const exact = myersExact(a, midA, midN, b, midB, midM, Math.min(MYERS_EXACT_MAX_D, midN + midM), work);
    if (exact) {
      for (const kind of exact) out.push(kind);
    } else if (work.remaining <= 0) {
      emitBlock(out, midN, midM);
    } else {
      const anchors = allowPatience ? patienceAnchors(a, midA, midN, b, midB, midM) : [];
      if (anchors.length > 0) {
        let ai = 0;
        let bi = 0;
        for (const anchor of anchors) {
          diffRange(a, midA + ai, anchor.a - ai, b, midB + bi, anchor.b - bi, work, out, true);
          out.push("context");
          ai = anchor.a + 1;
          bi = anchor.b + 1;
        }
        diffRange(a, midA + ai, midN - ai, b, midB + bi, midM - bi, work, out, true);
      } else {
        const snake = findMiddleSnake(a, midA, midN, b, midB, midM, work);
        if (!snake || (snake.sx === 0 && snake.sy === 0 && snake.ex === 0 && snake.ey === 0) ||
            (snake.sx === midN && snake.sy === midM && snake.ex === midN && snake.ey === midM)) {
          emitBlock(out, midN, midM);
        } else {
          diffRange(a, midA, snake.sx, b, midB, snake.sy, work, out, false);
          for (let k = snake.sx; k < snake.ex; k++) out.push("context");
          diffRange(a, midA + snake.ex, midN - snake.ex, b, midB + snake.ey, midM - snake.ey, work, out, false);
        }
      }
    }
  }

  for (let i = 0; i < suf; i++) out.push("context");
}

/** Intern lines to Int32Array and compute an exact or lossless edit script. */
function computeEditScript(pair: TextPair, budget: Budget, limits: IterationDiffLimits): Edit[] {
  const { old, next, prefix, suffix } = pair;
  const n = old.length - prefix - suffix;
  const m = next.length - prefix - suffix;
  const kinds: EditKind[] = [];

  for (let i = 0; i < prefix; i++) kinds.push("context");
  if (n === 0) {
    for (let j = 0; j < m; j++) kinds.push("added");
  } else if (m === 0) {
    for (let i = 0; i < n; i++) kinds.push("removed");
  } else {
    const intern = new Map<string, number>();
    let nextId = 0;
    const a = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const token = old[prefix + i]!;
      let id = intern.get(token);
      if (id === undefined) { id = nextId++; intern.set(token, id); }
      a[i] = id;
    }
    const aUniqueCount = nextId;
    const b = new Int32Array(m);
    let hasCommon = false;
    for (let j = 0; j < m; j++) {
      const token = next[prefix + j]!;
      let id = intern.get(token);
      if (id === undefined) { id = nextId++; intern.set(token, id); }
      else if (id < aUniqueCount) hasCommon = true;
      b[j] = id;
    }
    if (!hasCommon) {
      emitBlock(kinds, n, m);
    } else {
      const startBudget = Math.min(limits.fileWork, budget.work);
      const work: WorkCounter = { remaining: startBudget };
      diffRange(a, 0, n, b, 0, m, work, kinds, true);
      budget.work = Math.max(0, budget.work - (startBudget - Math.max(0, work.remaining)));
    }
  }
  for (let i = 0; i < suffix; i++) kinds.push("context");

  const script: Edit[] = [];
  let i = 0;
  let j = 0;
  for (const kind of kinds) {
    script.push({ kind, token: kind === "added" ? next[j]! : old[i]!, oldLine: i + 1, newLine: j + 1 });
    if (kind !== "added") i++;
    if (kind !== "removed") j++;
  }
  return script;
}

function unifiedRows(script: readonly Edit[], context: number): readonly DiffRow[] {
  const ranges: { start: number; end: number }[] = [];
  for (let index = 0; index < script.length; index++) {
    if (script[index]!.kind === "context") continue;
    const start = Math.max(0, index - context);
    const end = Math.min(script.length, index + context + 1);
    const previous = ranges.at(-1);
    if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
    else ranges.push({ start, end });
  }
  const result: DiffRow[] = [];
  for (const { start, end } of ranges) {
    let oldCount = 0;
    let newCount = 0;
    for (let index = start; index < end; index++) {
      if (script[index]!.kind !== "added") oldCount++;
      if (script[index]!.kind !== "removed") newCount++;
    }
    const first = script[start]!;
    const oldStart = first.oldLine - (oldCount === 0 ? 1 : 0);
    const newStart = first.newLine - (newCount === 0 ? 1 : 0);
    result.push({ kind: "hunk", text: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@` });
    for (let index = start; index < end; index++) {
      const edit = script[index]!;
      const terminated = edit.token.endsWith("\n");
      result.push({
        kind: edit.kind,
        text: terminated ? edit.token.slice(0, -1) : edit.token,
        ...(edit.kind !== "added" ? { oldLine: edit.oldLine } : {}),
        ...(edit.kind !== "removed" ? { newLine: edit.newLine } : {}),
      });
      if (!terminated) result.push({ kind: "notice", text: "\\ Sin salto de línea al final del archivo" });
    }
  }
  return result;
}

function binaryFromBuffer(buf: Buffer): BinaryEntry {
  return {
    size: buf.length,
    sha256: createHash("sha256").update(buf).digest("hex"),
    format: detectBinaryFormat(buf) ?? "binary",
  };
}

function isBinaryBuffer(buf: Buffer): boolean {
  if (buf.includes(0)) return true;
  try { decoder.decode(buf); return false; } catch { return true; }
}

function createBinaryFile(
  file: FileDelta,
  beforeBin: BinaryEntry | undefined,
  afterBin: BinaryEntry | undefined,
  textSide: { side: "before" | "after"; buf: Buffer } | undefined,
  budget: Budget,
  limits: IterationDiffLimits,
): DiffFile {
  const renamed = file.kind === "renamed" && file.previousPath;
  let binarySummary: string;
  const metaRows: DiffRow[] = [];

  if (textSide) {
    const bin = beforeBin ?? afterBin!;
    const textBytes = formatBytes(textSide.buf.length);
    if (textSide.side === "after") {
      binarySummary = `${bin.format} (${formatBytes(bin.size)}) → Text (${textBytes})`;
      metaRows.push({ kind: "notice", text: `Binary file (${bin.format}, ${formatBytes(bin.size)}, SHA-256 ${shortHash(bin.sha256)}) replaced with text (${textBytes}).` });
    } else {
      binarySummary = `Text (${textBytes}) → ${bin.format} (${formatBytes(bin.size)})`;
      metaRows.push({ kind: "notice", text: `Text file (${textBytes}) replaced with binary (${bin.format}, ${formatBytes(bin.size)}, SHA-256 ${shortHash(bin.sha256)}).` });
    }
    let textLines: string[] | undefined;
    if (textSide.buf.length <= limits.fileBytes && textSide.buf.length <= budget.bytes) {
      try {
        textLines = lines(decoder.decode(textSide.buf), Math.min(limits.fileLines, budget.lines));
      } catch { textLines = undefined; }
    }
    if (textLines) {
      budget.bytes -= textSide.buf.length;
      budget.lines -= textLines.length;
      const added = textSide.side === "after" ? textLines.length : 0;
      const removed = textSide.side === "before" ? textLines.length : 0;
      let rows: readonly DiffRow[] | undefined;
      return {
        path: file.path,
        ...(file.previousPath ? { previousPath: file.previousPath } : {}),
        ...(file.similarity !== undefined ? { similarity: file.similarity } : {}),
        kind: file.kind,
        isBinary: true,
        binarySummary,
        added,
        removed,
        getRows: () => rows ??= [
          ...metaRows,
          ...unifiedRows(
            textLines.map((token, idx) => ({
              kind: textSide.side === "after" ? "added" as const : "removed" as const,
              token,
              oldLine: idx + 1,
              newLine: idx + 1,
            })),
            limits.context,
          ),
        ],
      };
    }
  } else if (beforeBin && afterBin) {
    const fmt = beforeBin.format === afterBin.format ? beforeBin.format : `${beforeBin.format} → ${afterBin.format}`;
    if (renamed && file.similarity === 100) {
      binarySummary = `${fmt} · ${formatBytes(afterBin.size)}`;
      metaRows.push({ kind: "notice", text: `Renamed binary file (100%): ${file.previousPath} → ${file.path}` });
      metaRows.push({ kind: "notice", text: `Format: ${fmt} · Size: ${formatBytes(afterBin.size)} · SHA-256: ${shortHash(afterBin.sha256)}` });
    } else {
      binarySummary = `${fmt} · ${formatBytes(beforeBin.size)} → ${formatBytes(afterBin.size)}`;
      metaRows.push({ kind: "notice", text: `Binary file modified (${fmt})` });
      metaRows.push({ kind: "notice", text: `Size: ${formatBytes(beforeBin.size)} → ${formatBytes(afterBin.size)} (${formatSignedBytes(afterBin.size - beforeBin.size)})` });
      metaRows.push({ kind: "notice", text: `SHA-256: ${shortHash(beforeBin.sha256)} → ${shortHash(afterBin.sha256)}` });
    }
  } else {
    const bin = (beforeBin ?? afterBin)!;
    const verb = beforeBin ? "deleted" : "created";
    binarySummary = `${bin.format} · ${formatBytes(bin.size)}`;
    metaRows.push({ kind: "notice", text: `Binary file ${verb} (${bin.format})` });
    metaRows.push({ kind: "notice", text: `Size: ${formatBytes(bin.size)} · SHA-256: ${shortHash(bin.sha256)}` });
  }

  return {
    path: file.path,
    ...(file.previousPath ? { previousPath: file.previousPath } : {}),
    ...(file.similarity !== undefined ? { similarity: file.similarity } : {}),
    kind: file.kind,
    isBinary: true,
    binarySummary,
    getRows: () => metaRows,
  };
}

function createSymlinkFile(file: FileDelta, limits: IterationDiffLimits): DiffFile {
  const beforeSym = file.symlink?.before;
  const afterSym = file.symlink?.after;
  const extra: DiffRow[] = [];

  if (file.kind === "renamed" && file.similarity === 100 && beforeSym !== undefined && beforeSym === afterSym) {
    const rows: readonly DiffRow[] = [
      { kind: "notice", text: `Symlink renamed without target change (100%): ${file.previousPath} → ${file.path} (target: ${afterSym})` },
    ];
    return {
      path: file.path,
      ...(file.previousPath ? { previousPath: file.previousPath } : {}),
      similarity: file.similarity,
      kind: file.kind,
      added: 0,
      removed: 0,
      getRows: () => rows,
    };
  }

  const oldLines: string[] = [];
  const nextLines: string[] = [];
  if (beforeSym !== undefined) oldLines.push(`symlink -> ${beforeSym}\n`);
  else if (file.before) {
    extra.push({ kind: "notice", text: "Regular file replaced with symlink." });
    if (!isBinaryBuffer(file.before)) {
      const decoded = lines(decoder.decode(file.before), limits.fileLines);
      if (decoded) oldLines.push(...decoded);
    }
  } else if (file.binary?.before) {
    extra.push({ kind: "notice", text: `Binary file (${file.binary.before.format}, ${formatBytes(file.binary.before.size)}) replaced with symlink.` });
  }

  if (afterSym !== undefined) nextLines.push(`symlink -> ${afterSym}\n`);
  else if (file.after) {
    extra.push({ kind: "notice", text: "Symlink replaced with regular file." });
    if (!isBinaryBuffer(file.after)) {
      const decoded = lines(decoder.decode(file.after), limits.fileLines);
      if (decoded) nextLines.push(...decoded);
    }
  } else if (file.binary?.after) {
    extra.push({ kind: "notice", text: `Symlink replaced with binary file (${file.binary.after.format}, ${formatBytes(file.binary.after.size)}).` });
  }

  const script: Edit[] = [
    ...oldLines.map((token, i) => ({ kind: "removed" as const, token, oldLine: i + 1, newLine: 1 })),
    ...nextLines.map((token, j) => ({ kind: "added" as const, token, oldLine: 1, newLine: j + 1 })),
  ];
  let rows: readonly DiffRow[] | undefined;
  return {
    path: file.path,
    ...(file.previousPath ? { previousPath: file.previousPath } : {}),
    ...(file.similarity !== undefined ? { similarity: file.similarity } : {}),
    kind: file.kind,
    added: nextLines.length,
    removed: oldLines.length,
    getRows: () => rows ??= [...extra, ...unifiedRows(script, limits.context)],
  };
}

function createFile(file: FileDelta, budget: Budget, limits: IterationDiffLimits): DiffFile {
  if (file.symlink) return createSymlinkFile(file, limits);
  if (file.binary) {
    const textSide = file.before ? { side: "before" as const, buf: file.before }
      : file.after ? { side: "after" as const, buf: file.after } : undefined;
    return createBinaryFile(file, file.binary.before, file.binary.after, textSide, budget, limits);
  }
  const needsBefore = file.kind !== "created";
  const needsAfter = file.kind !== "deleted";
  if ((needsBefore && !file.before) || (needsAfter && !file.after)) {
    return unavailable(file, "Diff no disponible: falta contenido de un extremo de la captura.");
  }

  // Raw binary Buffer fallback (e.g. direct FileDelta without precomputed binary metadata).
  const beforeIsBin = file.before ? isBinaryBuffer(file.before) : false;
  const afterIsBin = file.after ? isBinaryBuffer(file.after) : false;
  if (beforeIsBin || afterIsBin) {
    const beforeBin = beforeIsBin && file.before ? binaryFromBuffer(file.before) : undefined;
    const afterBin = afterIsBin && file.after ? binaryFromBuffer(file.after) : undefined;
    const textSide = !beforeIsBin && file.before ? { side: "before" as const, buf: file.before }
      : !afterIsBin && file.after ? { side: "after" as const, buf: file.after } : undefined;
    return createBinaryFile(file, beforeBin, afterBin, textSide, budget, limits);
  }

  // Exact text rename (100% identical bytes): zero diff work needed!
  if (file.kind === "renamed" && file.before && file.after && file.before.equals(file.after)) {
    const rows: readonly DiffRow[] = [
      { kind: "notice", text: `File renamed without content changes (100%): ${file.previousPath} → ${file.path}` },
    ];
    return {
      path: file.path,
      ...(file.previousPath ? { previousPath: file.previousPath } : {}),
      similarity: file.similarity ?? 100,
      kind: file.kind,
      added: 0,
      removed: 0,
      getRows: () => rows,
    };
  }

  const size = (file.before?.length ?? 0) + (file.after?.length ?? 0);
  if (size > limits.fileBytes) {
    return unavailable(file, `Diff no disponible: límite de ${Math.round(limits.fileBytes / (1024 * 1024))} MiB para ambos extremos del archivo.`);
  }
  if (size > budget.bytes) {
    return unavailable(file, `Diff no disponible: límite total de ${Math.round(limits.bytes / (1024 * 1024))} MiB del visor.`);
  }
  budget.bytes -= size;

  const lineLimit = Math.min(limits.fileLines, budget.lines);
  const old = file.before ? lines(decoder.decode(file.before), lineLimit) : [];
  const next = old ? (file.after ? lines(decoder.decode(file.after), lineLimit - old.length) : []) : undefined;
  if (!old || !next) {
    return unavailable(file, budget.lines < limits.fileLines
      ? `Diff no disponible: límite total de ${limits.lines} líneas del visor.`
      : `Diff no disponible: límite de ${limits.fileLines} líneas por archivo.`);
  }
  budget.lines -= old.length + next.length;

  const pair = matchingEdges(old, next);
  const script = computeEditScript(pair, budget, limits);
  let added = 0;
  let removed = 0;
  for (const edit of script) {
    if (edit.kind === "added") added++;
    else if (edit.kind === "removed") removed++;
  }
  let rows: readonly DiffRow[] | undefined;
  return {
    path: file.path,
    ...(file.previousPath ? { previousPath: file.previousPath } : {}),
    ...(file.similarity !== undefined ? { similarity: file.similarity } : {}),
    kind: file.kind,
    added,
    removed,
    getRows: () => rows ??= unifiedRows(script, limits.context),
  };
}

const reasonText: Readonly<Record<string, string>> = {
  "no-capture": "No hay una captura de iteración disponible.",
  "scope-invalidated": "Captura invalidada por cambio de sesión o raíz.",
  "input-not-confirmed": "La entrada todavía no tiene una ejecución confirmada.",
  "grouped-window": "Ventana agrupada: no se puede aislar una iteración individual.",
  unverified: "No se pudo verificar la atribución a una entrada individual.",
  partial: "La captura es parcial; no representa un resultado completo.",
  cancelled: "Ejecución cancelada: solo se muestran cambios netos observados.",
  failed: "La ejecución falló: solo se muestran cambios netos observados.",
};

function windowNotices(window: CapturedWindow): string[] {
  const notices = ["Diff neto entre snapshots de la ventana; no demuestra autoría ni conserva escrituras intermedias."];
  if (window.attribution === "grouped") notices.push(`Ventana agrupada (${window.inputCount} entradas observadas): no es la última iteración individual.`);
  if (window.attribution === "unverified") notices.push(reasonText.unverified);
  if (window.status !== "complete") notices.push(reasonText[window.status]);
  if (windowCaptureIncomplete(window)) {
    notices.push("Captura incompleta: pueden faltar archivos o cambios; la ausencia de cambios no demuestra un resultado vacío.");
  }
  if (window.before.omitted.size || window.after.omitted.size) {
    notices.push(`Rutas omitidas en los snapshots: ${window.before.omitted.size} antes; ${window.after.omitted.size} después.`);
  }
  // Capture issue codes are retained, but diagnostics cannot make the panel unbounded.
  const issues: string[] = [];
  let extra = false;
  for (const source of [window.delta.issues, window.before.issues, window.after.issues]) {
    for (const issue of source.slice(0, 9)) {
      const bounded = issue.length > 256 ? `${issue.slice(0, 256)}…` : issue;
      if (issues.includes(bounded)) continue;
      if (issues.length === 8) { extra = true; break; }
      issues.push(bounded);
    }
    if (source.length > 9) extra = true;
  }
  if (issues.length) notices.push(`Avisos de captura: ${issues.join(", ")}${extra ? "; más avisos omitidos por límite" : ""}.`);
  return notices;
}

function windowCaptureIncomplete(window: CapturedWindow): boolean {
  return window.delta.status === "partial" || !window.before.enumerationComplete || !window.after.enumerationComplete;
}

export function createIterationView(state: CaptureState, customLimits?: Partial<IterationDiffLimits>): IterationView {
  const limits: IterationDiffLimits = customLimits ? { ...iterationDiffLimits, ...customLimits } : iterationDiffLimits;
  if (state.state === "capturing") return { key: JSON.stringify([state.state, state.id.sessionId, state.id.root, state.id.runtimeEpoch, state.id.sequence]),
    title: "Capturando iteración", notices: ["Captura en curso; todavía no hay un diff final disponible."], files: [] };
  if (state.state === "unavailable" && !state.window) return { key: JSON.stringify([state.state, state.reason]),
    title: "Diff no disponible", notices: [reasonText[state.reason] ?? `Captura no disponible: ${state.reason.slice(0, 256)}.`], files: [] };
  const window = state.window!;
  const notices = windowNotices(window);
  if (state.state === "unavailable") {
    const reason = reasonText[state.reason] ?? `Captura no disponible: ${state.reason.slice(0, 256)}.`;
    if (!notices.includes(reason)) notices.push(reason);
  }
  const budget: Budget = { bytes: limits.bytes, lines: limits.lines, work: limits.work };
  const files = window.delta.changes.slice(0, limits.files).map(file => createFile(file, budget, limits));
  if (window.delta.changes.length > files.length) notices.push(`Límite de archivos: se muestran ${files.length} de ${window.delta.changes.length} cambios; el resto no se construye.`);
  if (!files.length) notices.push(window.status === "complete" && window.delta.status === "complete" &&
    window.before.enumerationComplete && window.after.enumerationComplete ? "Sin cambios netos observados en esta ventana." :
    "Sin cambios verificables en la captura disponible; no implica que la ventana esté vacía.");
  notices.push(formatLimitsNotice(limits));
  const title = window.attribution === "grouped" ? "Ventana agrupada · diff neto" :
    window.attribution === "unverified" ? "Ventana sin atribución individual verificada" :
    window.status === "complete" ? "Última iteración" : "Iteración · resultado no completo";
  return { key: JSON.stringify([state.state, window.id.sessionId, window.id.root, window.id.runtimeEpoch, window.id.sequence, window.attribution, window.status]),
    title, notices, files, captureIncomplete: windowCaptureIncomplete(window),
    omittedFilePaths: window.delta.changes.slice(limits.files).map(file => file.path) };
}

/** Build an IterationView from a read-only Current (working tree vs HEAD) Git diff. */
export function createCurrentGitView(
  root: string,
  result: CurrentGitDiffResult | undefined,
  customLimits?: Partial<IterationDiffLimits>,
): IterationView {
  const limits: IterationDiffLimits = customLimits ? { ...iterationDiffLimits, ...customLimits } : iterationDiffLimits;
  if (!result) {
    return {
      key: JSON.stringify(["current-git", root, "not-git"]),
      title: "DIFF · Current (Not Git)",
      notices: ["Current Git diff requires a Git repository."],
      files: [],
    };
  }
  const notices: string[] = [
    result.hasHead
      ? "Net diff between HEAD and working tree (read-only); includes staged, unstaged, and untracked files."
      : "Net diff against unborn HEAD (no commits yet); includes all tracked and untracked files.",
  ];
  const captureIncomplete = result.delta.status === "partial" || !result.before.enumerationComplete || !result.after.enumerationComplete;
  if (captureIncomplete) {
    notices.push("Captura incompleta: pueden faltar archivos o cambios; la ausencia de cambios no demuestra un resultado vacío.");
  }
  const budget: Budget = { bytes: limits.bytes, lines: limits.lines, work: limits.work };
  const files = result.delta.changes.slice(0, limits.files).map(file => createFile(file, budget, limits));
  if (result.delta.changes.length > files.length) {
    notices.push(`Límite de archivos: se muestran ${files.length} de ${result.delta.changes.length} cambios; el resto no se construye.`);
  }
  if (!files.length) notices.push("No uncommitted changes against HEAD.");
  notices.push(formatLimitsNotice(limits));
  return {
    key: JSON.stringify(["current-git", root, result.after.finishedAt, result.delta.changes.length]),
    title: result.hasHead ? "DIFF · Current (HEAD)" : "DIFF · Current (No commits)",
    notices,
    files,
    captureIncomplete,
    omittedFilePaths: result.delta.changes.slice(limits.files).map(file => file.path),
  };
}

/** Build an IterationView for a specific window from in-memory iteration history. */
export function createHistoryWindowView(
  window: CapturedWindow,
  index: number,
  total: number,
  customLimits?: Partial<IterationDiffLimits>,
): IterationView {
  const base = createIterationView(
    window.attribution === "individual" && window.status === "complete"
      ? { state: "individual", window }
      : { state: "unavailable", reason: window.attribution === "grouped" ? "grouped-window" : window.status, window },
    customLimits,
  );
  return {
    ...base,
    key: JSON.stringify(["history", base.key, index, total]),
    title: `DIFF · History #${window.id.sequence} (${index + 1}/${total})`,
  };
}
