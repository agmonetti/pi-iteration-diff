import { spawn, spawnSync, type SpawnOptions, type SpawnSyncOptions } from "node:child_process";
import { statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

export interface EditorTui {
  stop(): void;
  start(): void;
  requestRender(force?: boolean): void;
}

export interface EditorCommandSpec {
  readonly binary: string;
  readonly args: readonly string[];
  readonly isGui: boolean;
}

export interface EditorSpawner {
  spawnGui(binary: string, args: readonly string[], options: SpawnOptions): boolean;
  spawnTerminal(binary: string, args: readonly string[], options: SpawnSyncOptions): { status: number | null; error?: Error };
}

const GUI_GOTO_EDITORS = new Set(["code", "code-insiders", "cursor", "windsurf", "codium", "antigravity"]);
const GUI_COLON_EDITORS = new Set(["zed", "subl", "sublime_text", "mate"]);
const GUI_LINE_FLAG_EDITORS = new Set(["idea", "webstorm", "pycharm", "goland", "clion", "rider", "phpstorm", "rubymine", "fleet"]);
const TERMINAL_COLON_EDITORS = new Set(["hx", "helix", "micro"]);
const TERMINAL_PLUS_EDITORS = new Set(["vim", "nvim", "vi", "nano", "emacs", "emacsclient", "kak", "less", "joe", "ne"]);

/** Split an editor command string safely without shell interpolation. */
export function parseEditorCommand(raw: string): { binary: string; baseArgs: string[] } | undefined {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? "";
    if (quote) {
      if (ch === quote) quote = undefined;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (current.length > 0) { tokens.push(current); current = ""; }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  const binary = tokens[0];
  if (!binary) return undefined;
  return { binary, baseArgs: tokens.slice(1) };
}

function normalizedEditorName(binary: string): string {
  return basename(binary).toLowerCase().replace(/\.(?:exe|cmd|bat|sh)$/i, "");
}

/** Build exact-line CLI arguments and GUI/terminal classification for common editors. */
export function buildEditorCommand(rawCommand: string, absoluteFile: string, line?: number): EditorCommandSpec | undefined {
  const parsed = parseEditorCommand(rawCommand);
  if (!parsed) return undefined;
  const name = normalizedEditorName(parsed.binary);
  const validLine = line !== undefined && Number.isInteger(line) && line > 0 ? line : undefined;

  if (GUI_GOTO_EDITORS.has(name)) {
    const args = validLine ? [...parsed.baseArgs, "--goto", `${absoluteFile}:${validLine}`] : [...parsed.baseArgs, absoluteFile];
    return { binary: parsed.binary, args, isGui: true };
  }
  if (GUI_COLON_EDITORS.has(name)) {
    const args = validLine ? [...parsed.baseArgs, `${absoluteFile}:${validLine}`] : [...parsed.baseArgs, absoluteFile];
    return { binary: parsed.binary, args, isGui: true };
  }
  if (GUI_LINE_FLAG_EDITORS.has(name)) {
    const args = validLine ? [...parsed.baseArgs, "--line", String(validLine), absoluteFile] : [...parsed.baseArgs, absoluteFile];
    return { binary: parsed.binary, args, isGui: true };
  }
  if (TERMINAL_COLON_EDITORS.has(name)) {
    const args = validLine ? [...parsed.baseArgs, `${absoluteFile}:${validLine}`] : [...parsed.baseArgs, absoluteFile];
    return { binary: parsed.binary, args, isGui: false };
  }
  if (TERMINAL_PLUS_EDITORS.has(name)) {
    const args = validLine ? [...parsed.baseArgs, `+${validLine}`, absoluteFile] : [...parsed.baseArgs, absoluteFile];
    return { binary: parsed.binary, args, isGui: false };
  }
  return { binary: parsed.binary, args: [...parsed.baseArgs, absoluteFile], isGui: false };
}

const defaultSpawner: EditorSpawner = {
  spawnGui(binary, args, options) {
    try {
      const child = spawn(binary, [...args], options);
      child.on("error", () => {});
      child.unref();
      return true;
    } catch {
      return false;
    }
  },
  spawnTerminal(binary, args, options) {
    const res = spawnSync(binary, [...args], options);
    return { status: res.status, ...(res.error ? { error: res.error } : {}) };
  },
};

/**
 * Open a workspace file at an optional 1-based line in $VISUAL or $EDITOR.
 * GUI editors launch detached; terminal editors suspend Pi's TUI cleanly via
 * stop()/start() and restore rendering in finally.
 */
export function openInExternalEditor(
  root: string,
  relPath: string,
  line: number | undefined,
  tui: EditorTui,
  env: NodeJS.ProcessEnv = process.env,
  spawner: EditorSpawner = defaultSpawner,
): true | string {
  const editorCmd = (env.VISUAL || env.EDITOR || "").trim();
  if (!editorCmd) return "No $VISUAL or $EDITOR configured";

  const absolute = resolve(root, relPath);
  const rel = relative(root, absolute);
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
    return "Cannot open path outside workspace";
  }
  try {
    if (!statSync(absolute).isFile()) return "Target is not a regular file on disk";
  } catch {
    return "File does not exist on disk";
  }

  const spec = buildEditorCommand(editorCmd, absolute, line);
  if (!spec) return "Invalid $VISUAL / $EDITOR command";

  if (spec.isGui) {
    const ok = spawner.spawnGui(spec.binary, spec.args, {
      detached: true,
      stdio: "ignore",
      shell: false,
      windowsHide: true,
    });
    return ok ? true : `Could not launch ${spec.binary}`;
  }

  tui.stop();
  try {
    const res = spawner.spawnTerminal(spec.binary, spec.args, { stdio: "inherit", shell: false });
    if (res.error) return `Could not launch ${spec.binary}: ${res.error.message}`;
    if (res.status !== null && res.status !== 0) return `${spec.binary} exited with status ${res.status}`;
    return true;
  } finally {
    tui.start();
    tui.requestRender(true);
  }
}
