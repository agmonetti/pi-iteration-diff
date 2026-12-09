import type { Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, isKeyRelease, matchesKey, parseKey, truncateToWidth } from "@earendil-works/pi-tui";
import { ACTIONS, canonicalKey, keyLabel, keymapError, piKeyConflict, resolveKeymap, type ActionId, type KeyOverrides } from "./keymap.js";

export interface KeymapSettings {
  current(): KeyOverrides;
  save(overrides: KeyOverrides): void;
}

export class KeymapMenu {
  private row = 0;
  private mode: "replace" | "add" | "reset" | undefined;
  private message = "";

  constructor(private readonly settings: KeymapSettings, private readonly back: () => void,
    private readonly theme: Pick<Theme, "fg">) {}

  get capturesKey(): boolean { return this.mode === "replace" || this.mode === "add"; }

  render(width: number, height: number): string[] {
    const overrides = this.settings.current();
    const map = resolveKeymap(overrides);
    const rows = [...ACTIONS.map(id => `${id}: ${keyLabel(map, id) || "Unbound"}${overrides[id] === undefined ? " (Default)" : ""}`),
      "Reset all keybindings"];
    const count = Math.max(1, height - 3);
    const start = Math.max(0, Math.min(this.row - Math.floor(count / 2), rows.length - count));
    const key = (name: string): string => this.theme.fg("accent", name);
    const footer = this.mode === "reset" ? `Reset all? ${key("Enter")}: confirm · ${key("Esc")}: cancel` : this.capturesKey
      ? `Press a key · ${key("Esc")}: cancel · ${key("Backspace")}: reset`
      : `${key("Enter")}: replace · ${key("+")}: add · ${key("-")}: unbind · ${key("Delete")}: reset · ${key("Esc")}: back`;
    const lines = rows.slice(start, start + count).map((line, index) => `${index + start === this.row ? "→" : " "} ${line}`);
    if (height >= 2) lines.unshift("Diff Settings / Keybindings");
    if (height >= 3) lines.push(footer);
    if (height >= 4) lines.push(this.message || "Global shortcuts take effect after /reload.");
    return lines.map(line => truncateToWidth(line, width));
  }

  private save(next: KeyOverrides, id?: ActionId): void {
    const error = keymapError(next);
    if (error) { this.message = error; return; }
    const keys = id ? next[id] : undefined;
    const global = id?.startsWith("global.");
    const conflict = keys && piKeyConflict(keys, global ? "" : "tui.select.");
    if (conflict && global) { this.message = `Binding conflicts with Pi action ${conflict}.`; return; }
    try { this.settings.save(next); }
    catch (error) { this.message = error instanceof Error ? error.message : "Could not save keybindings."; return; }
    this.mode = undefined;
    const notices = ["Saved."];
    if (!id || global) notices.push("Global shortcuts apply after /reload.");
    if (conflict) notices.push(`Also used by Pi's ${conflict} in dialogs.`);
    if (keys?.some(key => /(?:^|\+)(?:alt|super)\+|\+f\d+$/.test(key))) notices.push("Some terminals intercept or cannot report this key.");
    this.message = notices.join(" ");
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;
    const kb = getKeybindings();
    const id = ACTIONS[this.row];
    const overrides = this.settings.current();
    const escape = matchesKey(data, "escape");
    const reset = (): void => {
      if (!id) return;
      const next = { ...overrides };
      delete next[id];
      this.save(next, id);
    };
    if (this.capturesKey && id) {
      if (escape) { this.mode = undefined; this.message = ""; return; }
      if (matchesKey(data, "backspace")) { reset(); return; }
      const key = canonicalKey(parseKey(data) ?? "");
      if (!key) { this.message = "Key not recognized. Try a single key or modifier combination."; return; }
      const keys = this.mode === "add" ? [...resolveKeymap(overrides)[id], key] : [key];
      if (keys.length > 8) { this.message = "An action can have at most eight keys."; return; }
      this.save({ ...overrides, [id]: keys }, id);
      return;
    }
    const confirm = kb.matches(data, "tui.select.confirm");
    const cancel = escape || kb.matches(data, "tui.select.cancel");
    if (this.mode === "reset") {
      if (cancel) { this.mode = undefined; this.message = ""; }
      else if (confirm) this.save({});
      return;
    }
    this.message = "";
    if (cancel) this.back();
    else if (kb.matches(data, "tui.select.up")) this.row = (this.row + ACTIONS.length) % (ACTIONS.length + 1);
    else if (kb.matches(data, "tui.select.down")) this.row = (this.row + 1) % (ACTIONS.length + 1);
    else if (kb.matches(data, "tui.select.pageUp")) this.row = Math.max(0, this.row - 10);
    else if (kb.matches(data, "tui.select.pageDown")) this.row = Math.min(ACTIONS.length, this.row + 10);
    else if (confirm) this.mode = id ? "replace" : "reset";
    else if (id && matchesKey(data, "+")) this.mode = "add";
    else if (id && matchesKey(data, "-")) this.save({ ...overrides, [id]: [] }, id);
    else if (id && matchesKey(data, "delete")) reset();
  }
}
