import { getKeybindings, Key, matchesKey, type KeyId } from "@earendil-works/pi-tui";

export const DEFAULT_KEYMAP = {
  "global.open": ["f6"], "global.toggle": ["f7"],
  "panel.close": ["q"], "panel.editor": ["tab", "escape"], "panel.help": ["shift+h", "f1"],
  "panel.search": ["/"], "search.next": ["n"], "search.prev": ["shift+n"],
  "search.cancel": ["escape"], "search.confirm": ["enter"], "search.backspace": ["backspace"],
  "panel.toggleDetails": ["d"], "panel.inspect": ["i"], "panel.append": ["a"],
  "panel.fix": ["f"], "panel.discuss": ["?"], "panel.comment": ["m"], "panel.clearStaged": ["shift+x"],
  "panel.gitStatus": ["g"], "panel.cycleSource": ["s"], "panel.sideBySide": ["v"],
  "panel.foldHunk": ["z"], "panel.foldAll": ["shift+z"], "panel.openEditor": ["o"],
  "panel.copySelection": ["c"], "panel.copyAll": ["shift+c"],
  "nav.up": ["up"], "nav.down": ["down"], "nav.pageUp": ["pageUp"], "nav.pageDown": ["pageDown"],
  "nav.left": ["left", "h"], "nav.right": ["right", "l"], "nav.home": ["home", "0"], "nav.end": ["end"],
  "nav.selectUp": ["shift+up"], "nav.selectDown": ["shift+down"], "nav.prevFile": ["["], "nav.nextFile": ["]"],
  "nav.prevHunk": ["{"], "nav.nextHunk": ["}"],
  "nav.resizeLeft": ["ctrl+left", "<", ","], "nav.resizeRight": ["ctrl+right", ">", "."], "nav.activate": ["enter"],
} as const satisfies Record<string, readonly KeyId[]>;

export type ActionId = keyof typeof DEFAULT_KEYMAP;
export type Keymap = Readonly<Record<ActionId, readonly KeyId[]>>;
export type KeyOverrides = Partial<Keymap>;
export const ACTIONS = Object.keys(DEFAULT_KEYMAP) as ActionId[];
const SEARCH_INPUT: readonly ActionId[] = ["search.cancel", "search.confirm", "search.backspace"];
export const GLOBAL_ACTIONS = ["global.open", "global.toggle"] as const;
const PANEL_ACTIONS = ACTIONS.filter(id => !id.startsWith("global.") && !SEARCH_INPUT.includes(id));
const MODIFIERS = ["ctrl", "alt", "shift", "super"];
const BASES = new Map(Object.values(Key).filter(k => typeof k === "string").map(k => [k.toLowerCase(), k]));
const UNSHIFTED = "`1234567890-=[]\\;',./";
const SHIFTED = '~!@#$%^&*()_+{}|:"<>?';
const CONTROL_ALIAS: Readonly<Record<string, string>> = { "ctrl+[": "escape", "ctrl+i": "tab", "ctrl+m": "enter", "ctrl+h": "backspace" };
const RESERVED = new Set(["ctrl+c", "ctrl+d", "ctrl+z", "ctrl+\\", "ctrl+shift+d", "ctrl+s", "ctrl+q"]);

export function canonicalKey(value: string): KeyId | undefined {
  if (value.length === 0 || value.length > 40) return;
  if (/^[A-Z]$/.test(value)) return `shift+${value.toLowerCase()}` as KeyId;
  const token = value.toLowerCase();
  const parts = (token.endsWith("++") ? token.slice(0, -1).split("+").slice(0, -1).concat("+")
    : token === "+" ? [token] : token.split("+"));
  const base = parts.pop()!;
  if (new Set(parts).size !== parts.length || parts.some(part => !MODIFIERS.includes(part))) return;
  const name = base === "esc" ? "escape" : base === "return" ? "enter" : BASES.get(base) ?? (/^[a-z0-9]$/.test(base) ? base : undefined);
  if (!name) return;
  return [...MODIFIERS.filter(mod => parts.includes(mod)), name].join("+") as KeyId;
}

function signature(key: KeyId): string {
  const base = key.slice(6);
  const index = key.startsWith("shift+") && base.length === 1 ? UNSHIFTED.indexOf(base) : -1;
  return CONTROL_ALIAS[key] ?? (index >= 0 ? SHIFTED[index]! : key);
}

export function resolveKeymap(overrides: KeyOverrides): Keymap { return { ...DEFAULT_KEYMAP, ...overrides }; }

export function keymapError(overrides: KeyOverrides): string | undefined {
  const map = resolveKeymap(overrides);
  for (const context of [[...GLOBAL_ACTIONS, ...PANEL_ACTIONS], [...GLOBAL_ACTIONS, ...SEARCH_INPUT]]) {
    const assigned = new Map<string, ActionId>();
    for (const id of context) for (const key of map[id]) {
      const sig = signature(key);
      if (RESERVED.has(sig)) return `${formatKey(key)} is reserved by Pi or the terminal (${id}).`;
      if (sig === "escape" && id !== "panel.close" && id !== "panel.editor" && id !== "search.cancel") {
        return "Escape is reserved as a safe exit from the diff and search.";
      }
      if (id.startsWith("global.") && !/(?:^|\+)f(?:[1-9]|1[0-2])$|(?:^|\+)(?:ctrl|alt|super)\+/.test(sig)) {
        return `${id} requires a function key or Ctrl/Alt/Super combination to protect the editor.`;
      }
      const other = assigned.get(sig);
      if (other) return `${formatKey(key)} conflicts: ${other} and ${id}.`;
      assigned.set(sig, id);
    }
  }
}

export function parseKeymap(value: unknown): { overrides: KeyOverrides; warnings: string[]; error?: string } {
  const overrides: Partial<Record<ActionId, readonly KeyId[]>> = {};
  const warnings: string[] = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return { overrides: {}, warnings, error: "Expected a keybindings object." };
  for (const [name, raw] of Object.entries(value)) {
    if (!Object.hasOwn(DEFAULT_KEYMAP, name)) { warnings.push(`Ignored unknown diff action ${JSON.stringify(name).slice(0, 80)}.`); continue; }
    const keys: KeyId[] = [];
    if (raw !== null) {
      if (!Array.isArray(raw) || raw.length > 8) return { overrides: {}, warnings, error: `${name}: expected null or an array of at most eight keys.` };
      for (const value of raw) {
        const key = typeof value === "string" ? canonicalKey(value) : undefined;
        if (!key) return { overrides: {}, warnings, error: `${name}: invalid key identifier.` };
        keys.push(key);
      }
    }
    overrides[name as ActionId] = keys;
  }
  const error = keymapError(overrides);
  return error ? { overrides: {}, warnings, error } : { overrides, warnings };
}

export function resolveAction(map: Keymap, data: string, context: "global" | "panel" | "search"): ActionId | undefined {
  const actions = context === "global" ? GLOBAL_ACTIONS : context === "search" ? SEARCH_INPUT : PANEL_ACTIONS;
  return actions.find(id => map[id].some(key => matchesKey(data, key)));
}

export function formatKey(key: KeyId): string {
  const short: Partial<Record<KeyId, string>> = { escape: "Esc", up: "↑", down: "↓", left: "←", right: "→" };
  if (short[key]) return short[key]!;
  if (key.length === 1) return key;
  if (/^shift\+[a-z]$/.test(key)) return key.slice(-1).toUpperCase();
  return key.replace(/(?:^|\+)([a-z])/g, (_, start: string, offset: number) => `${offset ? "+" : ""}${start.toUpperCase()}`);
}

export function keyLabel(map: Keymap, id: ActionId): string {
  return map[id].map(formatKey).join(" / ");
}

export function piKeyConflict(keys: readonly KeyId[], prefix = ""): string | undefined {
  const signatures = keys.map(signature);
  return Object.entries(getKeybindings().getResolvedBindings()).find(([id, bound]) => id.startsWith(prefix) &&
    (Array.isArray(bound) ? bound : [bound]).some(value => typeof value === "string" &&
      signatures.includes(signature(canonicalKey(value) ?? value as KeyId))))?.[0];
}
