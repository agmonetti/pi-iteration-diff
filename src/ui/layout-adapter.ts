import {
  HStack, ScrollView, VStack, TuiAltScreen, isViewportTUI,
  type Component, type StackChild, type TUI, type TuiInputListener, type TuiMouseEvent,
} from "@earendil-works/pi-tui";

// Pi 1.4.0: layoutRoot and getFocusedComponent are not part of the public TUI interface.
interface InspectedTUI {
  layoutRoot?: Component;
  getFocusedComponent(): Component | null;
}

// Pi 1.4.0/1.8.0 fullscreen installs its viewport listener before extensions.
// Let focused diff controls handle customized keyboard input before viewport actions.
export function prioritizeFocusedKeys(tui: TUI, bypass: (data: string) => boolean): (() => void) | undefined {
  const host = tui as TUI & { handleViewportInput?: TuiInputListener };
  const original = host.handleViewportInput;
  if (!isViewportTUI(tui) || typeof original !== "function") return;
  const wrapped: TuiInputListener = data => bypass(data) ? undefined : original.call(host, data);
  host.handleViewportInput = wrapped;
  return () => { if (host.handleViewportInput === wrapped) host.handleViewportInput = original; };
}

export interface DockHandle {
  focusPanel(): void;
  focusEditor(): void;
  close(): void;
  resizeBy(deltaCols: number): void;
  setDockWidth(cols: number): void;
  getDockWidth(): number;
  getDockRatio(): number;
  setDockRatio(ratio: number): void;
  setMaximized(on: boolean): void;
}

export class ResizableDockRoot extends HStack {
  private ratio: number;
  private maximized: boolean;
  /** Live probe installed by mountDock; without it maximized never applies (fail closed). */
  panelFocused: () => boolean = () => false;
  private lastTerminalWidth?: number;

  constructor(children: StackChild[], initialRatio = 0.45, private readonly focusNative?: () => void,
      initialMaximized = false) {
    super(children);
    this.ratio = 0.45;
    this.dockRatio = initialRatio;
    this.maximized = initialMaximized;
    // Pi's layout engine reads stack entries directly (getLayoutNode) and never calls
    // render(), so the dock basis must be refreshed at layout time. The native
    // visibility probe always runs before allocation, making it the authoritative hook.
    // The native column hides only while the panel holds focus in maximized mode,
    // so returning focus to the editor always restores a visible conversation.
    const nativeEntry = this.entries[0];
    if (nativeEntry) nativeEntry.visible = (viewport: { width: number }) => {
      this.updateDockBasis(viewport.width);
      return !this.effectiveMaximized(viewport.width);
    };
  }

  /** Maximized applies only while the dock is visible; narrow terminals keep the native fallback. */
  private effectiveMaximized(width: number): boolean {
    return this.maximized && width >= 90 && this.panelFocused();
  }

  override handleMouse(event: TuiMouseEvent): undefined {
    if (event.type === "press" && event.button === "left" && event.width >= 90 &&
        event.x >= 0 && event.x < event.width - this.getDockWidth(event.width)) {
      this.focusNative?.();
    }
    // Observe only: a dispatch result would capture the press and clear native text selection.
    return undefined;
  }

  get dockRatio(): number { return this.ratio; }
  set dockRatio(value: number) {
    if (Number.isFinite(value)) {
      this.ratio = Math.max(0.3, Math.min(0.6, value));
      if (this.lastTerminalWidth !== undefined) {
        this.updateDockBasis(this.lastTerminalWidth);
      }
    }
  }
  get isMaximized(): boolean { return this.maximized; }
  setMaximized(on: boolean): void {
    if (this.maximized === on) return;
    this.maximized = on;
    if (this.lastTerminalWidth !== undefined) {
      this.updateDockBasis(this.lastTerminalWidth);
    }
  }
  getDockWidth(width: number): number {
    if (this.effectiveMaximized(width)) return width;
    return Math.max(34, Math.min(Math.max(34, width - 46), Math.round(width * this.ratio)));
  }

  updateDockBasis(totalWidth: number): void {
    this.lastTerminalWidth = totalWidth;
    if (this.entries[1]) {
      this.entries[1].basis = this.getDockWidth(totalWidth);
    }
  }

  resizeBy(deltaCols: number, totalWidth: number): void {
    if (this.effectiveMaximized(totalWidth)) return;
    const currentCols = this.getDockWidth(totalWidth);
    const newCols = Math.max(34, Math.min(totalWidth - 46, currentCols + deltaCols));
    this.dockRatio = newCols / Math.max(1, totalWidth);
    this.updateDockBasis(totalWidth);
  }
  setDockWidth(cols: number, totalWidth: number): void {
    if (this.effectiveMaximized(totalWidth)) return;
    const clamped = Math.max(34, Math.min(totalWidth - 46, cols));
    this.dockRatio = clamped / Math.max(1, totalWidth);
    this.updateDockBasis(totalWidth);
  }
  override render(width: number): string[] {
    this.updateDockBasis(width);
    return super.render(width);
  }
}

export function mountDock(tui: TUI, panel: Component, initialRatio = 0.45, initialMaximized = false): DockHandle {
  if (!isViewportTUI(tui) || !("layoutRoot" in tui) ||
      !("getFocusedComponent" in tui) || typeof tui.getFocusedComponent !== "function") {
    throw new Error("El diff requiere Pi fullscreen con layout compatible (probado en 1.4.0)");
  }
  const internal = tui as TUI & InspectedTUI;
  const native = internal.layoutRoot;
  // Match createChatViewport by identity, not only class: never wrap an unknown owner's root.
  if (!(native instanceof VStack) || native.children.length !== 2 ||
      !(native.children[0] instanceof ScrollView) ||
      native.children[0].children[0] !== tui.children[0] ||
      !(native.children[1] instanceof VStack) ||
      native.children[1].children.length !== tui.children.length - 1 ||
      !native.children[1].children.every((child, i) => child === tui.children[i + 1])) {
    throw new Error("Layout desconocido u ocupado; el diff no reemplazó el root");
  }
  const previousFocus = internal.getFocusedComponent();
  const root = new ResizableDockRoot([
    { component: native, basis: 0, grow: 1, shrink: 1, minSize: 46 },
    { component: panel, basis: Math.max(34, Math.min(tui.terminal.columns - 46, Math.round(tui.terminal.columns * initialRatio))), minSize: 34, grow: 0, shrink: 1,
      visible: ({ width }: { width: number }) => {
        if (width < 90 && internal.getFocusedComponent() === panel) tui.setFocus(previousFocus);
        return width >= 90;
      } },
  ], initialRatio, () => {
    if (ownsRoot()) {
      tui.setFocus(previousFocus);
      tui.requestRender();
    }
  }, initialMaximized);
  root.panelFocused = () => internal.getFocusedComponent() === panel;
  root.updateDockBasis(tui.terminal.columns);
  tui.setLayoutRoot(root);
  // Pi 1.4.0 consumes page/line shortcuts before extension input listeners.
  // Route the public fullscreen scroll method by focus, leaving mouse routing
  // (which targets ScrollView directly) and the native transcript unchanged.
  const viewport = tui instanceof TuiAltScreen ? tui : undefined;
  const originalScroll = viewport?.scrollBy;
  const scrollPanel = panel as Component & { scrollBy?: (lines: number) => void };
  const routedScroll = (lines: number): void => {
    if (ownsRoot() && internal.getFocusedComponent() === panel && scrollPanel.scrollBy) {
      scrollPanel.scrollBy(lines);
    } else {
      originalScroll?.call(viewport, lines);
    }
  };
  let closed = false;
  const ownsRoot = (): boolean => !closed && internal.layoutRoot === root;
  if (viewport && scrollPanel.scrollBy) viewport.scrollBy = routedScroll;
  return {
    focusPanel() {
      if (ownsRoot() && tui.terminal.columns >= 90) {
        tui.setFocus(panel);
        tui.requestRender();
      }
    },
    focusEditor() {
      if (ownsRoot()) {
        tui.setFocus(previousFocus);
        tui.requestRender();
      }
    },
    resizeBy(deltaCols: number) {
      if (!ownsRoot()) return;
      root.resizeBy(deltaCols, tui.terminal.columns);
      root.updateDockBasis(tui.terminal.columns);
      root.invalidate();
      tui.requestRender();
    },
    setDockWidth(cols: number) {
      if (!ownsRoot()) return;
      root.setDockWidth(cols, tui.terminal.columns);
      root.updateDockBasis(tui.terminal.columns);
      root.invalidate();
      tui.requestRender();
    },
    getDockRatio() { return root.dockRatio; },
    setDockRatio(ratio) {
      if (!ownsRoot()) return;
      root.dockRatio = ratio;
      root.updateDockBasis(tui.terminal.columns);
      root.invalidate();
      tui.requestRender();
    },
    setMaximized(on) {
      if (!ownsRoot()) return;
      root.setMaximized(on);
      root.updateDockBasis(tui.terminal.columns);
      root.invalidate();
      tui.requestRender();
    },
    getDockWidth() {
      return root.getDockWidth(tui.terminal.columns);
    },
    close() {
      if (viewport?.scrollBy === routedScroll && originalScroll) viewport.scrollBy = originalScroll;
      if (ownsRoot()) {
        tui.setLayoutRoot(native);
        tui.setFocus(previousFocus);
        tui.requestRender(true);
      }
      closed = true;
    },
  };
}
