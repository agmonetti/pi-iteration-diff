import {
  decodeKittyPrintable, getKeybindings, matchesKey, ScrollView, sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth, VStack,
  type Component, type Focusable, type TuiMouseEvent, type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { diffSectionTitle, type DiffFile, type DiffRow, type IterationView } from "../diffs/iteration-diff.js";
import { ReviewQueue, type FeedbackIntent } from "../review/feedback.js";
import type { GitFileStatus } from "../snapshots/git-ops.js";
import { DEFAULT_KEYMAP, formatKey, keyLabel, resolveAction, type ActionId, type Keymap } from "./keymap.js";

const MAX_FILES = 2_000;
const MAX_FILE_ROWS = 25_000;
const MAX_CONTENT_ROWS = 100_000;
const MAX_NOTICES = 32;
const MAX_TEXT_LENGTH = 16_384;
/** Bound for whole-diff clipboard export; real iterations cap well below this. */
const MAX_COPY_ROWS = 100_000;

const HELP: readonly (string | readonly [string, ...ActionId[]])[] = [
  "DIFF SHORTCUTS", "", "Navigation",
  ["Move cursor & scroll", "nav.up", "nav.down", "nav.pageUp", "nav.pageDown", "nav.home", "nav.end"],
  ["Previous/next file · hunk", "nav.prevFile", "nav.nextFile", "nav.prevHunk", "nav.nextHunk"],
  ["Expand file · select hunk", "nav.activate"], ["Horizontal pan", "nav.left", "nav.right"],
  ["Search · next/prev · clear", "panel.search", "search.next", "search.prev", "search.cancel"],
  ["Search input: confirm / erase", "search.confirm", "search.backspace"],
  "", "Views & Tools",
  ["Side-by-side / unified", "panel.sideBySide"], ["Fold hunk / all hunks", "panel.foldHunk", "panel.foldAll"],
  ["Toggle Git status badges", "panel.gitStatus"], ["Cycle source", "panel.cycleSource"],
  ["Open file:line in $EDITOR", "panel.openEditor"], ["Toggle details / inspect line", "panel.toggleDetails", "panel.inspect"],
  "", "Review & Export",
  ["Select line range (or drag)", "nav.selectUp", "nav.selectDown"],
  ["Stage FIX · DISCUSS · note · clear", "panel.fix", "panel.discuss", "panel.comment", "panel.clearStaged"],
  ["Append staged/selection to prompt", "panel.append"], ["Copy selection / whole diff", "panel.copySelection", "panel.copyAll"],
  "", "Window",
  ["Resize dock", "nav.resizeLeft", "nav.resizeRight"], ["Editor / close dock", "panel.editor", "panel.close"],
  ["Open or focus / toggle diff", "global.open", "global.toggle"], ["Toggle this shortcuts help", "panel.help"],
];

/** Column range of one wrapped segment within a row's original text. */
interface WrapSegment {
  start: number;
  width: number;
}

/**
 * Greedy word-aware wrap measured in terminal columns: chunks end after
 * whitespace, so breaks fall between words instead of mid-word. A single
 * chunk wider than the whole line (a long URL or identifier) hard-splits
 * by columns as a fallback so no content is lost.
 */
function wrapByColumns(text: string, width: number): WrapSegment[] {
  if (width <= 0 || text.length === 0) return [{ start: 0, width: 0 }];
  const segments: WrapSegment[] = [];
  let segStart = 0;
  let segWidth = 0;
  let column = 0;
  for (const chunk of text.split(/(?<=\s)/)) {
    if (chunk === "") continue;
    const chunkWidth = visibleWidth(chunk);
    if (chunkWidth > width) {
      // Oversized chunk: flush the pending segment, then hard-split by columns.
      if (segWidth > 0) {
        segments.push({ start: segStart, width: segWidth });
        segWidth = 0;
      }
      let taken = 0;
      while (taken < chunkWidth) {
        const part = sliceByColumn(chunk, taken, width, true);
        const partWidth = visibleWidth(part);
        if (partWidth <= 0) break;
        segments.push({ start: column + taken, width: partWidth });
        taken += partWidth;
      }
      segStart = column + taken;
    } else {
      if (segWidth > 0 && segWidth + chunkWidth > width) {
        segments.push({ start: segStart, width: segWidth });
        segWidth = 0;
      }
      if (segWidth === 0) segStart = column;
      segWidth += chunkWidth;
    }
    column += chunkWidth;
  }
  if (segWidth > 0) segments.push({ start: segStart, width: segWidth });
  return segments.length > 0 ? segments : [{ start: 0, width: 0 }];
}

export type Role =
  | "accent"
  | "muted"
  | "added"
  | "removed"
  | "dim"
  | "border"
  | "text"
  | "bold"
  | "warning"
  | "selected"
  | "selectedBg";

export type DiffFilePathMode = "Smart" | "Full" | "Filename";

export interface DiffPanelPreferences {
  lineNumbers: boolean;
  filePaths: DiffFilePathMode;
  collapseFiles: boolean;
  maximized: boolean;
  wrapLines: boolean;
  sideBySide: boolean;
  collapseHunks: boolean;
}

export const DEFAULT_DIFF_PREFERENCES: Readonly<DiffPanelPreferences> = {
  lineNumbers: true,
  filePaths: "Smart",
  collapseFiles: true,
  maximized: false,
  wrapLines: false,
  sideBySide: false,
  collapseHunks: false,
};

export type Actions = {
  render(): void;
  editor(): void;
  close(): void;
  style(role: Role, text: string): string;
  resize?(deltaCols: number): void;
  setDockWidth?(cols: number): void;
  resizeEnd?(): void;
  appendContext?(snippet: string): void;
  /** Copy plain text to the system clipboard; true means delivery was verified. */
  copyText?(text: string): boolean | string | void | Promise<boolean | string | void>;
  notify?(message: string, type: "info" | "warning"): void;
  /** Cycle diff source (Last iteration -> Current Git -> History). */
  cycleSource?(): void;
  /** Inspect read-only Git status for the files in the active view. */
  loadGitStatus?(paths: readonly string[]): ReadonlyMap<string, GitFileStatus> | Promise<ReadonlyMap<string, GitFileStatus>>;
  /** Optional comment input for staged FIX / DISCUSS feedback. */
  promptComment?(intent: FeedbackIntent): Promise<string | undefined>;
  /** Open the file under cursor in $VISUAL / $EDITOR at the exact 1-based line. */
  openInEditor?(filePath: string, line?: number): boolean | string | Promise<boolean | string>;
};

export type Entry =
  | { kind: "section"; text: string }
  | { kind: "file_header"; file: DiffFile }
  | { kind: "file_path"; file: DiffFile }
  | { kind: "hunk"; file: DiffFile; row: DiffRow; hunkIndex: number }
  | { kind: "row"; file: DiffFile; row: DiffRow; hunkIndex: number; rowIndex: number }
  | { kind: "sbs_row"; file: DiffFile; left?: DiffRow; right?: DiffRow; hunkIndex: number; rowIndex: number }
  | { kind: "notice"; text: string; file?: DiffFile };

// Pi exposes this shape through VStack, not through the package entry exports.
interface PanelMouseDispatch extends TuiMouseEventResult {
  handled: true;
  target: { component: Component; originX: number; originY: number; width: number; height: number };
}

export function localizeNotice(text: string, keys: Keymap = DEFAULT_KEYMAP): string {
  if (text.startsWith("Diff neto entre snapshots") || text.startsWith("Net diff between")) {
    return "Net diff between window snapshots; does not prove authorship or retain intermediate writes.";
  }
  if (text.startsWith("Ventana agrupada") || text.startsWith("Grouped window")) {
    return text.replace("Ventana agrupada", "Grouped window").replace("entradas observadas", "inputs observed").replace("no es la última iteración individual.", "not the last individual iteration.");
  }
  if (text.startsWith("No se pudo verificar la atribución") || text.startsWith("Could not verify attribution")) {
    return "Could not verify attribution to an individual input.";
  }
  if (text.startsWith("La captura es parcial") || text.startsWith("Capture is partial")) {
    return "Capture is partial; does not represent a complete result.";
  }
  if (text.startsWith("Ejecución cancelada") || text.startsWith("Run cancelled")) {
    return "Run cancelled: only observed net changes are shown.";
  }
  if (text.startsWith("La ejecución falló") || text.startsWith("Run failed")) {
    return "Run failed: only observed net changes are shown.";
  }
  if (text.startsWith("Captura incompleta") || text.startsWith("Incomplete capture")) {
    return "Incomplete capture: files or changes may be missing; lack of changes does not prove an empty result.";
  }
  if (text.startsWith("Rutas omitidas en los snapshots") || text.startsWith("Omitted paths")) {
    return text.replace("Rutas omitidas en los snapshots:", "Omitted paths in snapshots:").replace("antes;", "before;").replace("después.", "after.");
  }
  if (text.startsWith("Avisos de captura") || text.startsWith("Capture notices")) {
    return text.replace("Avisos de captura:", "Capture notices:");
  }
  if (text.startsWith("Límites del visor") || text.startsWith("Viewer limits")) {
    return text
      .replace("Límites del visor:", "Viewer limits:")
      .replace("archivos;", "files;")
      .replace("líneas por archivo (ambos extremos);", "lines per file (both snapshots combined);")
      .replace("líneas en total;", "lines total;")
      .replace("salida máxima de", "max output of")
      .replace("filas;", "rows;")
      .replace("contexto de", "context of")
      .replace("líneas.", "lines.")
      .replace(/\by\b/g, "and");
  }
  if (text.startsWith("Límite de archivos:") || text.startsWith("File limit:")) {
    return text.replace("Límite de archivos: se muestran", "File limit: showing")
      .replace("de", "of")
      .replace("cambios; el resto no se construye.", "changes; remainder not built.");
  }
  if (text.startsWith("Contenido no válido como UTF-8") || text.startsWith("Invalid UTF-8")) {
    return "Invalid UTF-8 content: textual diff unavailable.";
  }
  const totalLinesMatch = text.match(/^Diff no disponible: límite total de (\d+) líneas/);
  if (totalLinesMatch) return `Diff unavailable: ${Number(totalLinesMatch[1]).toLocaleString("en-US")} total lines viewer limit.`;
  const fileLinesMatch = text.match(/^Diff no disponible: límite de (\d+) líneas por archivo/);
  if (fileLinesMatch) return `Diff unavailable: ${Number(fileLinesMatch[1]).toLocaleString("en-US")} lines per file limit (both snapshots combined).`;
  const fileBytesMatch = text.match(/^Diff no disponible: límite de (\d+) MiB para ambos extremos/);
  if (fileBytesMatch) return `Diff unavailable: ${fileBytesMatch[1]} MiB per file limit (both snapshots combined).`;
  const totalBytesMatch = text.match(/^Diff no disponible: límite total de (\d+) MiB/);
  if (totalBytesMatch) return `Diff unavailable: ${totalBytesMatch[1]} MiB total viewer limit.`;
  if (text.startsWith("No se observaron cambios") || text.startsWith("Sin cambios netos") || text.startsWith("No net changes")) {
    return "No net changes observed in this iteration.";
  }
  if (text.startsWith("Sin cambios verificables") || text.startsWith("No verifiable changes")) {
    return "No verifiable changes in available capture; does not imply the window is empty.";
  }
  if (text.startsWith("Diff no disponible: archivo binario.") || text.startsWith("Diff unavailable")) {
    return "Diff unavailable: binary file.";
  }
  if (text.startsWith("Captura no disponible:") || text.startsWith("Capture unavailable:")) {
    return text.replace("Captura no disponible:", "Capture unavailable:");
  }
  if (text.startsWith("No hay una captura de iteración disponible.")) {
    const cycle = keys["panel.cycleSource"][0];
    return `No iteration capture available yet.${cycle ? ` Press ${formatKey(cycle)} for Current (HEAD).` : ""}`;
  }
  if (text.startsWith("Captura invalidada por cambio de sesión o raíz.")) {
    return "Capture invalidated by session or root change.";
  }
  if (text.startsWith("La entrada todavía no tiene una ejecución confirmada.")) {
    return "Input does not yet have a confirmed run.";
  }
  if (text.startsWith("Captura en curso; todavía no hay un diff final disponible.")) {
    return "Capture in progress; no final diff available yet.";
  }
  if (text.startsWith("Avisos adicionales omitidos por límite de vista.")) {
    return "Additional notices omitted due to view limit.";
  }
  return text;
}

/** All workspace strings are untrusted terminal data, never ANSI markup. */
function safeText(text: string): string {
  const bounded = text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH)}… [text truncated]` : text;
  const cleaned = stripTerminalSequences(bounded).replaceAll("\t", "    ");
  let out = "";
  for (const ch of cleaned) {
    const cp = ch.codePointAt(0) ?? 0;
    const isUnsafe = cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) ||
      (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069);
    if (!isUnsafe) out += ch;
  }
  return out;
}

/** Smart middle truncation for file paths preserving filename and extension, respecting visible columns. */
export function truncatePath(path: string, maxLength: number): string {
  if (visibleWidth(path) <= maxLength) return path;
  if (maxLength <= 5) return sliceByColumn(path, Math.max(0, visibleWidth(path) - maxLength), visibleWidth(path));
  const parts = path.split("/");
  if (parts.length <= 1) {
    const extIdx = path.lastIndexOf(".");
    const ext = extIdx > 0 ? path.slice(extIdx) : "";
    const name = extIdx > 0 ? path.slice(0, extIdx) : path;
    const avail = maxLength - 1 - visibleWidth(ext);
    if (avail > 2) return `${truncateToWidth(name, avail, "")}…${ext}`;
    return `…${sliceByColumn(path, Math.max(0, visibleWidth(path) - (maxLength - 1)), visibleWidth(path))}`;
  }
  const filename = parts[parts.length - 1]!;
  const firstDir = parts[0]!;
  const target = `${firstDir}/…/${filename}`;
  if (visibleWidth(target) <= maxLength) {
    let current = target;
    for (let i = 1; i < parts.length - 1; i++) {
      const candidate = `${parts.slice(0, i + 1).join("/")}/…/${filename}`;
      if (visibleWidth(candidate) <= maxLength) current = candidate;
      else break;
    }
    return current;
  }
  if (maxLength >= visibleWidth(filename) + 2) {
    return `…/${filename}`;
  }
  const availName = maxLength - 1;
  return `…${sliceByColumn(filename, Math.max(0, visibleWidth(filename) - availName), visibleWidth(filename))}`;
}

/** Virtualized scroll rendering lines on demand. */
class VirtualDiffScroll extends ScrollView {
  private lines: string[] = [];
  private width = 1;
  constructor(private readonly count: () => number, private readonly line: (index: number, width: number) => string,
    private readonly onWidth: (width: number) => void) {
    let owner: VirtualDiffScroll;
    const content: Component = {
      invalidate() {},
      render(width) { return owner.prepare(width); },
    };
    super(content, { follow: "none", overscroll: "contain", scrollbar: "hidden" });
    owner = this;
  }
  private prepare(width: number): string[] {
    this.width = width;
    this.onWidth(width);
    this.lines = new Array<string>(this.count());
    return this.lines;
  }
  override invalidate(): void {
    this.lines = [];
  }
  override updateLayout(contentHeight: number, viewportHeight: number, requestRender: () => void): void {
    super.updateLayout(contentHeight, viewportHeight, requestRender);
    const end = Math.min(this.lines.length, this.scrollTop + this.viewportHeight);
    for (let row = this.scrollTop; row < end; row++) this.lines[row] = this.line(row, this.width);
  }
  visible(width: number): string[] {
    const height = this.viewportHeight || 22;
    return Array.from({ length: Math.min(height, Math.max(0, this.count() - this.scrollTop)) },
      (_, offset) => this.line(this.scrollTop + offset, width));
  }
}

/** Definitive interactive DiffPanel with two-line file headers, unified diff, selection and context transfer. */
export class DiffPanel extends VStack implements Component, Focusable {
  private view: IterationView = { key: "", title: "DIFF", notices: [], files: [] };
  private readonly expanded = new Set<string>();
  private readonly toggledHunks = new Set<string>();
  private readonly hunkRowCounts = new Map<string, number>();
  private diffEntries: Entry[] = [];
  private cursor = 0;
  private hasFocus = false;
  private readonly body: VirtualDiffScroll;
  private pressed = false;
  private readonly offsets = new Map<string, number>();
  private readonly codeWidths = new Map<string, number>();
  private readonly numberWidths = new Map<string, number>();
  private viewportWidth = 0;
  // Wrapped-row accounting: logical entries expand into one or more display rows.
  // displayRows[i] counts the rows of entry i; rowStart[i] is the first display row
  // of entry i (rowStart has one extra sentinel slot). Identity when wrap is off.
  private displayRows: number[] = [];
  private rowStart: number[] = [];
  private displayTotal = 0;
  private layoutWidth = -1;
  /** Word-wrap segments per code row (key: `${path}\0${rowIndex}`), recomputed by relayout(). */
  private wrappedSegments = new Map<string, WrapSegment[]>();
  private inspecting = false;
  private showDetails = false;
  private showHelp = false;
  private searchMode = false;
  private searchQuery = "";
  private searchMatches: number[] = [];
  private searchMatchIndex = -1;
  private showGitStatus = false;
  private gitStatuses: ReadonlyMap<string, GitFileStatus> = new Map();
  private gitStatusGeneration = 0;
  private readonly reviewQueue = new ReviewQueue();
  private preferences: DiffPanelPreferences;

  // Selection state
  private selectionAnchor: number | null = null;
  private selectionFocus: number | null = null;
  private isDraggingSelection = false;
  private resizingSeparator = false;

  constructor(private readonly actions: Actions, preferences?: Partial<DiffPanelPreferences>,
      private keymap: Keymap = DEFAULT_KEYMAP) {
    super();
    this.preferences = {
      lineNumbers: preferences?.lineNumbers ?? DEFAULT_DIFF_PREFERENCES.lineNumbers,
      filePaths: preferences?.filePaths ?? DEFAULT_DIFF_PREFERENCES.filePaths,
      collapseFiles: preferences?.collapseFiles ?? DEFAULT_DIFF_PREFERENCES.collapseFiles,
      maximized: preferences?.maximized ?? DEFAULT_DIFF_PREFERENCES.maximized,
      wrapLines: preferences?.wrapLines ?? DEFAULT_DIFF_PREFERENCES.wrapLines,
      sideBySide: preferences?.sideBySide ?? DEFAULT_DIFF_PREFERENCES.sideBySide,
      collapseHunks: preferences?.collapseHunks ?? DEFAULT_DIFF_PREFERENCES.collapseHunks,
    };
    this.body = new VirtualDiffScroll(() => this.rowTotal(), (row, width) => this.displayLine(row, width),
      width => { this.onViewportWidth(width); });
    this.addChild({ invalidate() {}, render: width => this.heading(width) }, { basis: 3, shrink: 0, minSize: 3 });
    this.addChild(this.body, { basis: 0, grow: 1, shrink: 1, minSize: 0 });
    this.addChild({ invalidate() {}, render: width => [this.footer(width)] }, { basis: 1, shrink: 0, minSize: 1 });
    this.rebuild();
  }

  getPreferences(): Readonly<DiffPanelPreferences> {
    return { ...this.preferences };
  }

  setKeymap(keymap: Keymap): void {
    this.keymap = keymap;
    const emptyNotice = this.diffEntries.find(entry => entry.kind === "notice" && entry.text.startsWith("No iteration capture available yet."));
    if (emptyNotice?.kind === "notice") emptyNotice.text = localizeNotice("No hay una captura de iteración disponible.", keymap);
    this.invalidate();
    this.actions.render();
  }

  prefersKey(data: string): boolean {
    const piKeys = getKeybindings();
    return resolveAction(this.keymap, data, this.searchMode ? "search" : "panel") !== undefined ||
      piKeys.matches(data, "tui.altScreen.pageUp") || piKeys.matches(data, "tui.altScreen.pageDown");
  }

  setPreferences(preferences: Partial<DiffPanelPreferences>): void {
    const wrapChanged = preferences.wrapLines !== undefined && preferences.wrapLines !== this.preferences.wrapLines;
    const collapseHunksChanged = preferences.collapseHunks !== undefined && preferences.collapseHunks !== this.preferences.collapseHunks;
    this.preferences = {
      lineNumbers: preferences.lineNumbers ?? this.preferences.lineNumbers,
      filePaths: preferences.filePaths ?? this.preferences.filePaths,
      collapseFiles: preferences.collapseFiles ?? this.preferences.collapseFiles,
      maximized: preferences.maximized ?? this.preferences.maximized,
      wrapLines: preferences.wrapLines ?? this.preferences.wrapLines,
      sideBySide: preferences.sideBySide ?? this.preferences.sideBySide,
      collapseHunks: preferences.collapseHunks ?? this.preferences.collapseHunks,
    };
    // Horizontal pan state is meaningless while long rows wrap instead of scrolling.
    if (wrapChanged) this.offsets.clear();
    if (collapseHunksChanged) this.toggledHunks.clear();
    this.rebuild();
    this.invalidate();
    this.actions.render();
  }

  override invalidate(): void {
    super.invalidate();
    this.body?.invalidate();
  }

  get focused(): boolean { return this.hasFocus; }
  set focused(value: boolean) {
    if (value === this.hasFocus) return;
    this.hasFocus = value;
    this.actions.render();
  }

  setView(view: IterationView, presentationOnly = false): void {
    const reset = this.view.key !== view.key;
    if (view !== this.view && !reset && !presentationOnly) this.clearSelection();
    this.view = view;
    if (reset) {
      this.expanded.clear();
      this.toggledHunks.clear();
      if (!this.preferences.collapseFiles) {
        for (const file of view.files) {
          this.expanded.add(file.path);
        }
      }
      this.cursor = 0;
      this.offsets.clear();
      this.inspecting = false;
      this.showDetails = false;
      this.showHelp = false;
      this.searchMode = false;
      this.searchQuery = "";
      this.searchMatches = [];
      this.searchMatchIndex = -1;
      this.clearSelection();
      this.body.scrollToStart();
      this.pressed = false;
      this.resizingSeparator = false;
    }
    this.rebuild(presentationOnly && !reset);
    if (reset && view.files.length) this.cursor = this.fileHeaderIndex(0);
    this.normalizeCursor();
    if (presentationOnly || view.sections?.length) this.reveal();
    if (this.showGitStatus) this.refreshGitStatus();
    this.actions.render();
  }

  get stagedCount(): number { return this.reviewQueue.count; }
  get isGitStatusShown(): boolean { return this.showGitStatus; }

  private toggleGitStatus(): void {
    if (!this.actions.loadGitStatus) {
      this.actions.notify?.("Git status is unavailable in this view", "warning");
      return;
    }
    this.showGitStatus = !this.showGitStatus;
    if (!this.showGitStatus) {
      this.gitStatusGeneration++;
      this.gitStatuses = new Map();
      this.invalidate();
      this.actions.render();
      return;
    }
    this.refreshGitStatus();
  }

  private refreshGitStatus(): void {
    const loader = this.actions.loadGitStatus;
    if (!loader) return;
    const paths = this.view.files.map(file => file.path);
    const generation = ++this.gitStatusGeneration;
    const key = this.view.key;
    const apply = (map: ReadonlyMap<string, GitFileStatus>): void => {
      if (generation !== this.gitStatusGeneration || this.view.key !== key || !this.showGitStatus) return;
      this.gitStatuses = map;
      this.invalidate();
      this.actions.render();
    };
    try {
      const result = loader(paths);
      if (result && typeof (result as Promise<unknown>).then === "function") {
        void (result as Promise<ReadonlyMap<string, GitFileStatus>>).then(
          apply,
          () => this.actions.notify?.("Could not read Git status", "warning"),
        );
      } else {
        apply(result as ReadonlyMap<string, GitFileStatus>);
      }
    } catch {
      this.actions.notify?.("Could not read Git status", "warning");
    }
  }

  private formatGitStatusTag(status: GitFileStatus): { plain: string; styled: string } {
    const labels: Readonly<Record<GitFileStatus, { text: string; role: Role }>> = {
      committed: { text: "[committed]", role: "added" },
      staged: { text: "[staged]", role: "accent" },
      unstaged: { text: "[uncommitted]", role: "warning" },
      "staged+unstaged": { text: "[staged+uncommitted]", role: "warning" },
      untracked: { text: "[untracked]", role: "removed" },
      ignored: { text: "[ignored]", role: "dim" },
      "not-git": { text: "[not git]", role: "dim" },
    };
    const spec = labels[status];
    return { plain: spec.text, styled: this.actions.style(spec.role, spec.text) };
  }

  private gitStatusSummary(): string | undefined {
    if (!this.showGitStatus || this.gitStatuses.size === 0) return undefined;
    let committed = 0;
    let staged = 0;
    let uncommitted = 0;
    let untracked = 0;
    let notGit = 0;
    for (const file of this.view.files) {
      const st = this.gitStatuses.get(file.path);
      if (st === "committed") committed++;
      else if (st === "staged") staged++;
      else if (st === "unstaged" || st === "staged+unstaged") uncommitted++;
      else if (st === "untracked") untracked++;
      else if (st === "not-git") notGit++;
    }
    if (notGit > 0 && committed === 0 && staged === 0 && uncommitted === 0 && untracked === 0) return "not git";
    const parts: string[] = [];
    if (committed > 0) parts.push(`${committed} committed`);
    if (staged > 0) parts.push(`${staged} staged`);
    if (uncommitted > 0) parts.push(`${uncommitted} uncommitted`);
    if (untracked > 0) parts.push(`${untracked} untracked`);
    return parts.length > 0 ? `git: ${parts.join(", ")}` : undefined;
  }

  private isHunkCollapsed(path: string, hunkIndex: number): boolean {
    if (hunkIndex <= 0) return false;
    const key = `${path}\0${hunkIndex}`;
    return this.preferences.collapseHunks ? !this.toggledHunks.has(key) : this.toggledHunks.has(key);
  }

  private toggleHunkCollapse(): void {
    const entry = this.diffEntries[this.cursor];
    if (!entry || (entry.kind !== "hunk" && entry.kind !== "row" && entry.kind !== "sbs_row") || entry.hunkIndex <= 0) return;
    const key = `${entry.file.path}\0${entry.hunkIndex}`;
    if (this.toggledHunks.has(key)) this.toggledHunks.delete(key);
    else this.toggledHunks.add(key);
    const targetPath = entry.file.path;
    const targetHunk = entry.hunkIndex;
    this.clearSelection();
    this.rebuild();
    const hunkIdx = this.diffEntries.findIndex(e => e.kind === "hunk" && e.file.path === targetPath && e.hunkIndex === targetHunk);
    if (hunkIdx >= 0) this.cursor = hunkIdx;
    this.normalizeCursor();
    this.reveal();
    this.actions.render();
  }

  private toggleAllHunksInFile(): void {
    const entry = this.diffEntries[this.cursor];
    const path = entry && "file" in entry ? entry.file?.path : undefined;
    if (!path || !this.expanded.has(path)) return;
    const hunkIndices: number[] = [];
    for (const e of this.diffEntries) {
      if (e.kind === "hunk" && e.file.path === path) hunkIndices.push(e.hunkIndex);
    }
    if (hunkIndices.length === 0) return;
    const anyExpanded = hunkIndices.some(h => !this.isHunkCollapsed(path, h));
    for (const h of hunkIndices) {
      const key = `${path}\0${h}`;
      const wantCollapsed = anyExpanded;
      if (this.preferences.collapseHunks) {
        if (wantCollapsed) this.toggledHunks.delete(key);
        else this.toggledHunks.add(key);
      } else {
        if (wantCollapsed) this.toggledHunks.add(key);
        else this.toggledHunks.delete(key);
      }
    }
    this.clearSelection();
    this.rebuild();
    const header = this.fileHeaderIndex(this.view.files.findIndex(f => f.path === path));
    if (header >= 0) this.cursor = header;
    this.normalizeCursor();
    this.reveal();
    this.actions.render();
  }

  private rebuild(preservePosition = false): void {
    const identity = (entry: Entry | undefined): string | undefined => {
      if (!entry) return undefined;
      if (entry.kind === "row") return `${entry.file.path}\0row\0${entry.rowIndex}`;
      if (entry.kind === "sbs_row") return `${entry.file.path}\0sbs\0${entry.rowIndex}`;
      if (entry.kind === "hunk") return `${entry.file.path}\0hunk\0${entry.hunkIndex}`;
      if (entry.kind === "file_header" || entry.kind === "file_path") return `${entry.file.path}\0${entry.kind}`;
      return undefined;
    };
    const anchor = identity(this.diffEntries[this.selectionAnchor ?? -1]);
    const focus = identity(this.diffEntries[this.selectionFocus ?? -1]);
    const active = preservePosition ? identity(this.diffEntries[this.cursor]) : undefined;
    const selected = preservePosition && this.hasSelection() ? this.getSelectedEntries().map(identity).filter(Boolean) : undefined;
    const entries: Entry[] = [];
    this.codeWidths.clear();
    this.numberWidths.clear();
    this.hunkRowCounts.clear();

    for (const text of this.view.notices.slice(0, MAX_NOTICES)) {
      if (!this.showDetails) {
        if (text.startsWith("Diff neto entre snapshots") ||
            text.startsWith("Net diff between") ||
            text.startsWith("Net diff against unborn") ||
            text.startsWith("Límites del visor") ||
            text.startsWith("Viewer limits") ||
            text.startsWith("Rutas omitidas en los snapshots") ||
            text.startsWith("Omitted paths") ||
            text.startsWith("Avisos adicionales omitidos") ||
            text.startsWith("Additional notices omitted")) {
          continue;
        }
      }
      entries.push({ kind: "notice", text: localizeNotice(text, this.keymap) });
    }
    if (this.showDetails && this.view.notices.length > MAX_NOTICES) {
      entries.push({ kind: "notice", text: "Additional notices omitted due to view limit." });
    }
    let remaining = MAX_CONTENT_ROWS;
    let sectionLabel = "";
    const sectionStarts = new Map(this.view.sections?.map(section => [section.start, section]));
    for (const [index, file] of this.view.files.slice(0, MAX_FILES).entries()) {
      const section = sectionStarts.get(index);
      if (section) {
        entries.push({ kind: "section", text: diffSectionTitle(section) });
        sectionLabel = `${section.label}: `;
      }
      entries.push({ kind: "file_header", file });
      entries.push({ kind: "file_path", file });
      const expanded = this.expanded.has(file.path);
      if (file.notice && (expanded || sectionLabel)) {
        entries.push({ kind: "notice", text: `${sectionLabel}${localizeNotice(file.notice)}`, file });
      }
      if (!expanded) continue;
      if (remaining === 0) {
        entries.push({ kind: "notice", text: `${sectionLabel}Content omitted: global limit of ${MAX_CONTENT_ROWS} rows. Collapse other files.` });
        continue;
      }
      const rows = file.getRows();
      const count = Math.min(rows.length, MAX_FILE_ROWS, remaining);
      let currentHunk = 0;

      const emitUnifiedOrSbs = (hunkRows: { row: DiffRow; index: number }[], hunkIdx: number): void => {
        if (!this.preferences.sideBySide) {
          for (const { row, index } of hunkRows) {
            const number = row.kind === "removed" ? row.oldLine : row.newLine;
            this.numberWidths.set(file.path, Math.max(this.numberWidths.get(file.path) ?? 4, String(number ?? "").length));
            entries.push({ kind: "row", file, row, hunkIndex: hunkIdx, rowIndex: index });
          }
          return;
        }
        let i = 0;
        while (i < hunkRows.length) {
          const item = hunkRows[i]!;
          if (item.row.kind === "context") {
            const maxNum = Math.max(String(item.row.oldLine ?? "").length, String(item.row.newLine ?? "").length);
            this.numberWidths.set(file.path, Math.max(this.numberWidths.get(file.path) ?? 4, maxNum));
            entries.push({ kind: "sbs_row", file, left: item.row, right: item.row, hunkIndex: hunkIdx, rowIndex: item.index });
            i++;
          } else if (item.row.kind === "removed" || item.row.kind === "added") {
            const removedBlock: { row: DiffRow; index: number }[] = [];
            while (i < hunkRows.length && hunkRows[i]!.row.kind === "removed") removedBlock.push(hunkRows[i++]!);
            const addedBlock: { row: DiffRow; index: number }[] = [];
            while (i < hunkRows.length && hunkRows[i]!.row.kind === "added") addedBlock.push(hunkRows[i++]!);
            const pairs = Math.max(removedBlock.length, addedBlock.length);
            for (let p = 0; p < pairs; p++) {
              const left = removedBlock[p]?.row;
              const right = addedBlock[p]?.row;
              const rowIndex = removedBlock[p]?.index ?? addedBlock[p]!.index;
              const maxNum = Math.max(String(left?.oldLine ?? "").length, String(right?.newLine ?? "").length);
              this.numberWidths.set(file.path, Math.max(this.numberWidths.get(file.path) ?? 4, maxNum));
              entries.push({ kind: "sbs_row", file, left, right, hunkIndex: hunkIdx, rowIndex });
            }
          } else {
            entries.push({ kind: "row", file, row: item.row, hunkIndex: hunkIdx, rowIndex: item.index });
            i++;
          }
        }
      };

      let pendingHunkRows: { row: DiffRow; index: number }[] = [];
      const flushHunk = (): void => {
        if (pendingHunkRows.length === 0) return;
        const key = `${file.path}\0${currentHunk}`;
        this.hunkRowCounts.set(key, pendingHunkRows.length);
        if (!this.isHunkCollapsed(file.path, currentHunk)) {
          emitUnifiedOrSbs(pendingHunkRows, currentHunk);
        }
        pendingHunkRows = [];
      };

      for (let index = 0; index < count; index++) {
        const row = rows[index];
        if (!row) continue;
        if (row.kind === "hunk") {
          flushHunk();
          currentHunk++;
          entries.push({ kind: "hunk", file, row, hunkIndex: currentHunk });
        } else {
          pendingHunkRows.push({ row, index });
        }
      }
      flushHunk();
      remaining -= count;
      if (count < rows.length) {
        entries.push({ kind: "notice", text: `${sectionLabel}Diff truncated: ${count}/${rows.length} rows (maximum ${MAX_FILE_ROWS}/file and ${MAX_CONTENT_ROWS} total).` });
      }
    }
    if (this.view.files.length > MAX_FILES) {
      entries.push({ kind: "notice", text: `List truncated: ${MAX_FILES}/${this.view.files.length} files.` });
      for (const section of this.view.sections ?? []) {
        const omitted = Math.min(section.count, section.start + section.count - MAX_FILES);
        if (omitted > 0) entries.push({ kind: "notice", text: `${section.label}: ${omitted} files omitted by the shared list limit.` });
      }
    }
    if (entries.length === 0) {
      entries.push({ kind: "notice", text: "No changes observed in this iteration." });
    }
    this.diffEntries = entries;
    if (active) {
      const index = entries.findIndex(entry => identity(entry) === active);
      if (index >= 0) this.cursor = index;
    }
    if (this.hasSelection()) {
      this.selectionAnchor = anchor ? entries.findIndex(entry => identity(entry) === anchor) : -1;
      this.selectionFocus = focus ? entries.findIndex(entry => identity(entry) === focus) : -1;
      if (this.selectionAnchor < 0 || this.selectionFocus < 0) this.clearSelection();
      else if (selected) {
        const remapped = this.getSelectedEntries().map(identity).filter(Boolean);
        if (selected.length !== remapped.length || selected.some((id, i) => id !== remapped[i])) this.clearSelection();
      }
    }
    this.normalizeCursor();
    this.recomputeSearchMatches(false);
    this.relayout();
    this.body.updateLayout(this.rowTotal(), this.body.viewportHeight, () => this.actions.render());
  }

  get isHelpShown(): boolean { return this.showHelp; }
  get activeSearchQuery(): string { return this.searchQuery; }
  get searchMatchCount(): number { return this.searchMatches.length; }

  private toggleHelp(): void {
    this.showHelp = !this.showHelp;
    this.searchMode = false;
    this.body.scrollToStart();
    this.body.updateLayout(this.rowTotal(), this.body.viewportHeight, () => this.actions.render());
    this.invalidate();
    this.actions.render();
  }

  private entrySearchText(entry: Entry): string {
    if (entry.kind === "file_header") return `${entry.file.path} ${entry.file.previousPath ?? ""}`;
    if (entry.kind === "file_path" || entry.kind === "section") return "";
    if (entry.kind === "hunk" || entry.kind === "row") return entry.row.text;
    if (entry.kind === "sbs_row") return `${entry.left?.text ?? ""} ${entry.right?.text ?? ""}`;
    return entry.text;
  }

  private recomputeSearchMatches(jumpToNearest: boolean): void {
    const query = this.searchQuery.trim().toLowerCase();
    if (!query) {
      this.searchMatches = [];
      this.searchMatchIndex = -1;
      return;
    }
    const matches: number[] = [];
    for (let i = 0; i < this.diffEntries.length; i++) {
      const entry = this.diffEntries[i];
      if (!entry) continue;
      if (this.entrySearchText(entry).toLowerCase().includes(query)) matches.push(i);
    }
    this.searchMatches = matches;
    if (matches.length === 0) {
      this.searchMatchIndex = -1;
      return;
    }
    const existing = matches.indexOf(this.cursor);
    if (existing >= 0 && !jumpToNearest) {
      this.searchMatchIndex = existing;
      return;
    }
    if (jumpToNearest) {
      const nextIdx = matches.findIndex(idx => idx >= this.cursor);
      this.searchMatchIndex = nextIdx >= 0 ? nextIdx : 0;
      this.cursor = matches[this.searchMatchIndex]!;
      this.reveal();
    } else {
      this.searchMatchIndex = 0;
    }
  }

  private jumpSearchMatch(direction: 1 | -1): void {
    if (!this.searchQuery.trim()) return;
    if (this.searchMatches.length === 0) {
      this.actions.notify?.(`No matches for /${this.searchQuery}`, "warning");
      return;
    }
    const len = this.searchMatches.length;
    if (this.searchMatchIndex < 0) {
      this.searchMatchIndex = direction > 0 ? 0 : len - 1;
    } else {
      this.searchMatchIndex = (this.searchMatchIndex + direction + len) % len;
    }
    this.cursor = this.searchMatches[this.searchMatchIndex]!;
    this.clearSelection();
    this.reveal();
    this.actions.render();
  }

  private handleSearchInput(data: string): void {
    const action = resolveAction(this.keymap, data, "search");
    if (action === "search.cancel" || matchesKey(data, "escape")) {
      this.searchMode = false;
      this.searchQuery = "";
      this.searchMatches = [];
      this.searchMatchIndex = -1;
      this.actions.render();
      return;
    }
    if (action === "search.confirm") {
      this.searchMode = false;
      if (this.searchMatches.length === 0 && this.searchQuery.trim()) {
        this.actions.notify?.(`No matches for /${this.searchQuery}`, "warning");
      }
      this.actions.render();
      return;
    }
    if (action === "search.backspace") {
      const chars = [...this.searchQuery];
      chars.pop();
      this.searchQuery = chars.join("");
      this.recomputeSearchMatches(true);
      this.actions.render();
      return;
    }
    const printable = data.startsWith("\x1b") ? decodeKittyPrintable(data) : safeText(data);
    if (printable) {
      this.searchQuery += printable;
      this.recomputeSearchMatches(true);
      this.actions.render();
    }
  }

  /**
   * Recompute the logical-entry → display-row mapping for the current viewport
   * width. Only code rows expand (one row per `codeWidth` column segment);
   * every other entry stays a single row, and the mapping is identity when
   * wrapping is off or the width is not yet known.
   */
  private relayout(): void {
    const width = this.viewportWidth;
    const wrap = this.preferences.wrapLines && width > 0;
    this.wrappedSegments.clear();
    this.displayRows = new Array<number>(this.diffEntries.length);
    this.rowStart = new Array<number>(this.diffEntries.length + 1);
    let total = 0;
    for (let index = 0; index < this.diffEntries.length; index++) {
      this.rowStart[index] = total;
      let rows = 1;
      const entry = this.diffEntries[index];
      if (wrap && entry?.kind === "row") {
        const available = this.codeWidth(entry.file.path, width);
        if (available > 0) {
          const segments = wrapByColumns(safeText(entry.row.text), available);
          this.wrappedSegments.set(`${entry.file.path}\0${entry.rowIndex}`, segments);
          rows = segments.length;
        }
      }
      this.displayRows[index] = rows;
      total += rows;
    }
    this.rowStart[this.diffEntries.length] = total;
    this.displayTotal = total;
    this.layoutWidth = width;
  }

  /** Wrap segments for a code row at the current width (recomputed if not cached). */
  private rowWrapSegments(entry: Entry & { kind: "row" }, available: number): WrapSegment[] {
    return this.wrappedSegments.get(`${entry.file.path}\0${entry.rowIndex}`)
      ?? wrapByColumns(safeText(entry.row.text), available);
  }

  /** Display rows the body should present (help lines when help is active, else wrapped logical entries). */
  private rowTotal(): number {
    if (this.showHelp) return HELP.length;
    return this.displayRows.length === this.diffEntries.length ? this.displayTotal : this.diffEntries.length;
  }

  /** Logical entry index that owns a display row, or -1 outside the mapping. */
  private entryAtRow(row: number): number {
    if (row < 0 || row >= this.rowTotal() || this.diffEntries.length === 0) return -1;
    let low = 0;
    let high = this.diffEntries.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if ((this.rowStart[mid] ?? 0) <= row) low = mid;
      else high = mid - 1;
    }
    return low;
  }

  /** Display-row distance between two logical entry indices under the current mapping. */
  private displayDelta(from: number, to: number): number {
    const start = this.rowStart[from];
    const end = this.rowStart[to];
    return start !== undefined && end !== undefined ? end - start : to - from;
  }

  private onViewportWidth(width: number): void {
    this.viewportWidth = width;
    if (width === this.layoutWidth) return;
    this.relayout();
    // Keep the scroll model's content height in sync with the expanded row count.
    this.body.updateLayout(this.displayTotal, this.body.viewportHeight, () => this.actions.render());
  }

  // Selection helpers
  hasSelection(): boolean {
    return this.selectionAnchor !== null && this.selectionFocus !== null;
  }

  clearSelection(): void {
    this.selectionAnchor = null;
    this.selectionFocus = null;
    this.isDraggingSelection = false;
  }

  isIndexSelected(index: number): boolean {
    if (this.selectionAnchor === null || this.selectionFocus === null || this.diffEntries[index]?.kind === "section") return false;
    const start = Math.min(this.selectionAnchor, this.selectionFocus);
    const end = Math.max(this.selectionAnchor, this.selectionFocus);
    return index >= start && index <= end;
  }

  private getSelectedEntries(): Entry[] {
    if (!this.hasSelection()) {
      const active = this.diffEntries[this.cursor];
      return active ? [active] : [];
    }
    const start = Math.min(this.selectionAnchor!, this.selectionFocus!);
    const end = Math.max(this.selectionAnchor!, this.selectionFocus!);
    return this.diffEntries.slice(start, end + 1).filter(entry => entry.kind !== "section");
  }

  private selectHunkAt(index: number): void {
    const entry = this.diffEntries[index];
    if (!entry || (entry.kind !== "hunk" && entry.kind !== "row" && entry.kind !== "sbs_row")) return;
    const targetHunk = entry.hunkIndex;
    const targetFile = entry.file.path;
    let first = -1;
    let last = -1;
    for (let i = 0; i < this.diffEntries.length; i++) {
      const e = this.diffEntries[i]!;
      if ((e.kind === "hunk" || e.kind === "row" || e.kind === "sbs_row") && e.file.path === targetFile && e.hunkIndex === targetHunk) {
        if (first === -1) first = i;
        last = i;
      }
    }
    if (first !== -1 && last !== -1) {
      this.selectionAnchor = first;
      this.selectionFocus = last;
      this.cursor = last;
      this.reveal();
      this.actions.render();
    }
  }

  private getSelectionSummary(): string {
    const entries = this.getSelectedEntries();
    const diffRows: DiffRow[] = [];
    for (const e of entries) {
      if (e.kind === "row") diffRows.push(e.row);
      else if (e.kind === "sbs_row") {
        if (e.left && e.right && e.left === e.right) diffRows.push(e.left);
        else {
          if (e.left) diffRows.push(e.left);
          if (e.right) diffRows.push(e.right);
        }
      }
    }
    if (!diffRows.length) return `${entries.length} ${entries.length === 1 ? "line" : "lines"}`;
    const oldNums = diffRows.map(r => r.oldLine).filter((n): n is number => n !== undefined);
    const newNums = diffRows.map(r => r.newLine).filter((n): n is number => n !== undefined);
    const parts: string[] = [];
    if (oldNums.length > 0) {
      const min = Math.min(...oldNums);
      const max = Math.max(...oldNums);
      parts.push(min === max ? `old:${min}` : `old:${min}-${max}`);
    }
    if (newNums.length > 0) {
      const min = Math.min(...newNums);
      const max = Math.max(...newNums);
      parts.push(min === max ? `new:${min}` : `new:${min}-${max}`);
    }
    const range = parts.join(", ");
    return `${range} (${diffRows.length} ${diffRows.length === 1 ? "line" : "lines"})`;
  }

  /** Format the selected context according to approved plain text diff format. */
  formatSelectedContext(): string | undefined {
    return this.formatEntries(this.getSelectedEntries());
  }

  /**
   * Format every file of the reviewed iteration in panel order, regardless of
   * scroll position, current file, or collapsed state. Logical rows are copied
   * (wrapping and horizontal pan do not change the payload).
   */
  formatWholeDiff(): string | undefined {
    const entries = this.wholeDiffEntries();
    return entries ? this.formatEntries(entries, true) : undefined;
  }

  /** Undefined when the whole diff exceeds the clipboard export bound. */
  private wholeDiffEntries(): Entry[] | undefined {
    const entries: Entry[] = [];
    for (const file of this.view.files) {
      const rows = file.getRows();
      // Unavailable files expose only a notice row: there is no diff text to copy.
      if (!rows.some(row => row.kind !== "notice")) continue;
      let hunkIndex = 0;
      for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
        const row = rows[rowIndex]!;
        // Meta notices (for example "no final newline") are not diff lines.
        if (row.kind === "notice") continue;
        if (entries.length >= MAX_COPY_ROWS) return undefined;
        if (row.kind === "hunk") {
          hunkIndex++;
          entries.push({ kind: "hunk", file, row, hunkIndex });
        } else {
          entries.push({ kind: "row", file, row, hunkIndex, rowIndex });
        }
      }
    }
    return entries;
  }

  /**
   * Plain-text blocks for entries in display order: one header per file, every
   * encountered hunk header in place, and `+`/`-`/` ` code rows. No styles or
   * line numbers are introduced, so `a` and `c` carry the same payload shape.
   */
  private formatEntries(entries: readonly Entry[], whole = false): string | undefined {
    interface Group { file: DiffFile; lines: string[]; rows: DiffRow[] }
    const groups = new Map<string, Group>();
    for (const entry of entries) {
      if (entry.kind !== "hunk" && entry.kind !== "row" && entry.kind !== "sbs_row") continue;
      let group = groups.get(entry.file.path);
      if (!group) {
        group = { file: entry.file, lines: [], rows: [] };
        groups.set(entry.file.path, group);
      }
      if (entry.kind === "hunk") {
        group.lines.push(entry.row.text);
      } else if (entry.kind === "row") {
        group.rows.push(entry.row);
        let prefix = " ";
        if (entry.row.kind === "added") prefix = "+";
        else if (entry.row.kind === "removed") prefix = "-";
        group.lines.push(`${prefix}${entry.row.text}`);
      } else if (entry.left && entry.right && entry.left === entry.right) {
        group.rows.push(entry.left);
        group.lines.push(` ${entry.left.text}`);
      } else {
        if (entry.left) {
          group.rows.push(entry.left);
          group.lines.push(`-${entry.left.text}`);
        }
        if (entry.right) {
          group.rows.push(entry.right);
          group.lines.push(`+${entry.right.text}`);
        }
      }
    }

    const blocks = new Map<DiffFile, string>();
    for (const { file, lines, rows } of groups.values()) {
      if (!lines.length) continue;
      const oldNums = rows.map(r => r.oldLine).filter((n): n is number => n !== undefined);
      const newNums = rows.map(r => r.newLine).filter((n): n is number => n !== undefined);
      const parts: string[] = [];
      if (oldNums.length > 0) {
        const min = Math.min(...oldNums);
        const max = Math.max(...oldNums);
        parts.push(min === max ? `old:${min}` : `old:${min}-${max}`);
      }
      if (newNums.length > 0) {
        const min = Math.min(...newNums);
        const max = Math.max(...newNums);
        parts.push(min === max ? `new:${min}` : `new:${min}-${max}`);
      }
      const rangeStr = parts.length > 0 ? ` | ${parts.join(" | ")}` : "";
      const pathHeader = file.previousPath ? `${file.path} (renamed from ${file.previousPath})` : file.path;
      blocks.set(file, `[${pathHeader} | diff${rangeStr}]\n${lines.join("\n")}`);
    }
    if (!blocks.size) return undefined;
    if (!whole || !this.view.sections?.length) return [...blocks.values()].join("\n\n");
    return this.view.sections.flatMap(section => [diffSectionTitle(section),
      ...this.view.files.slice(section.start, section.start + section.count).flatMap(file => blocks.get(file) ?? [])])
      .join("\n\n");
  }

  private stageSelection(intent: FeedbackIntent, comment?: string): void {
    const entries = this.getSelectedEntries();
    const formatted = this.formatEntries(entries);
    if (!formatted) {
      this.actions.notify?.("Select a diff line or range first", "warning");
      return;
    }
    const firstFile = entries.find((e): e is Entry & { file: DiffFile } => "file" in e && e.file !== undefined)?.file;
    this.reviewQueue.add({
      viewKey: this.view.key,
      intent,
      filePath: firstFile?.path ?? "",
      ...(firstFile?.previousPath ? { previousPath: firstFile.previousPath } : {}),
      snippet: formatted,
      ...(comment ? { comment } : {}),
    });
    this.clearSelection();
    this.actions.notify?.(`Staged ${intent.toUpperCase()} (${this.reviewQueue.summary()})`, "info");
    this.actions.render();
  }

  private commentFeedback(): void {
    const prompt = this.actions.promptComment;
    if (!prompt) {
      this.actions.notify?.("Comment input is unavailable", "warning");
      return;
    }
    const last = this.reviewQueue.items.at(-1);
    const hasPendingSelection = this.formatEntries(this.getSelectedEntries()) !== undefined;
    if (!last && !hasPendingSelection) {
      this.actions.notify?.("Select a diff line or stage feedback first", "warning");
      return;
    }
    const intent: FeedbackIntent = last ? last.intent : "fix";
    void prompt(intent).then(comment => {
      const trimmed = comment?.trim();
      if (!trimmed) return;
      if (last && !this.hasSelection()) {
        this.reviewQueue.setLastComment(trimmed);
        this.actions.notify?.("Comment attached to last staged item", "info");
        this.actions.render();
      } else {
        this.stageSelection(intent, trimmed);
      }
    }, () => this.actions.notify?.("Could not read comment", "warning"));
  }

  private clearStaged(): void {
    if (this.reviewQueue.count === 0) return;
    this.reviewQueue.clear();
    this.actions.notify?.("Cleared staged feedback", "info");
    this.actions.render();
  }

  private transferContext(): void {
    if (this.reviewQueue.count > 0) {
      const formatted = this.reviewQueue.formatForEditor(this.view.key);
      if (!formatted) return;
      this.actions.appendContext?.(formatted);
      this.reviewQueue.clear();
      this.actions.render();
      this.actions.editor();
      return;
    }
    const formatted = this.formatSelectedContext();
    if (!formatted) return;
    this.actions.appendContext?.(formatted);
    this.actions.editor();
  }

  private copySelection(): void {
    this.copyEntries(this.getSelectedEntries(), false);
  }

  private copyWholeDiff(): void {
    const entries = this.wholeDiffEntries();
    if (!entries) {
      this.actions.notify?.("Whole diff is too large to copy", "warning");
      return;
    }
    this.copyEntries(entries, true);
  }

  private copyEntries(entries: readonly Entry[], whole: boolean): void {
    const text = this.formatEntries(entries, whole);
    if (!text) {
      let message = "Select a diff line or range first";
      if (whole) message = "No diff content to copy";
      else if (this.hasSelection()) message = "Selection has no diff lines to copy";
      this.actions.notify?.(message, "warning");
      return;
    }
    let rows = 0;
    const paths = new Set<string>();
    for (const entry of entries) {
      if (entry.kind === "row") { rows++; paths.add(entry.file.path); }
      else if (entry.kind === "sbs_row") {
        rows += entry.left && entry.right && entry.left !== entry.right ? 2 : 1;
        paths.add(entry.file.path);
      } else if (entry.kind === "hunk") {
        paths.add(entry.file.path);
      }
    }
    const where = paths.size === 1 ? ` from ${[...paths][0]}` : ` from ${paths.size} files`;
    const description = rows > 0 ? `${rows} ${rows === 1 ? "line" : "lines"}` : "hunk header";
    this.copyToClipboard(text, `${whole ? "Copied whole diff: " : "Copied "}${description}${where}`);
  }

  private copyToClipboard(text: string, success: string): void {
    const copy = this.actions.copyText;
    if (!copy) {
      this.actions.notify?.("Clipboard unavailable in this environment", "warning");
      return;
    }
    const report = (result: boolean | string | void): void => {
      if (result === true) {
        this.actions.notify?.(success, "info");
        return;
      }
      this.actions.notify?.(typeof result === "string" && result.trim() ? result : "Clipboard unavailable", "warning");
    };
    try {
      const result = copy(text);
      if (result !== null && typeof result === "object" && typeof (result as Promise<unknown>).then === "function") {
        void (result as Promise<boolean | string | void>).then(report,
          error => report(error instanceof Error ? error.message : "Clipboard unavailable"));
        return;
      }
      report(result as boolean | string | void);
    } catch (error) {
      report(error instanceof Error ? error.message : "Clipboard unavailable");
    }
  }

  private getScope(): string {
    const rawTitle = safeText(this.view.title);
    const lower = rawTitle.toLowerCase();
    const isPartial = lower.includes("parcial") ||
      lower.includes("resultado no completo") ||
      this.view.notices.some(n => n.toLowerCase().includes("incompleta") || n.toLowerCase().includes("parcial"));

    if (lower.includes("agrupada") || lower.includes("batch")) {
      return "Batch Net";
    }
    if (lower.includes("sin atribución") || lower.includes("unverified")) {
      return "Unverified";
    }
    if (lower.includes("interrumpida") || lower.includes("cancelada") || lower.includes("cancelled")) {
      return "Cancelled";
    }
    if (lower.includes("fallida") || lower.includes("falló") || lower.includes("failed")) {
      return "Failed";
    }
    if (isPartial) {
      return "Partial";
    }
    if (lower.includes("no disponible") || lower.includes("unavailable")) {
      return "Unavailable";
    }
    if (lower.includes("capturando") || lower.includes("capturing")) {
      return "Capturing";
    }
    return "Last iteration";
  }

  private heading(width: number): string[] {
    if (width <= 0) return [];
    const rawTitle = safeText(this.view.title);
    const scope = rawTitle.toUpperCase().startsWith("DIFF:") || rawTitle.toUpperCase().startsWith("DIFF ·")
      ? rawTitle
      : this.getScope();
    const leftText = scope.startsWith("DIFF") ? scope : `DIFF · ${scope}`;
    const leftPrefix = `▏ ${leftText}`;
    const fileCount = this.view.files.length;
    const rightText = `${fileCount} ${fileCount === 1 ? "file" : "files"}`;

    const titleStyle = this.focused ? "accent" : "muted";
    const spacesCount = width - visibleWidth(leftPrefix) - visibleWidth(rightText);
    let line1: string;
    if (spacesCount >= 1) {
      const leftStyled = this.actions.style(titleStyle, leftPrefix);
      const rightStyled = this.actions.style("muted", rightText);
      line1 = `${leftStyled}${" ".repeat(spacesCount)}${rightStyled}`;
    } else {
      if (width - visibleWidth(rightText) - 1 >= visibleWidth("▏ DIFF")) {
        const availLeft = width - visibleWidth(rightText) - 1;
        const leftTrunc = truncateToWidth(leftPrefix, availLeft, "…");
        line1 = `${this.actions.style(titleStyle, leftTrunc)} ${this.actions.style("muted", rightText)}`;
      } else {
        line1 = this.actions.style(titleStyle, truncateToWidth(leftPrefix, width, "…"));
      }
    }

    const border = this.actions.style("border", "▏");
    let line2Content: string;
    if (fileCount === 0) {
      line2Content = this.actions.style("dim", "No changes");
    } else {
      const hasAdded = this.view.files.some(f => f.added !== undefined);
      const hasRemoved = this.view.files.some(f => f.removed !== undefined);
      const binaryCount = this.view.files.filter(f => f.isBinary).length;
      if (!hasAdded && !hasRemoved) {
        line2Content = binaryCount > 0
          ? this.actions.style("dim", `${binaryCount} binary ${binaryCount === 1 ? "file" : "files"}`)
          : this.actions.style("dim", "stats unavailable");
      } else {
        const totalAdded = this.view.files.reduce((sum, f) => sum + (f.added ?? 0), 0);
        const totalRemoved = this.view.files.reduce((sum, f) => sum + (f.removed ?? 0), 0);
        const addStr = this.actions.style("added", `+${totalAdded}`);
        const sepStr = this.actions.style("dim", " / ");
        const delStr = this.actions.style("removed", `-${totalRemoved}`);
        const binSuffix = binaryCount > 0 ? this.actions.style("dim", ` · ${binaryCount} binary`) : "";
        line2Content = `${addStr}${sepStr}${delStr}${binSuffix}`;
      }
      const gitSum = this.gitStatusSummary();
      if (gitSum) line2Content = `${line2Content}${this.actions.style("dim", ` · ${gitSum}`)}`;
    }
    const line2 = truncateToWidth(`${border} ${line2Content}`, width, "…");
    const focused = this.focused;
    let horizontalChar = "";
    if (width > 1) horizontalChar = `🭽${"▔".repeat(width - 1)}`;
    else if (width === 1) horizontalChar = "🭽";
    const horizontal = this.actions.style(focused ? "accent" : "dim", horizontalChar);
    return [horizontal, line1, line2];
  }

  private codeWidth(path: string, width: number): number {
    const gutter = this.preferences.lineNumbers ? (this.numberWidths.get(path) ?? 4) + 1 : 0;
    return Math.max(0, width - 5 - gutter); // border, cursor, space, sign, pan indicator
  }

  private maxOffset(path: string, width: number): number {
    const available = this.codeWidth(path, width);
    if (available === 0) return 0;
    let longest = this.codeWidths.get(path);
    if (longest === undefined) {
      longest = 0;
      // Measure only on pan, within the already bounded displayed rows; normal renders stay virtual.
      for (const entry of this.diffEntries) {
        if (entry.kind === "row" && entry.file.path === path) {
          longest = Math.max(longest, visibleWidth(safeText(entry.row.text)));
        }
      }
      this.codeWidths.set(path, longest);
    }
    return Math.max(0, longest - available);
  }

  private fileOffset(path: string, width: number): number {
    const saved = this.offsets.get(path) ?? 0;
    if (saved === 0 || !this.expanded.has(path)) return saved;
    const offset = Math.min(saved, this.maxOffset(path, width));
    this.offsets.set(path, offset);
    return offset;
  }

  private panFile(delta: number): void {
    const entry = this.diffEntries[this.cursor];
    const path = entry && "file" in entry ? entry.file?.path : undefined;
    // Wrapping makes every column reachable, so horizontal pan is inert.
    if (!path || !this.expanded.has(path) || this.preferences.wrapLines || this.viewportWidth <= 0) return;
    const offset = this.fileOffset(path, this.viewportWidth);
    this.offsets.set(path, Math.max(0, Math.min(offset + delta, this.maxOffset(path, this.viewportWidth))));
    this.invalidate();
    this.actions.render();
  }

  private hint(id: ActionId, text: string): string {
    const key = this.keymap[id][0];
    return key ? ` · ${formatKey(key)}: ${text}` : "";
  }

  private footer(width: number): string {
    if (this.showHelp) {
      return this.actions.style("accent", truncateToWidth(`▏ Help${this.hint("nav.down", "scroll")}${this.hint("panel.help", "back to diff")}`, width, "…"));
    }
    if (this.searchMode) {
      const matchInfo = this.searchMatches.length > 0
        ? `${this.searchMatchIndex + 1}/${this.searchMatches.length}`
        : (this.searchQuery ? "0 matches" : "type to search");
      const text = `▏ /${safeText(this.searchQuery)}█ (${matchInfo})${this.hint("search.confirm", "jump")}${this.hint("search.cancel", "cancel")}`;
      return this.actions.style("accent", truncateToWidth(text, width, "…"));
    }
    const active = this.diffEntries[this.cursor];
    if (this.inspecting && active) {
      let detail: string;
      if (active.kind === "file_header" || active.kind === "file_path") detail = active.file.path;
      else if (active.kind === "row" || active.kind === "hunk") detail = active.row.text;
      else if (active.kind === "sbs_row") detail = `${active.left?.text ?? ""} │ ${active.right?.text ?? ""}`;
      else detail = active.text;
      const key = this.keymap["panel.inspect"][0];
      const text = truncateToWidth(`▏ ${key ? `${formatKey(key)}: ` : ""}${safeText(detail)}`, width, "…");
      return this.actions.style("accent", text);
    }

    if (this.hasSelection()) {
      const summary = this.getSelectionSummary();
      const entries = this.getSelectedEntries();
      const rows = entries.filter((e): e is Entry & { kind: "row" } => e.kind === "row");
      const count = rows.length || entries.length;
      const lineWord = count === 1 ? "line" : "lines";
      const short = width < 55;
      const base = short
        ? `▏ ${count} ${lineWord} selected${this.hint("panel.append", "append")}`
        : `▏ Sel: ${summary}${this.hint("panel.append", "append to editor")}`;
      let hints = this.appendFooterHint(this.appendFooterHint(base, this.hint("panel.copySelection", "copy"), width), this.hint("panel.copyAll", "copy diff"), width);
      hints = this.appendFooterHint(this.appendFooterHint(hints, this.hint("panel.fix", "FIX"), width), this.hint("panel.discuss", "DISCUSS"), width);
      return this.actions.style("accent", truncateToWidth(hints, width, "…"));
    }

    if (this.reviewQueue.count > 0) {
      const stagedBase = `▏ ${this.reviewQueue.summary()}${this.hint("panel.append", "append")}${this.hint("panel.clearStaged", "clear")}`;
      const stagedWithComment = this.appendFooterHint(stagedBase, this.hint("panel.comment", "comment"), width);
      return this.actions.style("accent", truncateToWidth(stagedWithComment, width, "…"));
    }

    if (this.searchQuery) {
      const matchInfo = this.searchMatches.length > 0
        ? `${this.searchMatchIndex + 1}/${this.searchMatches.length}`
        : "0 matches";
      const text = `▏ /${safeText(this.searchQuery)} (${matchInfo})${this.hint("search.next", "next")}${this.hint("search.prev", "prev")}${this.hint("search.cancel", "clear")}`;
      return this.actions.style("accent", truncateToWidth(text, width, "…"));
    }

    const path = active && "file" in active ? active.file?.path : undefined;
    const panX = path && !this.preferences.wrapLines ? this.fileOffset(path, width) : 0;
    const panStr = panX > 0 ? ` [pan +${panX}]` : "";
    const editor = this.keymap["panel.editor"].includes("escape") ? "escape" : this.keymap["panel.editor"][0];
    const direction = [this.keymap["nav.up"][0], this.keymap["nav.down"][0]].map(key => key ? formatKey(key) : "").join("");
    const activate = this.keymap["nav.activate"][0];
    let text = `▏ ${activate ? `${formatKey(activate)}: expand` : "Diff"}${panStr}${this.hint("panel.append", "append")}`;
    if (width >= 60 && direction) text += ` · ${direction}: navigate`;
    if (editor) text += ` · ${formatKey(editor)}: ${this.preferences.maximized && editor === "escape" ? "close" : "editor"}`;
    else text += this.hint("panel.close", "close") || " · Esc: exit";
    if (width >= 75) text += this.hint("panel.toggleDetails", "details");
    text = this.appendFooterHint(text, this.hint("global.toggle", "toggle"), width);
    text = this.appendFooterHint(this.appendFooterHint(text, this.hint("panel.copySelection", "copy"), width), this.hint("panel.copyAll", "copy diff"), width);
    if (this.actions.loadGitStatus) text = this.appendFooterHint(text, this.hint("panel.gitStatus", "git"), width);
    if (this.actions.cycleSource) text = this.appendFooterHint(text, this.hint("panel.cycleSource", "source"), width);
    text = this.appendFooterHint(text, this.hint("panel.help", "help"), width);
    return this.actions.style("muted", truncateToWidth(text, width, "…"));
  }

  private appendFooterHint(text: string, hint: string, width: number): string {
    return visibleWidth(text) + visibleWidth(hint) <= width ? `${text}${hint}` : text;
  }

  /** Map a display row to its logical entry and render the right segment. */
  private displayLine(row: number, width: number): string {
    if (this.showHelp) {
      const item = HELP[row] ?? "";
      const raw = typeof item === "string" ? item : `  ${item.slice(1).map(id => keyLabel(this.keymap, id as ActionId) || "Unbound").join(" · ")}  ${item[0]}`;
      const border = this.actions.style("border", "▏");
      const isSection = raw.length > 0 && !raw.startsWith(" ");
      const styled = isSection ? this.actions.style("accent", this.actions.style("bold", raw)) : this.actions.style("text", raw);
      return truncateToWidth(`${border} ${styled}`, Math.max(0, width), "…");
    }
    const entryIndex = this.entryAtRow(row);
    if (entryIndex < 0) return "";
    const segment = row - (this.rowStart[entryIndex] ?? row);
    if (segment <= 0) return this.entryLine(entryIndex, width);
    const entry = this.diffEntries[entryIndex];
    if (!entry || entry.kind !== "row") return this.entryLine(entryIndex, width);
    return this.continuationLine(entry, segment, width, entryIndex);
  }

  /**
   * Continuation of a wrapped code row: blank line-number gutter, a `│`
   * marker under the +/- sign column, and the next column segment of code.
   */
  private continuationLine(entry: Entry & { kind: "row" }, segment: number, width: number, index: number): string {
    const selected = this.isIndexSelected(index);
    const border = this.actions.style("border", "▏");
    const prefix = `${border}  `;

    let numStr = "";
    if (this.preferences.lineNumbers) {
      numStr = `${this.actions.style("dim", "".padStart(this.numberWidths.get(entry.file.path) ?? 4))} `;
    }
    const markStr = this.actions.style("dim", "│");

    const available = this.codeWidth(entry.file.path, width);
    const { row } = entry;
    const segmentSpan = this.rowWrapSegments(entry, available)[segment]
      ?? { start: segment * available, width: available };
    const codePart = segmentSpan.width > 0
      ? sliceByColumn(safeText(row.text), segmentSpan.start, segmentSpan.width, true) : "";
    let contRole: Role = "text";
    if (row.kind === "added") contRole = "added";
    else if (row.kind === "removed") contRole = "removed";
    const codeStyled = this.actions.style(contRole, codePart);

    const content = `${numStr}${markStr} ${codeStyled}`;
    if (selected) {
      const styledContent = this.actions.style("selectedBg", truncateToWidth(`${content}`, Math.max(0, width - 2), "…"));
      return `${prefix}${styledContent}`;
    }
    return truncateToWidth(`${prefix}${content}`, Math.max(0, width), "…");
  }

  private entryLine(index: number, width: number): string {
    const entry = this.diffEntries[index];
    if (!entry) return "";
    const active = index === this.cursor;
    const selected = this.isIndexSelected(index);
    const border = this.actions.style("border", "▏");
    let cursor = " ";
    if (active) cursor = this.focused ? this.actions.style("accent", ">") : this.actions.style("dim", ">");
    const prefix = `${border}${cursor} `;

    // 1. File Header (Line 1 of 2: Name, chevron, status badge, statistics)
    if (entry.kind === "file_header") {
      const { file } = entry;
      const kind = { created: "A", modified: "M", deleted: "D", renamed: "R" }[file.kind];
      const kindRole = ({ created: "added", modified: "accent", deleted: "removed", renamed: "accent" } as const)[file.kind];
      const chevron = this.expanded.has(file.path) ? "▾" : "▸";
      const parts = file.path.split("/");
      const basename = parts[parts.length - 1] || file.path;

      const gitStatus = this.showGitStatus ? this.gitStatuses.get(file.path) : undefined;
      const gitTag = gitStatus ? this.formatGitStatusTag(gitStatus) : undefined;
      const gitPlain = gitTag ? ` ${gitTag.plain}` : "";
      const gitStyled = gitTag ? ` ${gitTag.styled}` : "";

      let content: string;
      if (file.isBinary && file.binarySummary) {
        const kindStyled = this.actions.style(kindRole, kind);
        const markerPlain = `▏${active ? ">" : " "} `;
        const badgeText = `[${file.binarySummary}]`;
        const suffixPlain = ` ${kind} ${badgeText}${gitPlain}`;
        const avail = Math.max(4, width - visibleWidth(markerPlain) - visibleWidth(chevron) - 2 - visibleWidth(suffixPlain));
        const displayName = truncatePath(safeText(basename), avail);
        const name = this.actions.style("bold", displayName);
        content = `${chevron} ${kindStyled} ${name} ${this.actions.style("dim", badgeText)}${gitStyled}`;
      } else if (file.added !== undefined && file.removed !== undefined) {
        const kindBadge = kind;
        const kindStyled = this.actions.style(kindRole, kindBadge);
        const addStr = this.actions.style("added", `+${file.added}`);
        const sepStr = this.actions.style("dim", " / ");
        const delStr = this.actions.style("removed", `-${file.removed}`);

        const markerPlain = `▏${active ? ">" : " "} `;
        const suffixPlain = ` ${kindBadge} +${file.added} / -${file.removed}${gitPlain}`;
        const avail = Math.max(4, width - visibleWidth(markerPlain) - visibleWidth(chevron) - 2 - visibleWidth(suffixPlain));
        const displayName = truncatePath(safeText(basename), avail);
        const name = this.actions.style("bold", displayName);

        content = `${chevron} ${kindStyled} ${name} ${addStr}${sepStr}${delStr}${gitStyled}`;
      } else {
        const statMsg = "[stats unavailable]";
        const kindBadge = kind;
        const kindStyled = this.actions.style(kindRole, kindBadge);
        const name = this.actions.style("bold", safeText(basename));
        content = `${chevron} ${kindStyled} ${name} ${this.actions.style("dim", statMsg)}${gitStyled}${file.notice ? ` · ${this.actions.style("warning", safeText(localizeNotice(file.notice)))}` : ""}`;
      }
      if (active) {
        const lineContent = `${cursor} ${content}`;
        const styledContent = this.actions.style("selectedBg", truncateToWidth(lineContent, Math.max(0, width - 1), "…"));
        return `${border}${styledContent}`;
      }
      return truncateToWidth(`${prefix}${content}`, Math.max(0, width), "…");
    }

    // 2. File Path (Line 2 of 2: Indented secondary relative path)
    if (entry.kind === "file_path") {
      const { file } = entry;
      const indent = "    ";
      const avail = Math.max(4, width - visibleWidth(prefix) - visibleWidth(indent));
      const parts = file.path.split("/");
      const basename = parts[parts.length - 1] || file.path;

      let displayPath: string;
      if (file.previousPath) {
        const oldParts = file.previousPath.split("/");
        const oldBase = oldParts[oldParts.length - 1] || file.previousPath;
        if (this.preferences.filePaths === "Filename") {
          displayPath = truncateToWidth(safeText(`${oldBase} → ${basename}`), avail, "…");
        } else if (this.preferences.filePaths === "Full") {
          displayPath = truncateToWidth(safeText(`${file.previousPath} → ${file.path}`), avail, "…");
        } else {
          const fullRename = safeText(`${file.previousPath} → ${file.path}`);
          if (visibleWidth(fullRename) <= avail) {
            displayPath = fullRename;
          } else {
            const half = Math.max(4, Math.floor((avail - 3) / 2));
            displayPath = `${truncatePath(safeText(file.previousPath), half)} → ${truncatePath(safeText(file.path), Math.max(4, avail - 3 - half))}`;
          }
        }
      } else if (this.preferences.filePaths === "Filename") {
        displayPath = truncateToWidth(safeText(basename), avail, "…");
      } else if (this.preferences.filePaths === "Full") {
        displayPath = truncateToWidth(safeText(file.path), avail, "…");
      } else {
        displayPath = truncatePath(safeText(file.path), avail);
      }

      const content = `${indent}${this.actions.style("dim", displayPath)}`;
      if (selected) {
        const lineContent = `${cursor} ${content}`;
        const styledContent = this.actions.style("selectedBg", truncateToWidth(lineContent, Math.max(0, width - 1), "…"));
        return `${border}${styledContent}`;
      }
      return truncateToWidth(`${prefix}${content}`, Math.max(0, width), "…");
    }

    if (entry.kind === "section") {
      return truncateToWidth(`${border}  ${this.actions.style("accent", entry.text)}`, width, "…");
    }

    // 3. Notice
    if (entry.kind === "notice") {
      const content = this.actions.style("muted", safeText(entry.text));
      return truncateToWidth(`${prefix}${content}`, Math.max(0, width), "…");
    }

    // 4. Hunk Header
    if (entry.kind === "hunk") {
      const collapsed = this.isHunkCollapsed(entry.file.path, entry.hunkIndex);
      const hunkRows = this.hunkRowCounts.get(`${entry.file.path}\0${entry.hunkIndex}`) ?? 0;
      const hunkText = collapsed
        ? `▸ ${safeText(entry.row.text)} [${hunkRows} ${hunkRows === 1 ? "line" : "lines"} collapsed]`
        : safeText(entry.row.text);
      const content = this.actions.style("muted", hunkText);
      if (selected) {
        const lineContent = `${cursor} ${content}`;
        const styledContent = this.actions.style("selectedBg", truncateToWidth(lineContent, Math.max(0, width - 1), "…"));
        return `${border}${styledContent}`;
      }
      return truncateToWidth(`${prefix}${content}`, Math.max(0, width), "…");
    }

    // 4b. Side-by-Side Row
    if (entry.kind === "sbs_row") {
      const numWidth = this.preferences.lineNumbers ? (this.numberWidths.get(entry.file.path) ?? 4) : 0;
      const innerWidth = Math.max(0, width - 3); // "▏> "
      const divider = " │ ";
      const half = Math.max(1, Math.floor((innerWidth - 3) / 2));
      const rightHalf = Math.max(1, innerWidth - 3 - half);

      const renderCell = (cellRow: DiffRow | undefined, cellWidth: number, side: "old" | "new"): string => {
        if (!cellRow) return " ".repeat(cellWidth);
        const num = side === "old" ? cellRow.oldLine : cellRow.newLine;
        const numPart = numWidth > 0 ? `${this.actions.style("dim", String(num ?? "").padStart(numWidth))} ` : "";
        let mark = " ";
        let role: Role = "text";
        if (cellRow.kind === "removed") { mark = "-"; role = "removed"; }
        else if (cellRow.kind === "added") { mark = "+"; role = "added"; }
        const markPart = role === "text" ? mark : this.actions.style(role, mark);
        const gutterW = (numWidth > 0 ? numWidth + 1 : 0) + 2; // number + space + sign + space
        const codeW = Math.max(0, cellWidth - gutterW);
        const raw = safeText(cellRow.text);
        const codeText = codeW > 0 ? truncateToWidth(raw, codeW, "…") : "";
        const pad = Math.max(0, codeW - visibleWidth(codeText));
        const styledCode = this.actions.style(role, codeText);
        return `${numPart}${markPart} ${styledCode}${" ".repeat(pad)}`;
      };

      const leftCell = renderCell(entry.left, half, "old");
      const rightCell = renderCell(entry.right, rightHalf, "new");
      const content = `${leftCell}${this.actions.style("dim", divider)}${rightCell}`;
      if (selected) {
        const lineContent = `${cursor} ${content}`;
        const styledContent = this.actions.style("selectedBg", truncateToWidth(lineContent, Math.max(0, width - 1), "…"));
        return `${border}${styledContent}`;
      }
      return truncateToWidth(`${prefix}${content}`, Math.max(0, width), "…");
    }

    // 5. Code Row
    const { row } = entry;
    const lineNumber = row.kind === "removed" ? row.oldLine : row.newLine;
    let mark = " ";
    if (row.kind === "added") mark = "+";
    else if (row.kind === "removed") mark = "-";

    let numStr = "";
    if (this.preferences.lineNumbers) {
      numStr = `${this.actions.style("dim", String(lineNumber ?? "").padStart(this.numberWidths.get(entry.file.path) ?? 4))} `;
    }

    let rowRole: Role = "text";
    if (row.kind === "added") rowRole = "added";
    else if (row.kind === "removed") rowRole = "removed";
    const markStr = rowRole === "text" ? mark : this.actions.style(rowRole, mark);

    const rawCode = safeText(entry.row.text);
    const available = this.codeWidth(entry.file.path, width);
    let codePart: string;
    let sep = " ";
    if (this.preferences.wrapLines && available > 0) {
      // Wrapped mode: segment 0 is the head of the row; continuations carry the
      // rest at word boundaries, so pan and overflow markers are disabled.
      const head = this.rowWrapSegments(entry, available)[0] ?? { start: 0, width: available };
      codePart = sliceByColumn(rawCode, head.start, head.width, true);
    } else {
      const panX = this.fileOffset(entry.file.path, width);
      const overflow = visibleWidth(rawCode) > panX + available;
      const textWidth = Math.max(0, available - (overflow ? 1 : 0));
      codePart = sliceByColumn(rawCode, panX, textWidth, true);
      if (overflow && available > 0) {
        codePart = `${codePart}${" ".repeat(Math.max(0, textWidth - visibleWidth(codePart)))}»`;
      }
      sep = panX > 0 && visibleWidth(rawCode) > 0 ? this.actions.style("dim", "«") : " ";
    }
    const codeStyled = this.actions.style(rowRole, codePart);

    const content = `${numStr}${markStr}${sep}${codeStyled}`;
    if (selected) {
      const lineContent = `${cursor} ${content}`;
      const styledContent = this.actions.style("selectedBg", truncateToWidth(lineContent, Math.max(0, width - 1), "…"));
      return `${border}${styledContent}`;
    }
    return truncateToWidth(`${prefix}${content}`, Math.max(0, width), "…");
  }

  override render(width: number): string[] {
    if (width <= 0) return [];
    // Keep the wrapped-row mapping synced to the actual panel width at render
    // time; body.visible() bypasses the scroll content's own render (prepare).
    this.onViewportWidth(width);
    const lines = [...this.heading(width), ...this.body.visible(width), this.footer(width)];
    const verticalBorder = this.actions.style(this.focused ? "accent" : "dim", "▏");
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index] ?? "";
      let prefixEnd = 0;
      while (line.charCodeAt(prefixEnd) === 0x1b && line[prefixEnd + 1] === "[") {
        let j = prefixEnd + 2;
        while (j < line.length && line.charCodeAt(j) < 0x40) j++;
        if (j < line.length) prefixEnd = j + 1;
        else break;
      }
      const rest = line.slice(prefixEnd);
      if (rest.startsWith("▏") || rest.startsWith("│") || rest.startsWith("┃")) {
        lines[index] = `${line.slice(0, prefixEnd)}${verticalBorder}${rest.slice(1)}`;
      }
    }

    return lines;
  }

  private reveal(): void {
    const height = Math.max(1, this.body.viewportHeight || 22);
    const top = this.rowStart[this.cursor] ?? this.cursor;
    const bottom = top + (this.displayRows[this.cursor] ?? 1) - 1;
    if (top < this.body.scrollTop) this.body.scrollTo(top);
    else if (bottom >= this.body.scrollTop + height) this.body.scrollTo(Math.max(top, bottom - height + 1));
  }

  private openCursorInEditor(): void {
    const opener = this.actions.openInEditor;
    if (!opener) {
      this.actions.notify?.("External editor opener is unavailable", "warning");
      return;
    }
    const entry = this.diffEntries[this.cursor];
    const file = entry && "file" in entry ? entry.file : undefined;
    if (!file) {
      this.actions.notify?.("Move cursor to a file or diff line first", "warning");
      return;
    }
    let line: number | undefined;
    if (entry.kind === "row") {
      line = entry.row.newLine ?? entry.row.oldLine;
    } else if (entry.kind === "sbs_row") {
      line = entry.right?.newLine ?? entry.left?.oldLine;
    } else if (entry.kind === "hunk") {
      const match = entry.row.text.match(/\+(\d+)/);
      if (match) line = Number.parseInt(match[1] ?? "", 10);
    }
    const report = (res: boolean | string): void => {
      if (res === true) {
        this.actions.notify?.(`Opened ${file.path}${line ? `:${line}` : ""}`, "info");
      } else {
        this.actions.notify?.(typeof res === "string" && res.trim() ? res : "Could not open file in editor", "warning");
      }
    };
    try {
      const result = opener(file.path, line);
      if (result && typeof (result as Promise<unknown>).then === "function") {
        void (result as Promise<boolean | string>).then(report,
          err => report(err instanceof Error ? err.message : "Could not open file in editor"));
      } else {
        report(result as boolean | string);
      }
    } catch (err) {
      report(err instanceof Error ? err.message : "Could not open file in editor");
    }
  }

  private toggle(): void {
    const entry = this.diffEntries[this.cursor];
    if (!entry) return;
    if (entry.kind === "file_header" || entry.kind === "file_path") {
      const path = entry.file.path;
      const wasExpanded = this.expanded.delete(path);
      if (!wasExpanded) this.expanded.add(path);
      this.rebuild();
      if (wasExpanded) this.cursor = this.fileHeaderIndex(this.view.files.findIndex(file => file.path === path));
      this.normalizeCursor();
      this.reveal();
      return;
    }
    if (entry.kind === "hunk") {
      this.selectHunkAt(this.cursor);
      return;
    }
    if (entry.kind === "row" || entry.kind === "sbs_row") {
      if (this.selectionAnchor === this.cursor && this.selectionFocus === this.cursor) {
        this.clearSelection();
      } else {
        this.selectionAnchor = this.cursor;
        this.selectionFocus = this.cursor;
      }
      this.actions.render();
    }
  }

  private fileHeaderIndex(fileIndex: number): number {
    const file = this.view.files[fileIndex];
    return file ? this.diffEntries.findIndex(entry => entry.kind === "file_header" && entry.file.path === file.path) : -1;
  }

  private normalizeCursor(direction = 1): void {
    this.cursor = Math.max(0, Math.min(this.cursor, this.diffEntries.length - 1));
    if (!this.diffEntries[this.cursor]) this.cursor = 0;
    if (this.diffEntries[this.cursor]?.kind === "section") {
      const adjacent = this.cursor + direction;
      this.cursor = adjacent >= 0 && this.diffEntries[adjacent] ? adjacent : this.cursor - direction;
    }
    const entry = this.diffEntries[this.cursor];
    if (entry?.kind === "file_path") {
      const header = this.fileHeaderIndex(this.view.files.findIndex(file => file.path === entry.file.path));
      if (header >= 0) this.cursor = header;
    }
  }

  private moveCursor(direction: number, skipPaths = true): void {
    let next = this.cursor + direction;
    const skipFilePaths = skipPaths || (this.view.sections?.length ?? 0) > 0;
    while (next >= 0 && next < this.diffEntries.length) {
      const kind = this.diffEntries[next]?.kind;
      if (kind !== "section" && !(skipFilePaths && kind === "file_path")) break;
      next += direction;
    }
    this.cursor = Math.max(0, Math.min(this.diffEntries.length - 1, next));
    this.normalizeCursor(direction);
  }

  private jump(direction: number, kind: "file" | "hunk"): void {
    if (kind === "file") {
      const entry = this.diffEntries[this.cursor];
      const activeFile = entry && "file" in entry ? entry.file : undefined;
      let fileIndex = activeFile ? this.view.files.findIndex(file => file.path === activeFile.path) : -1;
      if (fileIndex < 0) fileIndex = direction > 0 ? -1 : this.view.files.length;
      const target = Math.max(0, Math.min(this.view.files.length - 1, fileIndex + direction));
      const index = this.fileHeaderIndex(target);
      if (index >= 0) this.cursor = index;
      return;
    }
    for (let index = this.cursor + direction; index >= 0 && index < this.diffEntries.length; index += direction) {
      if (this.diffEntries[index]!.kind === "hunk") { this.cursor = index; return; }
    }
  }

  handleInput(data: string): void {
    const action = resolveAction(this.keymap, data, "panel");
    const escape = matchesKey(data, "escape");
    const emergency = escape && !action;
    if (this.showHelp) {
      if (action === "panel.help" || action === "panel.close" || emergency || (action === "panel.editor" && escape)) {
        this.toggleHelp();
      } else if (action === "nav.down") {
        this.body.scrollBy(1);
        this.actions.render();
      } else if (action === "nav.up") {
        this.body.scrollBy(-1);
        this.actions.render();
      } else if (action === "nav.pageDown") {
        this.body.scrollBy(Math.max(1, this.body.viewportHeight - 1));
        this.actions.render();
      } else if (action === "nav.pageUp") {
        this.body.scrollBy(-Math.max(1, this.body.viewportHeight - 1));
        this.actions.render();
      }
      return;
    }

    if (this.searchMode) {
      this.handleSearchInput(data);
      return;
    }

    if (action === "panel.help") { this.toggleHelp(); return; }
    if (action === "panel.search") {
      this.searchMode = true;
      this.searchQuery = "";
      this.searchMatches = [];
      this.searchMatchIndex = -1;
      this.actions.render();
      return;
    }
    if (action === "search.next" && this.searchQuery) { this.jumpSearchMatch(1); return; }
    if (action === "search.prev" && this.searchQuery) { this.jumpSearchMatch(-1); return; }

    if (this.searchQuery && (!action || (action === "panel.editor" && escape)) && resolveAction(this.keymap, data, "search") === "search.cancel") {
      this.searchQuery = "";
      this.searchMatches = [];
      this.searchMatchIndex = -1;
      this.actions.render();
      return;
    }
    if (action === "panel.close" || emergency || (action === "panel.editor" && escape && this.preferences.maximized)) {
      this.actions.close(); return;
    }
    if (action === "panel.editor") { this.actions.editor(); return; }
    if (action === "panel.toggleDetails") { this.showDetails = !this.showDetails; this.rebuild(); this.actions.render(); return; }
    if (action === "panel.inspect") { this.inspecting = !this.inspecting; this.actions.render(); return; }
    if (action === "panel.append") { this.transferContext(); return; }
    if (action === "panel.fix") { this.stageSelection("fix"); return; }
    if (action === "panel.discuss") { this.stageSelection("discuss"); return; }
    if (action === "panel.comment") { this.commentFeedback(); return; }
    if (action === "panel.clearStaged") { this.clearStaged(); return; }
    if (action === "panel.gitStatus") { this.toggleGitStatus(); return; }
    if (action === "panel.cycleSource") { this.actions.cycleSource?.(); return; }
    if (action === "panel.sideBySide") {
      this.preferences = { ...this.preferences, sideBySide: !this.preferences.sideBySide };
      this.rebuild();
      this.invalidate();
      this.actions.render();
      return;
    }
    if (action === "panel.foldHunk") { this.toggleHunkCollapse(); return; }
    if (action === "panel.foldAll") { this.toggleAllHunksInFile(); return; }
    if (action === "panel.openEditor") { this.openCursorInEditor(); return; }
    if (action === "panel.copySelection") { this.copySelection(); return; }
    if (action === "panel.copyAll") { this.copyWholeDiff(); return; }

    if (action === "nav.resizeLeft") {
      this.actions.resize?.(-4);
      return;
    }
    if (action === "nav.resizeRight") {
      this.actions.resize?.(4);
      return;
    }

    if (action === "nav.selectUp" || action === "nav.selectDown") {
      if (this.selectionAnchor === null) this.selectionAnchor = this.cursor;
      this.moveCursor(action === "nav.selectUp" ? -1 : 1, false);
      this.selectionFocus = this.cursor;
      this.reveal();
      this.actions.render();
      return;
    }

    if (action === "nav.activate") this.toggle();
    else if (action === "nav.down") {
      if (this.hasSelection()) this.clearSelection();
      this.moveCursor(1);
    }
    else if (action === "nav.up") {
      if (this.hasSelection()) this.clearSelection();
      this.moveCursor(-1);
    }
    else if (action === "nav.right") { this.panFile(8); return; }
    else if (action === "nav.left") { this.panFile(-8); return; }
    else if (action === "nav.pageDown") {
      if (this.hasSelection()) this.clearSelection();
      // Advance one viewport of display rows, landing on the owning logical entry.
      const rows = Math.max(1, this.body.viewportHeight - 1);
      const target = this.entryAtRow((this.rowStart[this.cursor] ?? this.cursor) + rows);
      this.cursor = target >= 0 ? target : this.diffEntries.length - 1;
    }
    else if (action === "nav.pageUp") {
      if (this.hasSelection()) this.clearSelection();
      const rows = Math.max(1, this.body.viewportHeight - 1);
      const target = this.entryAtRow((this.rowStart[this.cursor] ?? this.cursor) - rows);
      this.cursor = target >= 0 ? target : 0;
    }
    else if (action === "nav.home") {
      if (this.hasSelection()) this.clearSelection();
      const active = this.diffEntries[this.cursor];
      if (active && "file" in active && active.file) this.offsets.delete(active.file.path);
      this.cursor = 0;
    }
    else if (action === "nav.end") {
      if (this.hasSelection()) this.clearSelection();
      this.cursor = this.diffEntries.length - 1;
    }
    else if (action === "nav.nextFile" || action === "nav.prevFile") {
      if (this.hasSelection()) this.clearSelection();
      this.jump(action === "nav.nextFile" ? 1 : -1, "file");
    }
    else if (action === "nav.nextHunk" || action === "nav.prevHunk") {
      if (this.hasSelection()) this.clearSelection();
      this.jump(action === "nav.nextHunk" ? 1 : -1, "hunk");
    }
    else return;

    this.cursor = Math.max(0, Math.min(this.diffEntries.length - 1, this.cursor));
    if (this.diffEntries[this.cursor]?.kind === "section") this.normalizeCursor(action === "nav.pageUp" ? -1 : 1);
    this.reveal();
    this.actions.render();
  }

  /** Route Pi's fullscreen paging/line shortcuts without touching its transcript. */
  scrollBy(lines: number): void {
    if (!Number.isFinite(lines)) return;
    const step = Math.trunc(lines);
    const from = this.cursor;
    this.cursor = Math.max(0, Math.min(this.diffEntries.length - 1, from + step));
    if (this.diffEntries[this.cursor]?.kind === "section") this.normalizeCursor(Math.sign(step) || 1);
    this.body.scrollBy(from === this.cursor ? step : this.displayDelta(from, this.cursor));
    this.reveal();
    this.actions.render();
  }

  override handleMouse(event: TuiMouseEvent): PanelMouseDispatch | undefined {
    const result = {
      handled: true as const,
      target: {
        component: this,
        originX: event.screenX - event.x,
        originY: event.screenY - event.y,
        width: event.width,
        height: event.height,
      },
    };
    if (event.type === "wheel") {
      const delta = event.wheelDelta ?? 0;
      const step = Math.abs(delta) === 1 ? delta * 2 : delta;
      this.body.scrollBy(step);
      return { ...result, render: true };
    }

    // The top border focuses the dock; title rows toggle details.
    if (event.y === 0) return { ...result, focus: true, render: true };
    if (event.y === 1 || event.y === 2) {
      if (event.type === "click" || (event.type === "press" && this.focused)) {
        this.showDetails = !this.showDetails;
        this.rebuild();
      }
      return { ...result, focus: true, render: true };
    }

    // Separator resize drag
    if (event.x === 0 || this.resizingSeparator) {
      if (event.button === "left" && event.type === "press") {
        this.resizingSeparator = true;
        return { ...result, capture: true, render: true };
      }
      if (event.type === "drag" && this.resizingSeparator) {
        // Calculate dock width from screen coordinates
        const totalCols = event.screenX + (event.width - event.x);
        const newDockW = totalCols - event.screenX;
        this.actions.setDockWidth?.(newDockW);
        return { ...result, capture: true, render: true };
      }
      if (event.type === "release") {
        const wasResizing = this.resizingSeparator;
        this.resizingSeparator = false;
        if (wasResizing) {
          this.actions.resizeEnd?.();
        }
        return { ...result, render: true };
      }
    }

    if (event.type === "release") {
      this.isDraggingSelection = false;
      return { ...result, render: false };
    }

    if (event.button !== "left") return;

    // Line click and range dragging (screen rows map back to logical entries)
    if (event.y >= 3 && event.y < event.height - 1) {
      const displayRow = Math.max(0, Math.min(this.rowTotal() - 1, this.body.scrollTop + event.y - 3));
      const mapped = this.entryAtRow(displayRow);
      const targetIndex = Math.max(0, Math.min(this.diffEntries.length - 1, mapped < 0 ? displayRow : mapped));
      if (this.diffEntries[targetIndex]?.kind === "section") {
        this.pressed = false;
        return { ...result, focus: event.type !== "drag", render: false };
      }
      if (event.type === "press") {
        this.pressed = true;
        this.cursor = targetIndex;
        const entry = this.diffEntries[targetIndex];
        if (entry && (entry.kind === "file_header" || entry.kind === "file_path")) {
          this.toggle();
        } else if (entry && entry.kind === "hunk") {
          this.selectHunkAt(targetIndex);
        } else {
          this.selectionAnchor = targetIndex;
          this.selectionFocus = targetIndex;
          this.isDraggingSelection = true;
        }
        return { ...result, capture: true, focus: true, render: true };
      }

      if (event.type === "drag" && this.isDraggingSelection) {
        this.selectionFocus = targetIndex;
        this.cursor = targetIndex;
        this.reveal();
        return { ...result, capture: true, render: true };
      }

      if (event.type === "click") {
        if (this.pressed) {
          this.pressed = false;
          return { ...result, render: false };
        }
        this.cursor = targetIndex;
        this.toggle();
        return { ...result, focus: true, render: true };
      }
    }
    return { ...result, render: false };
  }
}
