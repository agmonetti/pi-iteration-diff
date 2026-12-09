import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey, parseKey, type Component } from "@earendil-works/pi-tui";
import { GLOBAL_ACTIONS, formatKey, piKeyConflict, resolveAction, type Keymap } from "./keymap.js";
import { prioritizeFocusedKeys } from "./layout-adapter.js";

const PROBE_WIDGET = "iteration-diff-shortcut-probe";

// Pi 1.4.0/1.8.0: delegate real presses to Pi's shortcut dispatcher, never shadow
// another extension or invoke its handler to discover conflicts at startup.
type ShortcutEditor = Component & { onExtensionShortcut?: (data: string) => boolean };
type GlobalAction = typeof GLOBAL_ACTIONS[number];

export function bindDiffShortcuts(
  ctx: ExtensionContext,
  keymap: Keymap,
  getPanel: () => Component | undefined,
  keyOwner: (focus: Component, data: string) => "capture" | "panel" | undefined,
  actions: Record<GlobalAction, () => Promise<void>>,
): { rememberEditor(): void; dispose(): void } | undefined {
  if (ctx.mode !== "tui" || typeof ctx.ui.onTerminalInput !== "function") return;
  let focused: (() => Component | null) | undefined;
  let restoreViewport: (() => void) | undefined;
  ctx.ui.setWidget(PROBE_WIDGET, tui => {
    if ("getFocusedComponent" in tui && typeof tui.getFocusedComponent === "function") {
      const readFocus = tui.getFocusedComponent;
      focused = () => readFocus.call(tui) as Component | null;
      restoreViewport = prioritizeFocusedKeys(tui, data => {
        const focus = focused?.();
        return Boolean(focus && parseKey(data) && keyOwner(focus, data));
      });
    }
    return { render: () => [], invalidate() {} };
  });
  ctx.ui.setWidget(PROBE_WIDGET, undefined);
  const report = (reason: string): void => ctx.ui.notify(`${reason}; use /diff or an available diff shortcut`, "warning");
  if (!focused) { report("Could not verify diff keyboard routing"); return; }
  const readFocus = focused;
  let editor: ShortcutEditor | undefined;
  const rememberEditor = (): void => {
    const focus = readFocus();
    if (focus && "onExtensionShortcut" in focus &&
        (focus.onExtensionShortcut === undefined || typeof focus.onExtensionShortcut === "function")) editor = focus as ShortcutEditor;
  };
  rememberEditor();
  const reported = new Set<string>();
  const once = (message: string): void => {
    if (!reported.has(message)) { reported.add(message); report(message); }
  };
  for (const id of GLOBAL_ACTIONS) for (const key of keymap[id]) {
    const binding = piKeyConflict([key]);
    if (binding) once(`${formatKey(key)} is bound to a Pi action (${binding})`);
  }
  const unsubscribe = ctx.ui.onTerminalInput(data => {
    if (isKeyRelease(data)) return;
    const focus = readFocus();
    if (focus && keyOwner(focus, data) === "capture") {
      focus.handleInput?.(data);
      return { consume: true };
    }
    const action = resolveAction(keymap, data, "global") as GlobalAction | undefined;
    if (!action) return;
    const key = keymap[action].find(candidate => matchesKey(data, candidate));
    if (!key) return;
    const label = formatKey(key);
    rememberEditor();
    if (!focus || (focus !== editor && focus !== getPanel())) return;
    const binding = piKeyConflict([key]);
    if (binding) { once(`${label} is bound to a Pi action (${binding})`); return; }
    if (!editor) { once("Could not verify diff keyboard routing"); return; }
    try {
      if (editor.onExtensionShortcut?.(data)) {
        once(`${label} is occupied by another extension`);
        return { consume: true };
      }
    } catch {
      once(`An existing shortcut handler failed for ${label}`);
      return { consume: true };
    }
    if (!isKeyRepeat(data)) void actions[action]().catch(() => report(`Could not perform ${action}`));
    return { consume: true };
  });
  return { rememberEditor, dispose() { unsubscribe(); restoreViewport?.(); } };
}
