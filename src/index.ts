import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { mountDock, type DockHandle } from "./ui/layout-adapter.js";
import { DiffPanel, type Actions, type Role } from "./ui/diff-panel.js";
import { createClipboardWriter } from "./ui/clipboard.js";
import { bindDiffShortcuts } from "./ui/toggle-shortcut.js";
import { loadKeymap, saveKeymap, KEYMAP_FILE } from "./ui/keymap-store.js";
import { DEFAULT_KEYMAP, GLOBAL_ACTIONS, keyLabel, keymapError, piKeyConflict, resolveKeymap, type KeyOverrides, type Keymap } from "./ui/keymap.js";
import { openInExternalEditor, type EditorTui } from "./ui/editor-opener.js";
import { createCurrentGitView, createHistoryWindowView, createIterationView, separateUntrackedFiles, type IterationView } from "./diffs/iteration-diff.js";
import { registerCaptureLifecycle } from "./lifecycle/pi-lifecycle.js";
import { captureWorkspacePaths, workspaceRoot } from "./snapshots/capture.js";
import { captureCurrentGitDiff, classifyDiffPaths, getGitFileStatuses } from "./snapshots/git-ops.js";
import { DEFAULT_SETTINGS, SETTINGS_ENTRY, SETTINGS_VERSION, DiffSettingsComponent, restoreSettings, showDiffSettings } from "./ui/diff-settings.js";
import { loadDockWidth, saveDockWidth, type SavedDockWidth } from "./ui/dock-width-store.js";
import { INCLUDE_FILE, loadIncludes, parseIncludeText, saveIncludes, type IncludeMap } from "./ui/include-store.js";

/** Silent capture; the native conversation/editor are never replaced. */
export default function iterationDiff(pi: ExtensionAPI): void {
  // Opt-in per-repository ignored paths, resolved at each capture: a list changed
  // mid-request yields unknown endpoints (partial) for those paths, never false creations.
  let includes: IncludeMap = {};
  const includedFor = (root: string | undefined): readonly string[] => (root ? includes[root] ?? [] : []);
  const capture = registerCaptureLifecycle(pi, root => ({ includeIgnored: includedFor(root) }));
  let dock: DockHandle | undefined;
  let panel: DiffPanel | undefined;
  let modalOpen = false;
  let closeModal: (() => void) | undefined;
  let shortcuts: ReturnType<typeof bindDiffShortcuts>;
  let keyOverrides: KeyOverrides = {};
  let sessionKeys: Keymap = DEFAULT_KEYMAP;
  let panelKeys: Keymap = DEFAULT_KEYMAP;
  const updatePanelKeys = (): void => {
    panelKeys = { ...resolveKeymap(keyOverrides), "global.open": sessionKeys["global.open"],
      "global.toggle": sessionKeys["global.toggle"] };
    panel?.setKeymap(panelKeys);
  };
  let settings = { ...DEFAULT_SETTINGS };
  let savedWidth: SavedDockWidth | undefined;
  let owner: ExtensionContext | undefined;
  let closedWindow: string | undefined;
  let attemptedWindow: string | undefined;
  let settingsGeneration = 0;
  const windowKey = (): string | undefined => {
    const state = capture.state;
    const id = state.state === "capturing" ? state.id : state.window?.id;
    return id ? JSON.stringify(id) : undefined;
  };
  const persist = (ctx = owner): void => {
    try { pi.appendEntry(SETTINGS_ENTRY, { version: SETTINGS_VERSION, ...settings }); }
    catch { ctx?.ui.notify("Diff settings could not be saved; changes apply only in memory", "warning"); }
  };
  const saveWidth = (
    ctx = owner,
    autoOpen = savedWidth?.autoOpen,
    maximized = savedWidth?.maximized,
    wrapLines = savedWidth?.wrapLines,
    sideBySide = savedWidth?.sideBySide,
    collapseHunks = savedWidth?.collapseHunks,
    fallbackToCurrent = savedWidth?.fallbackToCurrent,
    separateUntracked = savedWidth?.separateUntracked,
  ): void => {
    const value = { dockWidth: settings.rememberWidth ? settings.dockWidth : (savedWidth?.dockWidth ?? settings.dockWidth),
      rememberWidth: settings.rememberWidth,
      ...(autoOpen !== undefined ? { autoOpen } : {}),
      ...(maximized !== undefined ? { maximized } : {}),
      ...(wrapLines !== undefined ? { wrapLines } : {}),
      ...(sideBySide !== undefined ? { sideBySide } : {}),
      ...(collapseHunks !== undefined ? { collapseHunks } : {}),
      ...(fallbackToCurrent !== undefined ? { fallbackToCurrent } : {}),
      ...(separateUntracked !== undefined ? { separateUntracked } : {}) };
    if (savedWidth?.dockWidth === value.dockWidth && savedWidth.rememberWidth === value.rememberWidth &&
        savedWidth.autoOpen === value.autoOpen && savedWidth.maximized === value.maximized &&
        savedWidth.wrapLines === value.wrapLines && savedWidth.sideBySide === value.sideBySide &&
        savedWidth.collapseHunks === value.collapseHunks && savedWidth.fallbackToCurrent === value.fallbackToCurrent &&
        savedWidth.separateUntracked === value.separateUntracked) return;
    try { saveDockWidth(value); savedWidth = value; }
    catch { ctx?.ui.notify("Local diff preferences could not be saved; changes apply only in memory", "warning"); }
  };
  const rememberWidth = (): void => {
    if (!dock || !settings.rememberWidth) return;
    const width = dock.getDockRatio() * 100;
    if (width === settings.dockWidth) { saveWidth(); return; }
    settings = { ...settings, dockWidth: width };
    persist();
    saveWidth();
  };
  type DiffSource = { kind: "last" } | { kind: "current" } | { kind: "history"; index: number };
  let shownState: typeof capture.state | undefined;
  let source: DiffSource = { kind: "last" };
  let sourceGeneration = 0;
  let generation = 0;
  let baseView: IterationView | undefined;
  let grouping: AbortController | undefined;
  const clearGrouping = (): void => {
    grouping?.abort();
    grouping = undefined;
    baseView = undefined;
  };
  const present = (ctx: ExtensionContext, view: IterationView, presentationOnly = false): void => {
    grouping?.abort();
    const target = panel;
    baseView = view;
    if (!target) return;
    if (!settings.separateUntracked) {
      target.setView(view, presentationOnly);
      return;
    }
    if (!presentationOnly) {
      target.setView({ ...view, key: `${view.key}:grouping`, files: [], notices: ["Checking Git status for file grouping…"] });
    }
    const request = grouping = new AbortController();
    const root = capture.scope?.root;
    const apply = (result: IterationView): void => {
      if (!request.signal.aborted && panel === target && grouping === request) target.setView(result, presentationOnly);
    };
    const withNotice = (notice: string): IterationView => ({ ...view, notices: [notice, ...view.notices] });
    void (async () => {
      try {
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]);
        const paths = [...view.files.flatMap(file => file.previousPath ? [file.path, file.previousPath] : [file.path]),
          ...(view.omittedFilePaths ?? [])];
        const repo = root ?? await workspaceRoot(ctx.cwd, signal);
        const statuses = await classifyDiffPaths(repo, paths, signal);
        apply(statuses ? separateUntrackedFiles(view, statuses, includedFor(repo))
          : withNotice("Separate untracked files requires a Git repository."));
      } catch {
        apply(withNotice("Could not classify files; showing the combined list."));
      }
    })();
  };
  const close = (): void => {
    clearGrouping();
    generation++;
    sourceGeneration++;
    source = { kind: "last" };
    dock?.close(); dock = undefined;
    panel = undefined;
    shownState = undefined;
  };
  const dismiss = (): void => {
    closeModal?.();
    closeModal = undefined;
    close();
    owner?.ui.setWidget("iteration-diff", undefined);
    owner = undefined;
  };
  const manualDismiss = (): void => {
    closedWindow = windowKey();
    rememberWidth();
    dismiss();
    if (!settings.rememberWidth) settings = { ...settings, dockWidth: DEFAULT_SETTINGS.dockWidth };
  };
  const refresh = (): void => {
    if (!panel || !owner || shownState === capture.state) return;
    shownState = capture.state;
    source = { kind: "last" };
    sourceGeneration++;
    present(owner, createIterationView(shownState));
  };
  const applySource = (ctx: ExtensionContext, next: DiffSource): void => {
    if (!panel) return;
    const targetPanel = panel;
    grouping?.abort();
    source = next;
    const req = ++sourceGeneration;
    if (next.kind === "last") {
      shownState = capture.state;
      present(ctx, createIterationView(shownState));
      return;
    }
    if (next.kind === "history") {
      const history = capture.history;
      const win = history[next.index];
      if (!win) { applySource(ctx, { kind: "last" }); return; }
      present(ctx, createHistoryWindowView(win, next.index, history.length));
      return;
    }
    void (async () => {
      try {
        const root = capture.scope?.root ?? await workspaceRoot(ctx.cwd);
        const result = await captureCurrentGitDiff(root, (r, paths, sig) => captureWorkspacePaths(r, paths, {}, sig));
        if (req !== sourceGeneration || panel !== targetPanel) return;
        present(ctx, createCurrentGitView(root, result));
      } catch {
        if (req !== sourceGeneration || panel !== targetPanel) return;
        ctx.ui.notify("Could not load Current Git diff", "warning");
        applySource(ctx, { kind: "last" });
      }
    })();
  };
  const cycleSource = (ctx: ExtensionContext): void => {
    const history = capture.history;
    if (source.kind === "last") {
      applySource(ctx, { kind: "current" });
    } else if (source.kind === "current") {
      applySource(ctx, history.length > 1 ? { kind: "history", index: 1 } : { kind: "last" });
    } else {
      applySource(ctx, source.index + 1 < history.length ? { kind: "history", index: source.index + 1 } : { kind: "last" });
    }
  };
  // Registered after the capture handlers: asynchronous capture finishes first.
  pi.on("input", () => {
    if (dock) manualDismiss();
    refresh();
  });
  pi.on("before_agent_start", refresh);
  pi.on("message_start", refresh);
  pi.on("agent_settled", async (_event, ctx) => {
    refresh();
    const key = windowKey();
    if (!settings.autoOpen || dock || !key || key === closedWindow || key === attemptedWindow ||
        capture.state.state !== "individual" || capture.state.window.status !== "complete" ||
        capture.state.window.attribution !== "individual" || !capture.state.window.delta.changes.length) return;
    attemptedWindow = key;
    const opened = await open(ctx, true);
    // Maximized opt-in consents to the auto-opened dock taking focus; without it the
    // full view would hide a still-focused editor and keystrokes would land invisibly.
    if (settings.maximized) opened?.focusPanel();
  });
  pi.on("session_shutdown", () => {
    settingsGeneration++;
    shortcuts?.dispose();
    shortcuts = undefined;
    dismiss();
  });

  const styleFor = (ctx: ExtensionContext) => (role: Role, text: string): string => {
    if (role === "bold") return ctx.ui.theme.bold(text);
    if (role === "dim") return ctx.ui.theme.fg("dim", text);
    if (role === "border") return ctx.ui.theme.fg("border", text);
    if (role === "accent") return ctx.ui.theme.fg("accent", text);
    if (role === "muted") return ctx.ui.theme.fg("muted", text);
    if (role === "warning") return ctx.ui.theme.fg("warning", text);
    if (role === "text") return ctx.ui.theme.fg("text", text);
    if (role === "added") return ctx.ui.theme.fg("toolDiffAdded", text);
    if (role === "removed") return ctx.ui.theme.fg("toolDiffRemoved", text);
    if (role === "selectedBg") {
      try {
        const styled = ctx.ui.theme.bg("selectedBg", text);
        if (styled && styled !== text) return styled;
      } catch { /* Unsupported theme token: use reverse video below. */ }
      return `\x1b[7m${text}\x1b[27m`;
    }
    if (role === "selected") return `\x1b[7m${text}\x1b[27m`;
    return text;
  };

  const sharedActions = (
    ctx: ExtensionContext,
    tui: Partial<EditorTui>,
    hooks: Pick<Actions, "render" | "editor" | "close" | "resize" | "setDockWidth" | "resizeEnd">,
  ): Actions => ({
    ...hooks,
    appendContext: (snippet) => {
      const target = owner ?? ctx;
      const prev = target.ui.getEditorText();
      const next = prev ? `${prev}\n\n${snippet}` : snippet;
      target.ui.setEditorText(next);
    },
    copyText: createClipboardWriter(tui),
    // Capture this context: an async copy must still report its result if dismissed first.
    notify: (message, type) => ctx.ui.notify(message, type),
    cycleSource: () => cycleSource(ctx),
    loadGitStatus: async (paths) => {
      const root = capture.scope?.root ?? await workspaceRoot(ctx.cwd);
      return getGitFileStatuses(root, paths);
    },
    promptComment: async (intent) => {
      if (typeof ctx.ui.input !== "function") return undefined;
      return ctx.ui.input(`${intent.toUpperCase()} comment`, "Optional note for Pi...");
    },
    openInEditor: async (filePath, line) => {
      const root = capture.scope?.root ?? await workspaceRoot(ctx.cwd);
      const safeTui: EditorTui = {
        stop: () => tui.stop?.(),
        start: () => tui.start?.(),
        requestRender: (force) => tui.requestRender?.(force),
      };
      return openInExternalEditor(root, filePath, line, safeTui);
    },
    style: styleFor(ctx),
  });

  const openModalFallback = async (ctx: ExtensionContext, reason: string): Promise<void> => {
    if (modalOpen || typeof ctx.ui.custom !== "function") {
      ctx.ui.notify(reason, "warning");
      return;
    }
    modalOpen = true;
    owner = ctx;
    ctx.ui.notify(`${reason}; opened modal diff view`, "info");
    let modalPanel: DiffPanel | undefined;
    try {
      // Inline custom screens restore text with setText(), resetting the native cursor.
      await ctx.ui.custom<void>((tui, _theme, _keys, done) => {
        const finish = closeModal = (): void => { done(); };
        modalPanel = new DiffPanel(
          sharedActions(ctx, tui, {
            render: () => tui.requestRender(),
            editor: finish,
            close: manualDismiss,
          }),
          { ...settings, maximized: true }, panelKeys,
        );
        panel = modalPanel;
        modalPanel.focused = true;
        shownState = undefined;
        refresh();
        if (settings.fallbackToCurrent && capture.state.state === "unavailable" && !capture.state.window) {
          applySource(ctx, { kind: "current" });
        }
        return modalPanel;
      }, { overlay: true, overlayOptions: { width: "100%" } });
    } finally {
      closeModal = undefined;
      modalOpen = false;
      if (panel === modalPanel) {
        clearGrouping();
        panel = undefined;
        shownState = undefined;
      }
      if (!dock && owner === ctx) owner = undefined;
    }
  };

  const open = async (ctx: ExtensionContext, automatic = false): Promise<DockHandle | undefined> => {
      if (dock) return dock;
      if (modalOpen) return;
      if (ctx.mode !== "tui") {
        ctx.ui.notify("Diff requires Pi TUI", "warning"); return;
      }
      shortcuts?.rememberEditor();
      const version = ++generation;
      const preferencesVersion = settingsGeneration;
      const sessionId = ctx.sessionManager.getSessionId();
      const cwd = ctx.cwd;
      const state = capture.state;
      const key = windowKey();
      const stale = (): boolean => version !== generation || ctx.cwd !== cwd ||
        ctx.sessionManager.getSessionId() !== sessionId || capture.state !== state ||
        (automatic && (!settings.autoOpen || preferencesVersion !== settingsGeneration || key === closedWindow));
      const id = state.state === "capturing" ? state.id : state.window?.id;
      if (id) {
        try {
          const root = await workspaceRoot(ctx.cwd);
          if (stale()) return;
          if (id.sessionId !== sessionId || id.root !== root) {
            if (automatic) return;
            capture.invalidate("session-or-workspace-changed");
          }
        } catch {
          if (stale()) return;
          if (automatic) return;
          capture.invalidate("workspace-unavailable");
        }
      }
      owner = ctx;
      let fallbackReason: string | undefined;
      try {
        ctx.ui.setWidget("iteration-diff", (tui) => {
          if (!automatic && tui.terminal.columns < 90) {
            fallbackReason = "Terminal narrower than 90 columns";
            return { dispose() {}, invalidate() {}, render: () => [] };
          }
          panel = new DiffPanel(sharedActions(ctx, tui, {
            render: () => tui.requestRender(),
            editor: () => dock?.focusEditor(),
            close: manualDismiss,
            resize: (delta) => { dock?.resizeBy(delta); rememberWidth(); },
            setDockWidth: (cols) => dock?.setDockWidth(cols),
            resizeEnd: rememberWidth,
          }), settings, panelKeys);
          refresh();
          if (!automatic && settings.fallbackToCurrent && capture.state.state === "unavailable" && !capture.state.window) {
            applySource(ctx, { kind: "current" });
          }
          dock = mountDock(tui, panel, settings.dockWidth / 100, settings.maximized);
          return { dispose: close, invalidate() {}, render(width) {
            // Polling by identity also covers state changes while a prior render was queued.
            refresh();
            return tui.terminal.columns < 90
              ? [truncateToWidth("Diff hidden: expand to 90 columns; /diff opens modal", width)] : [];
          } };
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to open diff";
        dismiss();
        if (!automatic) {
          fallbackReason = message;
        } else {
          ctx.ui.notify(message, "warning");
        }
      }
      if (fallbackReason && !automatic) {
        dismiss();
        await openModalFallback(ctx, fallbackReason);
      }
      return dock;
  };
  const openAndFocus = async (ctx: ExtensionContext): Promise<void> => {
    if (!dock) await open(ctx);
    dock?.focusPanel();
  };
  const toggle = async (ctx: ExtensionContext): Promise<void> => {
    if (dock || modalOpen) { manualDismiss(); return; }
    await openAndFocus(ctx);
  };
  const command = {
    description: "Toggle the last observed iteration diff",
    handler: (_args: string, ctx: ExtensionContext): Promise<void> => toggle(ctx),
  };
  const settingsCommand = {
    description: "Configure diff presentation and opt-in automatic opening",
    handler: async (_args: string, ctx: ExtensionContext): Promise<void> => {
      const version = settingsGeneration;
      const previous = { dockWidth: settings.dockWidth, rememberWidth: settings.rememberWidth,
        autoOpen: settings.autoOpen, maximized: settings.maximized, wrapLines: settings.wrapLines,
        sideBySide: settings.sideBySide, collapseHunks: settings.collapseHunks,
        fallbackToCurrent: settings.fallbackToCurrent, separateUntracked: settings.separateUntracked };
      let repo: string | undefined;
      try { repo = capture.scope?.root ?? await workspaceRoot(ctx.cwd); } catch { repo = undefined; }
      const includesSummary = (): string => {
        if (!repo) return "Unavailable";
        const count = includedFor(repo).length;
        if (!count) return "None";
        return count === 1 ? "1 path" : `${count} paths`;
      };
      const action = await showDiffSettings(ctx, settings, next => {
        if (version !== settingsGeneration) return;
        if (!previous.rememberWidth && next.rememberWidth &&
            next.dockWidth === DEFAULT_SETTINGS.dockWidth && savedWidth) {
          next = { ...next, dockWidth: savedWidth.dockWidth };
        }
        const groupingChanged = settings.separateUntracked !== next.separateUntracked;
        settings = next;
        panel?.setPreferences(settings);
        if (groupingChanged && baseView) present(ctx, baseView, true);
        dock?.setDockRatio(settings.dockWidth / 100);
        dock?.setMaximized(settings.maximized);
        persist(ctx);
        if (next.autoOpen !== previous.autoOpen || next.maximized !== previous.maximized ||
            next.wrapLines !== previous.wrapLines || next.sideBySide !== previous.sideBySide ||
            next.collapseHunks !== previous.collapseHunks || next.fallbackToCurrent !== previous.fallbackToCurrent ||
            next.separateUntracked !== previous.separateUntracked) {
          saveWidth(ctx, next.autoOpen, next.maximized, next.wrapLines, next.sideBySide, next.collapseHunks, next.fallbackToCurrent, next.separateUntracked);
        }
      }, {
        current: () => keyOverrides,
        save: next => {
          if (version !== settingsGeneration) throw new Error("This settings view is no longer active.");
          const activeGlobalConflict = keymapError({ ...next, "global.open": sessionKeys["global.open"],
            "global.toggle": sessionKeys["global.toggle"] });
          if (activeGlobalConflict) throw new Error(`${activeGlobalConflict} Reload to apply pending global keys first.`);
          saveKeymap(next);
          keyOverrides = next;
          updatePanelKeys();
        },
      }, includesSummary);
      if (version === settingsGeneration) {
        if (!previous.rememberWidth && settings.rememberWidth &&
            settings.dockWidth === DEFAULT_SETTINGS.dockWidth && savedWidth) {
          settings = { ...settings, dockWidth: savedWidth.dockWidth };
          dock?.setDockRatio(settings.dockWidth / 100);
          persist(ctx);
        }
        if (previous.rememberWidth !== settings.rememberWidth ||
            (settings.rememberWidth && previous.dockWidth !== settings.dockWidth) ||
            settings.autoOpen !== previous.autoOpen ||
            settings.maximized !== previous.maximized ||
            settings.wrapLines !== previous.wrapLines ||
            settings.sideBySide !== previous.sideBySide ||
            settings.collapseHunks !== previous.collapseHunks ||
            settings.fallbackToCurrent !== previous.fallbackToCurrent ||
            settings.separateUntracked !== previous.separateUntracked ||
            (settings.autoOpen && savedWidth?.autoOpen === undefined)) {
          saveWidth(ctx, settings.autoOpen, settings.maximized, settings.wrapLines, settings.sideBySide, settings.collapseHunks, settings.fallbackToCurrent, settings.separateUntracked);
        }
        if (!settings.rememberWidth && !dock) settings = { ...settings, dockWidth: DEFAULT_SETTINGS.dockWidth };
      }
      if (action === "edit-includes" && version === settingsGeneration) await editIncludes(ctx, repo);
    },
  };
  const editIncludes = async (ctx: ExtensionContext, repo: string | undefined): Promise<void> => {
    if (!repo) { ctx.ui.notify("Include ignored paths requires a workspace root", "warning"); return; }
    if (typeof ctx.ui.editor !== "function") { ctx.ui.notify("Include ignored paths requires Pi's editor dialog", "warning"); return; }
    const version = settingsGeneration;
    const prefill = [
      "# Git-ignored paths to show in /diff for this repository, one per line.",
      "# Relative to the repository root; a directory includes everything below it.",
      "# Secret-looking files (.env, keys, credentials) stay excluded.",
      ...includedFor(repo),
    ].join("\n");
    const text = await ctx.ui.editor(`Include ignored paths · ${repo}`, prefill);
    if (text === undefined || version !== settingsGeneration) return;
    const { paths, rejected } = parseIncludeText(text);
    try {
      includes = saveIncludes(repo, paths);
    } catch (error) {
      ctx.ui.notify(`${INCLUDE_FILE}: ${error instanceof Error ? error.message : "could not be saved"}`, "warning");
      return;
    }
    if (rejected.length) ctx.ui.notify(`Ignored invalid paths: ${rejected.slice(0, 3).join(", ")}${rejected.length > 3 ? "…" : ""}`, "warning");
    const count = paths.length === 1 ? "1 ignored path" : `${paths.length} ignored paths`;
    ctx.ui.notify(paths.length ? `Including ${count}; applies from the next request` : "No ignored paths included", "info");
  };
  const restore = (ctx: ExtensionContext): void => {
    settingsGeneration++;
    dismiss();
    settings = restoreSettings(ctx.sessionManager.getBranch());
    const loaded = loadDockWidth();
    if (loaded.status === "ok") {
      savedWidth = loaded.value;
      settings = { ...settings, rememberWidth: loaded.value.rememberWidth,
        autoOpen: loaded.value.autoOpen ?? settings.autoOpen,
        maximized: loaded.value.maximized ?? settings.maximized,
        wrapLines: loaded.value.wrapLines ?? settings.wrapLines,
        sideBySide: loaded.value.sideBySide ?? settings.sideBySide,
        collapseHunks: loaded.value.collapseHunks ?? settings.collapseHunks,
        fallbackToCurrent: loaded.value.fallbackToCurrent ?? settings.fallbackToCurrent,
        separateUntracked: loaded.value.separateUntracked ?? settings.separateUntracked,
        dockWidth: loaded.value.rememberWidth ? loaded.value.dockWidth : DEFAULT_SETTINGS.dockWidth };
    } else {
      savedWidth = undefined;
      if (loaded.status !== "missing") {
        settings = { ...settings, dockWidth: DEFAULT_SETTINGS.dockWidth, rememberWidth: DEFAULT_SETTINGS.rememberWidth };
        ctx.ui.notify("Global diff width is invalid or inaccessible; using defaults", "warning");
      } else if (!settings.rememberWidth) {
        saveWidth(ctx);
        settings = { ...settings, dockWidth: DEFAULT_SETTINGS.dockWidth };
      } else if (settings.dockWidth !== DEFAULT_SETTINGS.dockWidth) {
        // Adopt a legacy branch width once; a later branch must not replace global state.
        saveWidth(ctx);
      }
    }
    closedWindow = undefined;
    attemptedWindow = undefined;
  };
  pi.on("session_tree", (_event, ctx) => {
    capture.invalidate("session-tree-changed");
    restore(ctx);
  });
  // getCommands is public but unavailable during extension loading. Resolve only
  // after all extensions loaded; never register over a foreign /diff.
  let registeredCommands = false;
  pi.on("session_start", (_event, ctx) => {
    restore(ctx);
    const loadedIncludes = loadIncludes();
    includes = loadedIncludes.value;
    if (loadedIncludes.status !== "ok") ctx.ui.notify(`${INCLUDE_FILE} is invalid or unreadable; no ignored paths included`, "warning");
    shortcuts?.dispose();
    const loaded = loadKeymap();
    keyOverrides = loaded.overrides;
    sessionKeys = resolveKeymap(keyOverrides);
    updatePanelKeys();
    if (loaded.error) ctx.ui.notify(`${KEYMAP_FILE}: ${loaded.error} Using default diff shortcuts.`, "warning");
    for (const warning of loaded.warnings) ctx.ui.notify(warning, "warning");
    for (const [id, keys] of Object.entries(keyOverrides)) {
      const conflict = !id.startsWith("global.") && piKeyConflict(keys, "tui.select.");
      if (conflict) ctx.ui.notify(`${id} shares a key with Pi's ${conflict}; the focused view owns the key.`, "warning");
    }
    shortcuts = bindDiffShortcuts(ctx, sessionKeys, () => panel,
      (focus, data) => {
        if (focus instanceof DiffSettingsComponent && focus.capturesKey) return "capture";
        if (focus === panel && Object.keys(keyOverrides).some(id => !id.startsWith("global.")) && panel?.prefersKey(data)) return "panel";
      },
      { "global.open": () => openAndFocus(ctx), "global.toggle": () => toggle(ctx) });
    if (registeredCommands) return;
    if (pi.getCommands().some(entry => entry.name === "diff" || entry.name.startsWith("diff:"))) {
      const keys = GLOBAL_ACTIONS.map(id => keyLabel(sessionKeys, id)).filter(Boolean).join(" or ");
      ctx.ui.notify(`/diff is occupied${keys ? `; use ${keys} to open the diff dock` : "; diff opening shortcuts are unbound"}`, "info");
    } else {
      pi.registerCommand("diff", command);
    }
    pi.registerCommand("diff-settings", settingsCommand);
    registeredCommands = true;
  });
}
