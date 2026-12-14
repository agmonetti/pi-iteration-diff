# pi-iteration-diff

A lightweight diff viewer extension for [Pi Coding Agent](https://github.com/earendil-works/pi-coding-agent).

Review the net changes from your last completed request in a side-by-side dock alongside the conversation and editor, without mutating Git state or auto-sending prompts.

![pi-iteration-diff demo](docs/assets/iteration-diff-demo.png)

## Install

```bash
pi install git:github.com/agmonetti/pi-iteration-diff
```

Add `-l` for a project-local installation.

## Features

- **Iteration-scoped diffs & sources (`s`)**: Inspect the net delta of the last completed request by default, or cycle to `Current (HEAD)` and in-memory `History`. Works in both Git and non-Git workspaces.
- **Git-safe with live status (`g`)**: Never stages, commits, stashes, or modifies the Git index. Toggle per-file status badges (`committed`, `staged`, `uncommitted`, `untracked`, `not git`) on demand.
- **Scalable capture & diff engine**: Tracks text, binary files (format, size, SHA-256), internal symlinks, and exact/modified renames using a Patience + linear-space Myers engine with lossless block fallback.
- **Flexible views & navigation**: Unified and side-by-side (`v`) views, foldable hunks (`z`/`Z`), word-aware line wrapping, horizontal pan, in-panel search (`/` + `n`/`N`), shortcut cheatsheet (`H`/`F1`), and `$EDITOR` jump (`o`).
- **Structured feedback & export**: Stage multiple selections across files as `FIX` (`f`) or `DISCUSS` (`?`) with optional notes (`m`), append to the native draft (`a`) without auto-sending, or copy plain text to the clipboard (`c`/`C`).
- **Adaptive layout**: Resizable side dock in fullscreen (with optional maximized mode and auto-close on input) plus an interactive modal fallback on narrow (`< 90` cols), non-fullscreen, or occupied layouts.

## Usage

These are the default shortcuts. To change them, see [Keybindings](#keybindings).

| Action | Command / Key |
|---|---|
| Open / close diff | `/diff` or `F7` |
| Open / focus diff | `F6` |
| Configure preferences | `/diff-settings` |
| Navigate / jump file or hunk | `↑` / `↓` · `[` / `]` · `{` / `}` |
| Expand file / select hunk | `Enter` or click |
| Fold hunk / all hunks in file | `z` / `Z` |
| Toggle side-by-side view | `v` |
| Toggle Git status badges | `g` |
| Cycle source (`Last` / `Current` / `History`) | `s` |
| Search / next & previous match | `/` · `n` / `N` |
| Open file at line in `$VISUAL` / `$EDITOR` | `o` |
| Select range | `Shift+↑` / `Shift+↓` or drag |
| Stage `FIX` / `DISCUSS` / note / clear | `f` / `?` / `m` / `X` |
| Append staged or selection to prompt | `a` |
| Copy selection / whole diff | `c` / `C` |
| Pan horizontally / resize dock | `←` / `→` (`h`/`l`) · `Ctrl+←` / `Ctrl+→` |
| Toggle details / inspect line / help | `d` · `i` · `H` (`F1`) |
| Return to editor / close | `Tab` or `Esc` · `q` |

`F7` toggles the dock (or its narrow modal) from either the editor or the diff without changing the draft or cursor. `F6` still opens or focuses the diff without closing it. If Pi or another extension already uses `F7`, the existing binding takes precedence; use `/diff` or `F6` instead.

## Configuration

Run `/diff-settings` to configure preferences. Per-user preferences persist in `<agent-dir>/iteration-diff.json` across sessions and projects.

| Setting | Default | Options |
|---|---|---|
| Auto-open after iteration | Off | On / Off |
| Maximized full view | Off | On / Off |
| Line numbers | On | On / Off |
| File paths | Smart | Smart / Full / Filename |
| Collapse files by default | On | On / Off |
| Wrap long lines | Off | On / Off |
| Side-by-side view | Off | On / Off |
| Collapse hunks by default | Off | On / Off |
| Fallback to Current (Git) | Off | On / Off |
| Separate untracked files | Off | On / Off |
| Include ignored paths | None | Per-repository path list |
| Dock width | 45% | 30–60% |
| Remember dock width | On | On / Off |

**Separate untracked files** groups `Last iteration`, `Current (HEAD)`, and `History` into tracked changes first, then untracked changes. Classification uses Git status when the view opens, the source changes, or the setting is turned on. A new file that's already staged belongs in Tracked; an edited pre-existing untracked file belongs in Untracked. The setting does not add files to the review, and has no effect outside Git. The sections share all diff limits. `C` copies the sections in panel order; `c` copies just the selection as before.

**Include ignored paths** lets `/diff` review specific Git-ignored files, such as private runbooks kept out of commits. Enter opens Pi's editor with one path per line, relative to the repository root; a directory includes everything below it. The list is stored per repository in `iteration-diff-includes.json` in the Pi agent directory, never in the repository. It applies from the next request to `Last iteration` and `History`; `Current (HEAD)` still shows only what Git reports. Other ignored files stay excluded, and secret-looking files (`.env`, keys, credentials) are never captured. With **Separate untracked files** on, included files appear in an `Ignored` section.

### Keybindings

Open `/diff-settings` → **Keybindings** to see every action and its current or default keys. Use Enter to replace the keys, `+` to add another key, `-` to unbind, or Delete to reset the action. While capturing, Esc cancels and Backspace resets. **Reset all keybindings** asks for confirmation. Panel changes take effect immediately; run `/reload` for `global.open` and `global.toggle`.

You can also edit `<agent-dir>/iteration-diff-keys.json` and run `/reload`:

```json
{
  "version": 2,
  "keybindings": {
    "panel.close": ["x"],
    "panel.append": ["a", "ctrl+a"],
    "global.toggle": ["f8"],
    "nav.home": []
  }
}
```

Omitted actions use defaults; `[]` or `null` unbinds an action. Use Pi key IDs such as `shift+up`, `f8`, `?` or `shift+h` (`H`). Only single keys with optional modifiers, not key sequences. Global shortcuts require a function key or a Ctrl/Alt/Super combination that is free in Pi; they cannot take over typing or editor controls. Existing extension shortcuts take precedence and conflicts are reported when pressed. Esc remains a safe exit, even if panel exit actions are unbound. Pi's dialog navigation and all mouse gestures are unchanged. The file is per user, not per repository, and is separate from presentation preferences. Unknown action IDs are reported and ignored; invalid or conflicting files fall back to defaults without being overwritten.

On Linux, terminal and multiplexer bindings may intercept keys; on macOS, function keys can require Fn and Option behavior depends on the terminal; on native Windows, Windows Terminal can reserve modifiers and AltGr may not arrive as a distinct key. Prefer a key Pi can detect in capture mode. If Herdr or tmux intercepts the key, use `/diff` or choose another binding.

## Compatibility

- **Pi Coding Agent** 1.4.0+
- **Node.js** 22+
- **OS**: Linux, macOS, and native Windows
- **Terminals**: Standalone terminals and Herdr

## Limitations

- Drag-to-editor depends on terminal protocol support; use `a` for reliable draft insertion.
- External process writes during a run appear in the observed net delta and are not guaranteed to originate from the agent.
- Clipboard delivery prefers Pi's host clipboard, falling back to the native helper and OSC 52 (reported as unverified when direct OSC 52 is used).
- Capture caps text files at 8 MiB each (128 MiB / 50,000 files total); binaries up to 64 MiB are stream-hashed by SHA-256 (larger binaries fall back to size-only metadata). External symlinks, hardlinks, and special files remain rejected for workspace containment.

## License

[MIT](LICENSE) © 2026 Agustin Monetti
