import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  matchesKey,
  truncateToWidth,
  type Component,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { KeymapMenu, type KeymapSettings } from "./keymap-settings.js";

export interface DiffSettings {
  dockWidth: number;
  lineNumbers: boolean;
  filePaths: "Smart" | "Full" | "Filename";
  collapseFiles: boolean;
  rememberWidth: boolean;
  autoOpen: boolean;
  maximized: boolean;
  wrapLines: boolean;
  sideBySide: boolean;
  collapseHunks: boolean;
  fallbackToCurrent: boolean;
  separateUntracked: boolean;
}
export const SETTINGS_ENTRY = "iteration-diff-settings";
export const SETTINGS_VERSION = 2;
export const DEFAULT_SETTINGS: Readonly<DiffSettings> = {
  dockWidth: 45, lineNumbers: true, filePaths: "Smart", collapseFiles: true,
  rememberWidth: true, autoOpen: false, maximized: false, wrapLines: false,
  sideBySide: false, collapseHunks: false, fallbackToCurrent: false, separateUntracked: false,
};

/** Invalid or future payloads cannot grant automatic-opening consent. */
export function parseSettings(data: unknown): DiffSettings | undefined {
  if (!data || typeof data !== "object") return;
  const d = data as Record<string, unknown>;
  if ((d.version !== 1 && d.version !== SETTINGS_VERSION) ||
      (d.version === SETTINGS_VERSION && typeof d.separateUntracked !== "boolean") ||
      typeof d.dockWidth !== "number" || !Number.isFinite(d.dockWidth) ||
      d.dockWidth < 30 || d.dockWidth > 60 ||
      typeof d.lineNumbers !== "boolean" || typeof d.collapseFiles !== "boolean" ||
      typeof d.rememberWidth !== "boolean" || typeof d.autoOpen !== "boolean" ||
      (d.maximized !== undefined && typeof d.maximized !== "boolean") ||
      (d.wrapLines !== undefined && typeof d.wrapLines !== "boolean") ||
      (d.sideBySide !== undefined && typeof d.sideBySide !== "boolean") ||
      (d.collapseHunks !== undefined && typeof d.collapseHunks !== "boolean") ||
      (d.fallbackToCurrent !== undefined && typeof d.fallbackToCurrent !== "boolean") ||
      typeof d.filePaths !== "string" || !["Smart", "Full", "Filename"].includes(d.filePaths)) return;
  return { dockWidth: d.dockWidth, lineNumbers: d.lineNumbers,
    filePaths: d.filePaths as DiffSettings["filePaths"], collapseFiles: d.collapseFiles,
    rememberWidth: d.rememberWidth, autoOpen: d.autoOpen, maximized: d.maximized ?? false,
    wrapLines: d.wrapLines ?? false, sideBySide: d.sideBySide ?? false,
    collapseHunks: d.collapseHunks ?? false, fallbackToCurrent: d.fallbackToCurrent ?? false,
    separateUntracked: d.version === SETTINGS_VERSION && d.separateUntracked === true };
}

export function restoreSettings(entries: readonly { type: string; customType?: string; data?: unknown }[]): DiffSettings {
  let settings = { ...DEFAULT_SETTINGS };
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === SETTINGS_ENTRY) {
      settings = parseSettings(entry.data) ?? { ...DEFAULT_SETTINGS };
    }
  }
  return settings;
}

export const SETTING_ITEMS = [
  { id: "dockWidth", label: "Dock width" },
  { id: "lineNumbers", label: "Line numbers" },
  { id: "filePaths", label: "File paths" },
  { id: "collapseFiles", label: "Collapse files by default" },
  { id: "rememberWidth", label: "Remember dock width" },
  { id: "autoOpen", label: "Auto-open after iteration" },
  { id: "maximized", label: "Maximized full view" },
  { id: "wrapLines", label: "Wrap long lines" },
  { id: "sideBySide", label: "Side-by-side view" },
  { id: "collapseHunks", label: "Collapse hunks by default" },
  { id: "fallbackToCurrent", label: "Fallback to Current (Git)" },
  { id: "separateUntracked", label: "Separate untracked files" },
] as const;

/** Opt-in per-repository Git-ignored paths; edited outside the menu in Pi's multi-line editor. */
export interface IncludeSettings {
  summary(): string;
  edit(): void;
}

export class DiffSettingsComponent implements Component {
  private settings: DiffSettings;
  private selectedIndex = 0;
  private isEditingDockWidth = false;
  private dockWidthBeforeEdit: number;
  private keymapMenu?: KeymapMenu;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    initialSettings: DiffSettings,
    private readonly onChange: (settings: DiffSettings) => void,
    private readonly onClose: () => void,
    private readonly keymaps?: KeymapSettings,
    private readonly includes?: IncludeSettings,
  ) {
    this.settings = { ...initialSettings };
    this.dockWidthBeforeEdit = initialSettings.dockWidth;
  }

  get capturesKey(): boolean { return this.keymapMenu?.capturesKey ?? false; }
  get isEditing(): boolean { return this.isEditingDockWidth; }
  private get includesIndex(): number { return this.includes ? SETTING_ITEMS.length : -1; }
  private get keymapIndex(): number { return this.keymaps ? SETTING_ITEMS.length + (this.includes ? 1 : 0) : -1; }
  private get rowCount(): number { return SETTING_ITEMS.length + (this.includes ? 1 : 0) + (this.keymaps ? 1 : 0); }
  get currentSelectedIndex(): number { return this.selectedIndex; }
  get currentSettings(): DiffSettings { return { ...this.settings }; }

  invalidate(): void {}

  private visibleItems() {
    const height = this.tui.terminal.rows;
    let header = 0;
    if (height >= 2) header++;
    if (height >= 4) header++;
    const count = Math.min(this.rowCount, Math.max(1, height - header - (height >= 3 ? 1 : 0)));
    const start = Math.max(0, Math.min(this.selectedIndex - Math.floor(count / 2), this.rowCount - count));
    return { header, start, end: start + count };
  }

  render(width: number): string[] {
    const height = this.tui.terminal.rows;
    const divider = () => this.theme.fg("border", "─".repeat(width));
    if (this.keymapMenu) {
      if (height >= 5) return [divider(), ...this.keymapMenu.render(width, height - 1)];
      return this.keymapMenu.render(width, height);
    }
    const lines: string[] = [];
    const maxLabelWidth = 27;
    const { header, start, end } = this.visibleItems();

    if (header === 2) lines.push(divider());
    if (header > 0) lines.push(truncateToWidth(this.theme.fg("accent", this.theme.bold("Diff Settings")), width));

    for (let i = start; i < end; i++) {
      const item = SETTING_ITEMS[i];
      const isSelected = this.selectedIndex === i;
      if (!item && i === this.includesIndex && this.includes) {
        const prefix = isSelected ? this.theme.fg("accent", "→ ") : "  ";
        const labelPadded = "Include ignored paths".padEnd(maxLabelWidth, " ");
        const raw = `${this.includes.summary()}  ›`;
        lines.push(truncateToWidth(`${prefix}${isSelected ? this.theme.fg("accent", labelPadded) : labelPadded}  ${
          isSelected ? this.theme.fg("accent", raw) : this.theme.fg("muted", raw)}`, width));
        continue;
      }
      if (!item) {
        const label = isSelected ? this.theme.fg("accent", "→ Keybindings  ›") : "  Keybindings  ›";
        lines.push(truncateToWidth(label, width));
        continue;
      }
      const prefix = isSelected ? this.theme.fg("accent", "→ ") : "  ";
      const labelPadded = item.label.padEnd(maxLabelWidth, " ");
      const labelStr = isSelected ? this.theme.fg("accent", labelPadded) : labelPadded;

      let valueStr: string;
      if (item.id === "dockWidth") {
        const rounded = Math.round(this.settings.dockWidth);
        if (isSelected && this.isEditingDockWidth) {
          valueStr = this.theme.fg("accent", this.theme.bold(`◀ ${rounded}% ▶`));
        } else {
          const raw = `${rounded}%`;
          valueStr = isSelected ? this.theme.fg("accent", raw) : this.theme.fg("muted", raw);
        }
      } else if (item.id === "lineNumbers") {
        const raw = this.settings.lineNumbers ? "On" : "Off";
        valueStr = isSelected ? this.theme.fg("accent", raw) : this.theme.fg("muted", raw);
      } else if (item.id === "filePaths") {
        const raw = this.settings.filePaths;
        valueStr = isSelected ? this.theme.fg("accent", raw) : this.theme.fg("muted", raw);
      } else if (item.id === "collapseFiles") {
        const raw = this.settings.collapseFiles ? "On" : "Off";
        valueStr = isSelected ? this.theme.fg("accent", raw) : this.theme.fg("muted", raw);
      } else if (item.id === "rememberWidth") {
        const raw = this.settings.rememberWidth ? "On" : "Off";
        valueStr = isSelected ? this.theme.fg("accent", raw) : this.theme.fg("muted", raw);
      } else if (item.id === "maximized") {
        const raw = this.settings.maximized ? "On" : "Off";
        valueStr = isSelected ? this.theme.fg("accent", raw) : this.theme.fg("muted", raw);
      } else if (item.id === "wrapLines") {
        const raw = this.settings.wrapLines ? "On" : "Off";
        valueStr = isSelected ? this.theme.fg("accent", raw) : this.theme.fg("muted", raw);
      } else if (item.id === "sideBySide") {
        const raw = this.settings.sideBySide ? "On" : "Off";
        valueStr = isSelected ? this.theme.fg("accent", raw) : this.theme.fg("muted", raw);
      } else if (item.id === "collapseHunks") {
        const raw = this.settings.collapseHunks ? "On" : "Off";
        valueStr = isSelected ? this.theme.fg("accent", raw) : this.theme.fg("muted", raw);
      } else {
        const raw = this.settings[item.id] ? "On" : "Off";
        valueStr = isSelected ? this.theme.fg("accent", raw) : this.theme.fg("muted", raw);
      }

      lines.push(truncateToWidth(`${prefix}${labelStr}  ${valueStr}`, width));
    }

    if (height < 3) return lines;
    if (this.isEditingDockWidth) {
      lines.push(truncateToWidth(this.theme.fg("dim", "  ←/→: adjust (30%–60%) · Enter: confirm · Esc: cancel"), width));
    } else {
      lines.push(truncateToWidth(this.theme.fg("dim", "  ↑/↓: move · Enter: edit/toggle · Esc: close"), width));
    }

    return lines;
  }

  handleInput(data: string): void {
    if (this.keymapMenu) {
      this.keymapMenu.handleInput(data);
      this.tui.requestRender();
      return;
    }
    const kb = getKeybindings();

    if (this.isEditingDockWidth) {
      if (kb.matches(data, "tui.select.confirm") || matchesKey(data, "enter")) {
        this.isEditingDockWidth = false;
        this.tui.requestRender();
        return;
      }
      if (kb.matches(data, "tui.select.cancel") || matchesKey(data, "escape")) {
        if (this.settings.dockWidth !== this.dockWidthBeforeEdit) {
          this.settings = { ...this.settings, dockWidth: this.dockWidthBeforeEdit };
          this.onChange(this.settings);
        }
        this.isEditingDockWidth = false;
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "left") || data === "h") {
        if (this.settings.dockWidth > 30) {
          const next = Math.max(30, Math.round(this.settings.dockWidth - 1));
          this.settings = { ...this.settings, dockWidth: next };
          this.onChange(this.settings);
          this.tui.requestRender();
        }
        return;
      }
      if (matchesKey(data, "right") || data === "l") {
        if (this.settings.dockWidth < 60) {
          const next = Math.min(60, Math.round(this.settings.dockWidth + 1));
          this.settings = { ...this.settings, dockWidth: next };
          this.onChange(this.settings);
          this.tui.requestRender();
        }
        return;
      }
      return;
    }

    // Outside edit mode
    if (kb.matches(data, "tui.select.cancel") || matchesKey(data, "escape")) {
      this.onClose();
      return;
    }

    if (kb.matches(data, "tui.select.up") || matchesKey(data, "up") || data === "k") {
      this.selectedIndex = this.selectedIndex === 0 ? this.rowCount - 1 : this.selectedIndex - 1;
      this.tui.requestRender();
      return;
    }

    if (kb.matches(data, "tui.select.down") || matchesKey(data, "down") || data === "j") {
      this.selectedIndex = this.selectedIndex === this.rowCount - 1 ? 0 : this.selectedIndex + 1;
      this.tui.requestRender();
      return;
    }

    if (kb.matches(data, "tui.select.confirm") || matchesKey(data, "enter") || data === " ") {
      if (this.includes && this.selectedIndex === this.includesIndex) {
        this.includes.edit();
        return;
      }
      if (this.keymaps && this.selectedIndex === this.keymapIndex) {
        this.keymapMenu = new KeymapMenu(this.keymaps, () => { this.keymapMenu = undefined; }, this.theme);
        this.tui.requestRender();
        return;
      }
      if (this.selectedIndex === 0) {
        this.isEditingDockWidth = true;
        this.dockWidthBeforeEdit = this.settings.dockWidth;
        this.tui.requestRender();
        return;
      }
      if (this.selectedIndex === 1) {
        this.settings = { ...this.settings, lineNumbers: !this.settings.lineNumbers };
        this.onChange(this.settings);
        this.tui.requestRender();
        return;
      }
      if (this.selectedIndex === 2) {
        const modes: DiffSettings["filePaths"][] = ["Smart", "Full", "Filename"];
        const nextIdx = (modes.indexOf(this.settings.filePaths) + 1) % modes.length;
        this.settings = { ...this.settings, filePaths: modes[nextIdx]! };
        this.onChange(this.settings);
        this.tui.requestRender();
        return;
      }
      if (this.selectedIndex === 3) {
        this.settings = { ...this.settings, collapseFiles: !this.settings.collapseFiles };
        this.onChange(this.settings);
        this.tui.requestRender();
        return;
      }
      if (this.selectedIndex === 4) {
        this.settings = { ...this.settings, rememberWidth: !this.settings.rememberWidth };
        this.onChange(this.settings);
        this.tui.requestRender();
        return;
      }
      if (this.selectedIndex === 5) {
        this.settings = { ...this.settings, autoOpen: !this.settings.autoOpen };
        this.onChange(this.settings);
        this.tui.requestRender();
        return;
      }
      if (this.selectedIndex === 6) {
        this.settings = { ...this.settings, maximized: !this.settings.maximized };
        this.onChange(this.settings);
        this.tui.requestRender();
        return;
      }
      if (this.selectedIndex === 7) {
        this.settings = { ...this.settings, wrapLines: !this.settings.wrapLines };
        this.onChange(this.settings);
        this.tui.requestRender();
        return;
      }
      if (this.selectedIndex === 8) {
        this.settings = { ...this.settings, sideBySide: !this.settings.sideBySide };
        this.onChange(this.settings);
        this.tui.requestRender();
        return;
      }
      if (this.selectedIndex === 9) {
        this.settings = { ...this.settings, collapseHunks: !this.settings.collapseHunks };
        this.onChange(this.settings);
        this.tui.requestRender();
        return;
      }
      this.toggleBoolean();
      return;
    }

    // Left / right arrows for non-dockWidth items
    if (matchesKey(data, "left") || matchesKey(data, "right")) {
      const isRight = matchesKey(data, "right");
      if (this.selectedIndex === 1) {
        this.settings = { ...this.settings, lineNumbers: !this.settings.lineNumbers };
        this.onChange(this.settings);
        this.tui.requestRender();
        return;
      }
      if (this.selectedIndex === 2) {
        const modes: DiffSettings["filePaths"][] = ["Smart", "Full", "Filename"];
        const currentIdx = modes.indexOf(this.settings.filePaths);
        const nextIdx = (currentIdx + (isRight ? 1 : -1) + modes.length) % modes.length;
        this.settings = { ...this.settings, filePaths: modes[nextIdx]! };
        this.onChange(this.settings);
        this.tui.requestRender();
        return;
      }
      if (this.selectedIndex === 3) {
        this.settings = { ...this.settings, collapseFiles: !this.settings.collapseFiles };
        this.onChange(this.settings);
        this.tui.requestRender();
        return;
      }
      if (this.selectedIndex === 4) {
        this.settings = { ...this.settings, rememberWidth: !this.settings.rememberWidth };
        this.onChange(this.settings);
        this.tui.requestRender();
        return;
      }
      if (this.selectedIndex === 5) {
        this.settings = { ...this.settings, autoOpen: !this.settings.autoOpen };
        this.onChange(this.settings);
        this.tui.requestRender();
        return;
      }
      if (this.selectedIndex === 6) {
        this.settings = { ...this.settings, maximized: !this.settings.maximized };
        this.onChange(this.settings);
        this.tui.requestRender();
        return;
      }
      if (this.selectedIndex === 7) {
        this.settings = { ...this.settings, wrapLines: !this.settings.wrapLines };
        this.onChange(this.settings);
        this.tui.requestRender();
        return;
      }
      if (this.selectedIndex === 8) {
        this.settings = { ...this.settings, sideBySide: !this.settings.sideBySide };
        this.onChange(this.settings);
        this.tui.requestRender();
        return;
      }
      if (this.selectedIndex === 9) {
        this.settings = { ...this.settings, collapseHunks: !this.settings.collapseHunks };
        this.onChange(this.settings);
        this.tui.requestRender();
        return;
      }
      this.toggleBoolean();
    }
  }

  private toggleBoolean(): void {
    const id = SETTING_ITEMS[this.selectedIndex]?.id;
    if (!id || id === "dockWidth" || id === "filePaths") return;
    this.settings = { ...this.settings, [id]: !this.settings[id] };
    this.onChange(this.settings);
    this.tui.requestRender();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.keymapMenu) return { handled: true };
    if (event.type === "click" && event.button === "left") {
      const { header, start, end } = this.visibleItems();
      const itemIndex = start + event.y - header;
      if (itemIndex >= start && itemIndex < end) {
        if (this.isEditingDockWidth && itemIndex !== 0) {
          this.isEditingDockWidth = false;
        }
        this.selectedIndex = itemIndex;
        if (itemIndex === 0) {
          this.isEditingDockWidth = !this.isEditingDockWidth;
          if (this.isEditingDockWidth) {
            this.dockWidthBeforeEdit = this.settings.dockWidth;
          }
        } else {
          this.handleInput(" ");
        }
        this.tui.requestRender();
        return { handled: true };
      }
    }
    return undefined;
  }
}

export async function showDiffSettings(
  ctx: ExtensionContext,
  settings: DiffSettings,
  change: (settings: DiffSettings) => void,
  keymaps?: KeymapSettings,
  includesSummary?: () => string,
): Promise<"edit-includes" | undefined> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("Diff settings require Pi TUI", "warning");
    return undefined;
  }
  let result: "edit-includes" | undefined;
  // Bottom-align across the viewport so transcript lines aren't cut around the menu.
  await ctx.ui.custom<void>((tui, theme, _keys, done) => {
    const includes = includesSummary ? { summary: includesSummary, edit: () => { result = "edit-includes"; done(); } } : undefined;
    return new DiffSettingsComponent(tui, theme, settings, change, () => done(), keymaps, includes);
  }, { overlay: true, overlayOptions: { width: "100%", anchor: "bottom-center" } });
  return result;
}
