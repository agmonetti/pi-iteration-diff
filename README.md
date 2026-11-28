# pi-iteration-diff

A lightweight diff viewer for [Pi Coding Agent](https://github.com/earendil-works/pi-coding-agent).

Review the net changes from your last completed request in a side-by-side dock. Select lines and append them to your prompt without modifying Git state or sending your message automatically.

![pi-iteration-diff demo](docs/assets/iteration-diff-demo.png)

## Install

```bash
pi install git:github.com/agmonetti/pi-iteration-diff
```

For project-local installation, add `-l`.

## Features

- **Iteration-scoped diffs & sources** — review the last completed request by default, or press `s` to cycle `Last iteration` → `Current (HEAD)` → in-memory `History`, even in non-Git directories.
- **Git-safe + live Git status (`g`)** — never stages, commits, stashes, or modifies your Git index; press `g` to see per-file Git status (`committed`, `staged`, `uncommitted`, `staged+uncommitted`, `untracked`, `not git`).
- **Side-by-side dock + modal fallback** — explore changes alongside Pi's conversation and editor, with automatic interactive modal fallback on narrow (`< 90` cols), non-fullscreen, or occupied layouts.
- **Unified & side-by-side views (`v`) + foldable hunks (`z`/`Z`)** — switch views on the fly, collapse hunks, wrap long lines, or pan horizontally.
- **Structured `FIX` / `DISCUSS` feedback (`f`/`?`/`m`/`a`)** — stage multiple excerpts with optional comments across files and append them to your existing prompt without auto-sending.
- **Clipboard export (`c`/`C`)** — copy the current selection or the whole iteration diff as plain text, without touching the draft or leaving Pi.
- **Persistent preferences** — keep your preferred dock width and display settings across sessions and projects.

## Usage

| Action | Command / Key |
|---|---|
| Open / close dock (or modal fallback) | `/diff` |
| Open / focus dock | `F6` |
| Settings | `/diff-settings` |
| Navigate | `↑` / `↓` |
| Extend selection | `Shift+↑` / `Shift+↓` |
| Jump between files / hunks | `[` / `]` · `{` / `}` |
| Expand / collapse file or select hunk | `Enter` or click |
| Fold / unfold hunk (or all hunks in file) | `z` / `Z` |
| Toggle side-by-side / unified view | `v` |
| Toggle Git status badges per file | `g` |
| Cycle diff source (`Last` / `Current` / `History`) | `s` |
| Search files & diff lines / next & previous match | `/` · `n` / `N` |
| Open file at exact line in `$VISUAL` / `$EDITOR` | `o` |
| Toggle shortcuts cheatsheet | `H` or `F1` |
| Stage selection as `FIX` / `DISCUSS` | `f` / `?` |
| Attach comment to staged item / clear staged | `m` / `X` |
| Append staged items (or selection) to prompt | `a` |
| Copy selection / cursor line | `c` |
| Copy whole iteration diff | `C` |
| Horizontal pan | `←` / `→` or `h` / `l` |
| Resize dock | `Ctrl+←` / `Ctrl+→` |
| Return to editor / close maximized or modal view | `Esc` |
| Close dock / modal | `q` |

## Configuration

Configure the dock using `/diff-settings`.

| Setting | Default | Options |
|---|---|---|
| Auto-open after iteration | Off | On / Off |
| Maximized full view | Off | On / Off |
| Line numbers | On | On / Off |
| File paths | Smart | Smart / Full / Filename |
| Collapse files | On | On / Off |
| Wrap long lines | Off | On / Off |
| Side-by-side view | Off | On / Off |
| Collapse hunks by default | Off | On / Off |
| Fallback to Current (Git) | Off | On / Off |
| Dock width | 45% | 30–60% |
| Remember dock width | On | On / Off |

**Auto-open after iteration** is saved in `<agent-dir>/iteration-diff.json` across Pi sessions, projects, and restarts. It opens a closed dock only for a complete individual iteration with net file changes; commit/push-only and conversation-only iterations do not open it. An already open dock remains open and refreshes, and `/diff` can always be opened manually to inspect an empty result. When enabled, **Remember dock width** also saves your preferred width there.

**Maximized full view** is saved in the same file. While the diff dock holds focus (F6 or a click on it), it occupies the entire Pi viewport instead of the configured dock width. In maximized mode `Esc` dismisses the dock entirely — only Pi's conversation and editor remain — and `F6` reopens it maximized; with the setting Off, `Esc` keeps the side dock open and returns focus to the editor as before. It never changes the saved dock width, and in narrow terminals (below 90 columns) the normal fallback still applies. With **Auto-open after iteration** also enabled, an auto-opened dock takes focus and fills the view immediately. Inside Herdr the maximized dock fills the whole Pi pane; Herdr's own sidebar, tabs, and status bar belong to Herdr, and its zoom feature covers the remaining window.

**Wrap long lines** is saved in `<agent-dir>/iteration-diff.json` across sessions and workspaces. It shows the full content of long diff rows instead of truncating them: a row longer than the available width continues on the following display row, breaking between words at whitespace — never mid-word. A single token longer than the whole line (a long URL or identifier) still splits by columns so nothing is lost. Continuation rows keep the line-number gutter blank and mark themselves with `│` under the `+`/`-` sign column. Cursor, selection, and mouse targeting stay per logical line, so a click on any continuation selects that whole row. While wrapping is On, horizontal pan (`←`/`→`/`h`/`l`) is inert because every column is already reachable; turning it Off restores the previous truncation and pan behavior. Hunk and file headers are always kept to a single row.

### Clipboard

`c` copies the current selection as plain text, using the same payload as `a` (file header, hunk header, and `+`/`-`/` ` rows, without colors, styles, or line numbers). Without a selection it copies the row or hunk header under the cursor. `C` copies the complete net diff of the reviewed iteration: every file, hunk, and row in panel order, regardless of scroll position or collapsed state. Both actions leave the selection, cursor, focus, editor draft, and open/closed dock unchanged, and neither appends nor sends anything. Copying is repeatable, and `a` can still append the same selection afterwards.

Clipboard delivery uses Pi's own fullscreen clipboard path first, which selects the native helper or platform tools (for example `pbcopy`, `clip`, `wl-copy`, `xclip`, or `xsel`) and reports its own success or failure. If the host does not provide that path, the extension tries the native helper directly and, as a last resort, writes OSC 52 to the terminal. A direct OSC 52 write cannot be confirmed, so the extension reports it as "sent, unverified" with a warning instead of a false success. Payloads over the OSC 52 size limit and whole diffs over the export row bound are refused with a warning. Other local applications can read clipboard contents; the extension never logs or persists copied text.

## Compatibility

- **Pi Coding Agent** 1.4.0+
- **Node.js** 22+
- **Linux, macOS, and native Windows**
- **Herdr** and standard terminal environments

## Limitations

- Drag-to-editor behavior depends on terminal capabilities. Use `a` to append selected changes reliably.
- Clipboard delivery depends on the host: Pi's native tools on macOS and Windows, `wl-copy`/`xclip`/`xsel` on Linux, and OSC 52 as a terminal fallback. Terminals that drop OSC 52 (for example tmux without `set-clipboard on`, or some SSH and Windows terminal paths) show the unverified-copy warning. Linux automated tests are the only clipboard execution recorded so far; macOS and native Windows clipboard paths are not yet manually validated.
- Changes made by external processes may appear in the iteration diff and are not guaranteed to originate from the agent.
- Binary and non-UTF-8 files (including oversized binaries across common media, document, archive, and executable formats) are tracked by format, byte size, and SHA-256 without consuming text snapshot memory. Binary changes and binary↔text transitions render structured metadata (plus the text side on transitions); binaries above the 64 MiB streaming hash cap fall back to size-only metadata (`unknown-endpoint` if size is unchanged).
- Internal workspace symlinks are tracked by link target without following the link, supporting creation, deletion, retargeting, renames, and symlink↔file transitions. External symlinks, hardlinks, submodules, and special files remain rejected as partial for workspace containment.
- Rename detection pairs exact matches (text, binary, symlink) and modified text renames at ≥50% line similarity (bounded to 200×200 unmatched candidates in massive refactors).
- Files changed or deleted during capture may produce partial results. Capture limits text files to 8 MiB each and 128 MiB total (up to 50,000 files, 10s timeout); the viewer supports up to 500 files, 16 MiB and 200,000 combined lines per file (128 MiB / 500,000 lines total), and up to 25,000 expanded rows per file (100,000 total). Difficult diffs use Patience anchoring + linear-space Myers and degrade to lossless block hunks instead of failing with `Diff unavailable`. Exceeding hard byte/line limits on eligible text is still reported honestly.

## License

[MIT](LICENSE) © 2026 Agustin Monetti
