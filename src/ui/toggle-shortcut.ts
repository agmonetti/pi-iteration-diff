import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, isKeyRelease, isKeyRepeat, matchesKey, type Component } from "@earendil-works/pi-tui";

const KEY = "f7";
const PROBE_WIDGET = "iteration-diff-shortcut-probe";

// Pi 1.4.0 and 1.8.0: the native CustomEditor owns extension shortcut dispatch.
// Pi exposes no read-only extension shortcut registry. Delegate only a real keypress,
// never register over an existing binding or call another handler to probe at startup.
type ShortcutEditor = Component & { onExtensionShortcut?: (data: string) => boolean };

export function bindDiffToggle(
  ctx: ExtensionContext,
  getPanel: () => Component | undefined,
  toggle: () => Promise<void>,
): { rememberEditor(): void; dispose(): void } | undefined {
  if (ctx.mode !== "tui" || typeof ctx.ui.onTerminalInput !== "function") return;
  let focused: (() => Component | null | undefined) | undefined;
  ctx.ui.setWidget(PROBE_WIDGET, tui => {
    if ("getFocusedComponent" in tui && typeof tui.getFocusedComponent === "function") {
      const readFocus = tui.getFocusedComponent;
      focused = () => readFocus.call(tui) as Component | null;
    }
    return { render: () => [], invalidate() {} };
  });
  ctx.ui.setWidget(PROBE_WIDGET, undefined);
  const fallback = (reason: string): void => {
    ctx.ui.notify(`${reason}; use /diff or F6 to open the diff`, "warning");
  };
  if (!focused) { fallback("Could not verify F7 keyboard routing"); return; }
  const readFocus = focused;
  let editor: ShortcutEditor | undefined;
  const rememberEditor = (): void => {
    const component = readFocus();
    if (component && "onExtensionShortcut" in component &&
        (component.onExtensionShortcut === undefined || typeof component.onExtensionShortcut === "function")) {
      editor = component as ShortcutEditor;
    }
  };
  rememberEditor();
  let reported = false;
  const reportOccupied = (reason: string): void => {
    if (reported) return;
    reported = true;
    fallback(reason);
  };
  const piOwnsKey = (): boolean => Object.values(getKeybindings().getResolvedBindings()).some(keys =>
    (Array.isArray(keys) ? keys : [keys]).some(key => typeof key === "string" && key.toLowerCase() === KEY));
  if (piOwnsKey()) reportOccupied("F7 is bound to a Pi action");
  const dispose = ctx.ui.onTerminalInput(data => {
    if (!matchesKey(data, KEY) || isKeyRelease(data)) return;
    if (piOwnsKey()) { reportOccupied("F7 is bound to a Pi action"); return; }
    rememberEditor();
    const focus = readFocus();
    if (!focus || (focus !== editor && focus !== getPanel())) return;
    if (!editor) { reportOccupied("Could not verify F7 keyboard routing"); return; }
    // Let Pi's registered extension handler take precedence, if it owns this press.
    try {
      if (editor.onExtensionShortcut?.(data)) {
        reportOccupied("F7 is occupied by another extension");
        return { consume: true };
      }
    } catch {
      reportOccupied("An existing F7 handler failed");
      return { consume: true };
    }
    if (!isKeyRepeat(data)) void toggle().catch(() => fallback("Could not toggle the diff with F7"));
    return { consume: true };
  });
  return { rememberEditor, dispose };
}
