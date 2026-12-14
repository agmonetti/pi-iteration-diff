# PROGRESS.md — Project Living Log

### 2026-12-14 — Opt-in review of Git-ignored paths (FR-31)

- User request: `RUNBOOK.md` and `RUNBOOK_HISTORY.md` in `abri-ecc` did not appear in `/diff`. Cause: both are listed in that repository's `.gitignore` (`!!`, not `??`), and capture excludes ignored files by design. The user chose an opt-in allowlist (option 2).
- User-authorized `git push origin main` (`7ca87ce..0244978`) and installed-checkout fast-forward to `0244978`: **PASS**. SHA-256 verified the installed `package-lock.json`, `iteration-diff.json` and `iteration-diff-keys.json` unchanged.
- Added `includeIgnored` capture limit (literal paths/prefixes via `git ls-files --cached --others --ignored -- :(literal)…`), `Snapshot.included` so absence under an ignored ancestor is known only for enumerated prefixes, a private per-repository store (`src/ui/include-store.ts`, `iteration-diff-includes.json`, 0600, atomic, refuses to overwrite invalid files), an `Include ignored paths` row in `/diff-settings` that opens Pi's editor, and an `Ignored` section in grouping. Two existing settings-navigation tests now press ↑ three times because the new row sits before Keybindings.
- Tests: `tests/include-ignored.test.ts` (capture with included/excluded/sensitive files and an intact index; mid-request list change → partial, no false creation; invalid path rejection; grouping; store normalization/permissions; settings row). `npm run check` on Arch Linux, Node v26.15.0: **PASS** (249/249). Real capture of `abri-ecc` with both runbooks included: captured, no issues, ~270 ms. macOS/Windows CI and manual Herdr validation: **NOT RUN**.

### 2026-12-14 — Fix "Separate untracked files" failing in large repositories

- Symptom (manual, Pi inside Herdr, `abri-ecc` repo): the panel showed "Could not classify files; showing the combined list." Root cause: `classifyDiffPaths` ran repository-wide `git status --untracked-files=all --ignored=traditional`, which enumerated every ignored dependency file (21.4 MB) and exceeded the 16 MiB `runGit` cap (`enumeration-limit`).
- Fix: `git status` and `git ls-files --ignored` now receive the diff paths as `:(literal)` pathspecs, chunked to ≤ 8,000 characters for native Windows command-line limits. Reproduction on the same repo: failure → `README.md => committed` in 27 ms.
- Added test `classification scopes Git status to the requested literal paths` (glob characters, unrelated ignored files, multi-chunk). `npm run check` on Arch Linux, Node v26.15.0: **PASS** (244/244). macOS/Windows CI: **NOT RUN** for this change. Manual re-check in Herdr after `/reload`: pending.

### 2026-12-09 — Roll out keybinding colors and verify native CI

- User-authorized push and installed-checkout fast-forward from `b6704bb` to `7ca87ce`: **PASS**. SHA-256 verified the existing preferences and modified installed lockfile stayed unchanged.
- GitHub Actions run `48389765711` on `7ca87ce`: **PASS** on `ubuntu-latest`, `macos-latest`, and native `windows-latest`, including the clean-checkout step. Manual Herdr color validation is pending after `/reload`.

### 2026-12-09 — Fix native Windows test assumptions

- GitHub Actions run `48387810758` on `b6704bb`: Ubuntu and macOS **PASS**, native Windows **FAIL**. The non-Git fixture expected POSIX spelling for a native `readlink` target, and two Current diff tests asserted after a fixed 250 ms although Git runs asynchronously.
- Use a platform-native relative symlink target in the fixture and reuse bounded polling for the rendered diff and Git badges. The workflow, capture implementation, and test coverage are unchanged.
- `npm run check`: **PASS**, typecheck and 243 tests on Arch Linux / Node v26.13.1. Native CI on this correction **NOT RUN**; rerun the full matrix after publication.

### 2026-12-09 — Highlight Keybindings and its footer hints

- The selected Keybindings row and key names in its browse, capture, and reset-confirmation footers use the active theme's accent color. No navigation or storage changes.
- `npm run check`: **PASS**, typecheck and 243 tests on Arch Linux / Node v26.13.1, including ANSI assertions. Isolated `python3 tests/pty-smoke.py` with Pi 1.8.0: **PASS**. Live Herdr theme check **NOT RUN**; no installation update.

### 2026-12-09 — Roll out the settings rendering fix

- User-authorized `git push origin main` and installed-checkout fast-forward from `89f1ac7` to `b6704bb`: **PASS**. SHA-256 checks verified that existing preferences and the installed checkout's modified `package-lock.json` were unchanged. No Herdr integration files changed.
- Next: user runs `/reload` and opens `/diff-settings` in the reported Herdr pane. Live visual validation **NOT RUN**.

### 2026-12-09 — Fix settings overlapping the transcript

- `3fc5bc5` moved `/diff-settings` from inline UI to Pi's default centered overlay. Pi's 80-column default sliced across transcript rows in wide panes; the preferences list also did not fit short panes. Settings now use a separated, full-width bottom overlay. Both menus keep the selected row visible on resize, and preference clicks use the same visible range as rendering. The native editor is not replaced, and settings and shortcut persistence are unchanged.
- Targeted regressions failed before the fix (default overlay options and oversized settings list). The first full run also caught a stale terminal mock and a truncated footer at 48 columns; corrected the fixture and shortened the hint. Final `npm run check`: **PASS**, typecheck and 243 tests on Arch Linux 7.3.6, Node v26.13.1.
- Isolated `python3 tests/pty-smoke.py`: **PASS** with Pi 1.8.0 and npm-pinned Pi 1.4.0 (`xterm-256color`). Checks a viewport-width separator, short-pane resize and navigation into Keybindings, remapping, closing, and return to native input.
- The editor's auxiliary linter flagged five pre-existing style findings on unchanged lines of `tests/diff-maximized.test.ts`; they were left out of scope. **NOT RUN:** live Pi/Herdr visual validation and native macOS/Windows CI. Next: validate in the reported Herdr pane after an authorized package update; the installed copy and user preferences were not changed.

### 2026-12-09 — Local rollout for manual validation (Issues #5–#7)

- User authorized pushing `main` and updating only the installed `pi-iteration-diff` package. Its detached checkout fast-forwarded from `9f3662c` to feature tip `3fc5bc5` from the development repository. The pre-existing modified installed `package-lock.json` and the user's diff preferences were verified unchanged; no dependencies or Herdr integration changed.
- Pre-push `npm run check`: **PASS**, 242 tests and typecheck on Arch Linux, Node v26.13.1. The installed checkout's `tests/pty-smoke.py` also passed in an isolated agent directory with Pi 1.8.0. The running user's session was not reloaded by the test.
- Next: user runs `/reload` and validates grouping, the F7 toggle, and remapping in their Pi/Herdr session. Manual validation and native CI are not inferred from the local checks. No tag, release, or issue closure requested.

### 2026-12-09 — User-configurable keybindings (Issue #7, FR-30)

- `src/ui/keymap*.ts`: stable action IDs, terminal key normalization and context-aware conflict validation, per-user `iteration-diff-keys.json`, and the `/diff-settings` submenu for replace, add, unbind and reset. Saving updates the dock only after atomic persistence; malformed, future, oversized and linked files are not overwritten. Presentation preferences are independent. Esc remains an emergency exit.
- `src/index.ts`, `src/ui/diff-panel.ts`, `src/ui/layout-adapter.ts` and `src/ui/toggle-shortcut.ts`: live panel dispatch and hints, global dispatch after `/reload`, and priority for Pi/existing extension bindings. The fullscreen hook keeps remapped paging from reaching the old dock-scroll path. Settings capture owns decoded keypresses without firing editor, dock or global actions; the native overlay preserves the draft.
- `npm run check`: **PASS** on Arch Linux 7.3.6, Node v26.13.1 — typecheck and 242 tests. Covers the full default action inventory, validation and storage, menu capture and resets, mounted remapped paging, live dock updates, session/tree persistence, draft preservation and unchanged Git status. The inline-settings test was updated for the intentional native-overlay change. A new-session test now waits for async mount before asserting focus. The remapped search regression exposed legacy DEL entering the query after Backspace was reassigned; search now admits only sanitized printable input.
- `python3 tests/pty-smoke.py`: **PASS** with Pi 1.8.0 and npm-pinned Pi 1.4.0, fullscreen over an isolated xterm-256color PTY. Verifies default keys, JSON `F9`/`F8` after `/reload`, stale keys inert, conflict capture and live close remap, draft/cursor and clean exit.
- Isolated Herdr 0.9.5 PTY → Pi 1.8.0: **PASS** for remapped F8, old F7 and old close key inert, live settings conflict/save and draft preservation. First probe did not start with a long socket path; shorter paths reached the pane. Raw command injection did not open settings in the explicit-extension probe; the native local package plus Herdr `pane send-text` entered the command, and subsequent keys were delivered through the client PTY. No installed settings, live user panes, or integration files were modified.
- **NOT RUN:** human keyboard/non-US layout matrix, tmux, Windows Terminal, official integration in a live Herdr session, and native macOS/Windows CI. Terminal-intercepted shortcuts cannot be detected inside Pi. Next: run the portability and human terminal matrix before calling those environments verified.

### 2026-12-09 — Dedicated F7 toggle (Issue #6, FR-29)

- `src/index.ts` shares manual `/diff` open/close behavior with `F7`, including width persistence, focus restoration and same-iteration auto-open suppression. `F6` still opens or focuses. The modal fallback uses a Pi overlay to preserve the draft and cursor; no capture, Git, or prompt-send path was added.
- `src/ui/toggle-shortcut.ts` isolates the Pi keyboard adapter; it leaves built-in keys to Pi and forwards an actual F7 press to Pi's existing extension dispatch first. This avoids Pi's last-registration-wins collisions. The listener is disposed at session shutdown. `src/ui/diff-panel.ts`, README and the changelog document the new key.
- `npm run check`: **PASS** on Arch Linux 7.3.6, Node v26.13.1 — typecheck and 236 tests. Mounted cases verify both focuses, manual close before settle, focus/root restoration, listener cleanup, collision priority, and unchanged fixture Git status/index and draft.
- `python3 tests/pty-smoke.py`: **PASS** with installed Pi 1.8.0 and npm-pinned Pi 1.4.0, fullscreen over an xterm-256color PTY. Verified F7 after `/reload`, toggle from both focuses, 72-column modal, cursor via insertion into the original draft, Ctrl+C/exit and mouse reset. The first run exposed a cursor reset in Pi's inline `custom` restore; the overlay fixes it. Raw ANSI and overlay-covered status text were removed from test assertions in favor of rendered editor text and the diff heading/footer.
- Isolated Pi 1.8.0 collision probes: **PASS** for key routing. `/hotkeys` listed a fixture extension's F7 and the diff's F6; pressing F7 ran the fixture and reported the collision. With Pi's cursor-left mapped to F7, insertion moved left as configured and the diff did not open. F6 opened in both cases. The extra collision probe did not confirm a normal exit under the custom keymap; the standard PTY smoke verified exit with default bindings.
- Isolated Herdr 0.9.5 client PTY → Pi 1.8.0: **PASS** for injected F7 (`ESC [ 18 ~`) from both focuses at 150 outer columns and the modal at 95 outer columns. Verified the visible pane with `herdr pane read --source visible`; draft remained intact. An initial client-stream check missed unchanged draft characters; an exit assertion based on absence of the version banner was inconclusive. No user Herdr session or integration was modified.
- **NOT RUN:** physical terminal/keyboard, manual Herdr with the installed integration, and native macOS/Windows CI. F7 consumed upstream by the terminal cannot be diagnosed by Pi. Next: manual matrix and separately scoped key customization (#7).

### 2026-12-09 — Separate untracked files (Issue #5, FR-28)

- Added the per-user `/diff-settings` toggle (Off by default; version-1 preferences still load). Last iteration, Current, and History share the same presentation path. Tracked files come first; nonempty section headers show file counts and are skipped by navigation, selection, and mouse actions. `C` copies the section headings; `c` and feedback keep their existing formats.
- Classification uses bounded, read-only Git commands at review time, without recapturing on toggle. Staged additions are tracked; prior untracked edits and new untracked files share the same section. Non-Git or failed classification keeps the combined list with a notice. Both sections share the existing limits, with section-specific warnings for known omissions and a warning when missing paths cannot be attributed.
- Test adjustments: the ignored-folder fixture now creates its directory before writing. The file-cap probe now checks that omitted **contents** are not read (only paths are retained for grouping). A boundary test found Shift+Down stopped at a secondary path row; grouped range navigation now skips that row and the section marker.
- `npm run check`: **PASS** on Arch Linux, Node v26.13.1 — clean typecheck, 233 tests passed. Fixture tests cover ignored/excluded files, Git index/status integrity, current/history/iteration classification, toggle/reload/tree restore, wrapping, navigation, and clipboard payloads.
- **NOT RUN:** manual Pi/Herdr and native macOS/Windows CI. Validate the toggle in live Pi/Herdr and run the portability matrix before claiming compatibility for this change. Issues #6 and #7 were not changed.

### 2026-11-27 — External `$EDITOR` opener (`o`), `Current (HEAD)` fallback setting, in-panel search (`/`, `n`/`N`), and shortcut cheatsheet (`H`/`F1`)

**Changed**
- `src/ui/editor-opener.ts` (new), `src/ui/diff-panel.ts`, `src/ui/diff-settings.ts`, `src/ui/dock-width-store.ts`, `src/index.ts`: added `o` hotkey to open the file under cursor at the exact 1-based line in `$VISUAL`/`$EDITOR` (strict workspace containment, missing-file rejection, detached launch for GUI editors like VS Code/Cursor/Zed/JetBrains, clean `tui.stop()`/`tui.start()` suspend-resume for terminal editors like Neovim/Vim/Helix/Nano); updated the empty-capture notice to hint pressing `s` for `Current (HEAD)`; added `Fallback to Current (Git)` (`fallbackToCurrent`, default Off, persisted in `iteration-diff.json`). Committed in `781acf7`.
- `src/ui/diff-panel.ts`: added live in-panel search (`/` typing in footer, `Enter` confirm, `n`/`N` wrapped navigation across file headers/hunks/code rows, `Esc` cancel/clear) and column-safe scrollable shortcut cheatsheet (`H` / `F1`, dismissed via `H`/`F1`/`Esc`/`q` without closing the dock). Committed in `a8acdd5`.
- Tests added: `tests/editor-opener.test.ts`, `tests/diff-search-help.test.ts`.
- `README.md`: documented `o`, `/`, `n`/`N`, `H`/`F1`, and `Fallback to Current (Git)` (preserving the pre-existing uncommitted line-1 edit).

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `npm run check` | Arch Linux, Node v26.13.1 | PASS | `tsc --noEmit` clean; 228 tests passed, 0 failed (10.23s) |
| Native macOS / Windows CI & interactive Pi/Herdr manual validation | Local Linux host | NOT RUN | Automated Linux suite only; cross-platform CI and live Pi/Herdr verification pending |

**Failures / limits / decisions**
- Search matches currently scan visible entries in the panel (file headers + expanded hunks/rows); collapsed files match by path/previousPath until expanded.
- Terminal editor suspension uses Pi's public `tui.stop()` / `tui.start()` / `tui.requestRender(true)` contract; live terminal editor handoff inside Herdr/Pi remains to be validated interactively.

**Next Step**
- Optional push to trigger `.github/workflows/portability.yml` across Linux/macOS/Windows and interactive Pi/Herdr validation.

### 2026-11-27 — Sources, non-Git workspaces, image/template verification, Git status (`g`), FIX/DISCUSS staging, side-by-side (`v`), foldable hunks (`z`/`Z`), and modal fallback

**Changed**
- `src/snapshots/git-ops.ts` (new), `src/snapshots/capture.ts`: added read-only `getGitFileStatuses()` (`committed`, `staged`, `unstaged`, `staged+unstaged`, `untracked`, `ignored`, `not-git` via `git status --porcelain=v1 -z` without mutating Git state), read-only `captureCurrentGitDiff()` (dirty-path `HEAD` vs working tree via `git ls-tree` + `git cat-file --batch` + `captureWorkspacePaths`), and safe non-Git workspace enumeration (`workspaceRoot` + bounded `enumerateNonGitWorkspace` skipping `.git`/`node_modules`/etc. while keeping descriptor/parent/symlink containment). Committed in `950f610`.
- `src/lifecycle/iteration-capture.ts`, `src/lifecycle/pi-lifecycle.ts`: verified idle interactive prompts with image attachments and transformed/templated prompts while keeping late, custom, and extension-sourced starts fail-closed; added bounded per-scope in-memory iteration history (`history`, max 10 windows, cleared on scope invalidation). Committed in `11800a2`.
- `src/review/feedback.ts` (new), `src/diffs/iteration-diff.ts`, `src/ui/diff-panel.ts`, `src/index.ts`: added `ReviewQueue` for multi-snippet `FIX` (`f`) / `DISCUSS` (`?`) staging with optional comments (`m`), clear (`X`), stale tagging, and draft-preserving flush (`a`); added live Git status toggle hotkey (`g`) with per-file badges and header summary; added source cycling hotkey (`s`) across `Last iteration` → `Current (HEAD)` → `History #N`. Committed in `ce51f01`.
- `src/ui/diff-panel.ts`, `src/ui/diff-settings.ts`, `src/ui/dock-width-store.ts`, `src/index.ts`: added Side-by-Side diff view (`v` hotkey + `Side-by-side view` setting, aligned `old | new` columns with Unicode width safety and `a`/`c` parity) and collapsible hunks (`z`/`Z` hotkeys + `Collapse hunks by default` setting, persisted in `iteration-diff.json`). Committed in `87ea44b`.
- `src/index.ts`: added interactive modal fallback via `ctx.ui.custom()` when manual `/diff` or `F6` runs in narrow (`< 90` cols), non-fullscreen regular TUI, or occupied foreign `layoutRoot` environments (never hijacking auto-open or replacing a foreign `layoutRoot`). Committed in `f099ecb`.
- Tests added/updated: `tests/git-ops.test.ts`, `tests/review-feedback.test.ts`, `tests/diff-views-fold.test.ts`, `tests/diff-modal-fallback.test.ts`, `tests/iteration-capture.test.ts`, `tests/lifecycle-capture.test.ts`.
- `README.md`: documented all new hotkeys, settings, features, and removed the resolved collapsible-lines Next steps item (preserving the pre-existing uncommitted line-1 edit).

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `npm run check` | Arch Linux, Node v26.13.1 | PASS | `tsc --noEmit` clean; 222 tests passed, 0 failed (9.59s) |
| Native macOS / Windows CI & interactive Pi/Herdr manual validation | Local Linux host | NOT RUN | Automated Linux suite only; cross-platform CI and live Pi/Herdr verification pending |

**Failures / limits / decisions**
- `gitTopLevel` initially swallowed `enumeration-limit` from the stdout-cap portability test; fixed to rethrow both `capture-cancelled-or-timeout` and `enumeration-limit`.
- `tests/review-feedback.test.ts` initially inherited the host's `PI_CODING_AGENT_DIR`; isolated with `mkdtemp` + `finally` cleanup.
- Auto-open intentionally does not trigger the modal fallback so background completions never hijack focus.
- Pre-existing uncommitted line-1 heading edit in `README.md` preserved and excluded from commits.

**Next Step**
- Run cross-platform CI (Linux/macOS/Windows) and manual Pi/Herdr validation, then prepare the next release tag if desired.

### 2026-11-27 — Real capture and diff engine support (binaries, symlinks, renames, scalable diff/limits, FR-19)

**Changed**
- `src/snapshots/model.ts`: added first-class `BinaryEntry` (`size`, `sha256`, `format`), `detectBinaryFormat()` (magic-byte detection for PNG, JPEG, GIF, WebP, WAV, PDF, ZIP, GZIP, ZSTD, XZ, BZIP2, 7Z, ELF, WASM, Mach-O, SQLite, MP4, OGG, FLAC, MP3, WOFF/WOFF2/OTF/TTF/ICO, BMP, PE), optional `binaries`/`symlinks` maps on `Snapshot`, and `kind: "renamed"` (`previousPath`, `similarity`) + `binary`/`symlink` fields on `FileDelta`. `compareSnapshots()` now tracks binary changes, binary↔text transitions, internal symlink changes/transitions, and detects exact (text/binary/symlink, 100%) and modified text renames (≥50% line-byte similarity, bounded to 200×200 unmatched candidates).
- `src/snapshots/capture.ts`: raised default limits (`maxFiles: 50_000`, `maxFileBytes: 8 MiB`, `maxBytes: 128 MiB`, `maxEnumerationBytes: 16 MiB`, `maxDepth: 64`, `maxMs: 10_000`); added bounded concurrency (16 workers) with exact reserved-byte accounting and live parent/descriptor identity checks preserved. All binary files (including oversized non-PNG binaries up to 64 MiB stream-hashed in 64 KiB chunks with UTF-8 split-tail safe 8 KiB prefix probing) are recorded in `binaries` without consuming text memory or failing with `file-size-limit`. Internal workspace symlinks are recorded in `symlinks` by link target without following links; external symlinks, hardlinks, and special files remain strictly rejected.
- `src/diffs/iteration-diff.ts`: replaced the quadratic DP/250k-cell cap with an interned `Int32Array` diff pipeline: O(N+M) prefix/suffix + disjoint fast path, exact Myers (`d <= 500`), Patience unique-line anchoring (O(U log U) LIS), Myers (1986) linear-space divide-and-conquer middle snake, and lossless block-hunk fallback so difficult files never fail with `Diff unavailable: comparison cells`. Raised viewer ceilings (`files: 500`, `fileBytes: 16 MiB`, `bytes: 128 MiB`, `fileLines: 200_000`, `lines: 500_000`, `rows: 500_000`) and added optional custom limits parameter. Added real structured output for binary deltas, binary↔text transitions (including the text hunk), symlink deltas/transitions, and exact/edited renames.
- `src/ui/diff-panel.ts`: raised virtualized row bounds (`MAX_FILE_ROWS: 25_000`, `MAX_CONTENT_ROWS: 100_000`), added `R` badge and `old → new` secondary path display for renames, `[format · size]` binary summaries and binary count in header line 2, dynamic viewer-limit notice localization, and rename provenance (`renamed from ...`) in `a`/`c` context headers.
- `tests/snapshot-model.test.ts`, `tests/snapshot-capture.test.ts`, `tests/iteration-diff.test.ts`, `tests/diff-panel.test.ts`, `tests/diff-auto-open.test.ts`: updated legacy fallback assertions and added unit/integration coverage for binary metadata/transitions, oversized non-PNG binaries, UTF-8 probe boundary straddling, internal symlinks, exact/edited/binary/symlink renames, 501×501 & 20,000-line diffs, Patience anchoring, linear-space Myers without unique anchors, tight work-budget lossless fallback, and rename/binary UI rendering.
- `README.md`: updated Limitations section to reflect the new capabilities and real ceilings (preserving the pre-existing uncommitted line-1 edit).

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `npm run check` | Arch Linux, Node v26.13.1 | PASS | `tsc --noEmit` clean; 207 tests passed, 0 failed (8.77s); 512-file / 2 MiB capture 219.2 ms (down from 439.3 ms) |
| `lens_diagnostics source=lsp scope=paths` on 4 changed `src/` files | Arch Linux | PASS (types) | 0 errors; 107 auxiliary style warnings only (existing `no-non-null-assertion` / `nested-ternary` style rules) |
| Native macOS / Windows CI & interactive Pi/Herdr manual validation | Local Linux host | NOT RUN | Automated Linux suite only; cross-platform CI and live Pi/Herdr verification pending |

**Failures / limits / decisions**
- First run after refactor caught two real bugs immediately fixed before green: (1) `capture-cancelled-or-timeout` needed `omitted.set(path, reason)` before rethrow to preserve the `cancel-read` portability contract; (2) `MYERS_EXACT_MAX_D = 1500` exhausted `fileWork = 2_000_000` before `findMiddleSnake` could run on 1800×1800 repeated-line diffs — lowering `MYERS_EXACT_MAX_D` to `500` and raising `fileWork` to `4_000_000` restored exact minimal 900/900 edits in ~45 ms.
- Binaries larger than 64 MiB are not stream-hashed (size + format only; identical-size comparison reports `unknown-endpoint`). Text files larger than 8 MiB still produce honest `file-size-limit` partial captures. Fuzzy rename matching is capped at 200×200 unmatched files to bound worst-case work.
- Core engine, UI, and tests committed in `eb4c268`; pre-existing uncommitted `README.md` line-1 heading edit preserved and excluded from commits.

**Next Step**
- Review diff / commit cleanly (excluding the pre-existing `README.md` line-1 change) or proceed to the next fallback front (lifecycle/sources or narrow/non-fullscreen UI fallback).

### 2026-11-14 — Clipboard copy for selections and the whole iteration diff (Issue #4, FR-27)

**Changed**
- `src/ui/diff-panel.ts`: added `c` (copy the current selection, or the cursor row/hunk header when there is no selection) and `C` (copy every file, hunk, and row of the reviewed iteration in panel order, independent of scroll and collapsed state). `formatSelectedContext()` now delegates to a shared `formatEntries()` that preserves every hunk header in display order instead of keeping only the last one; `formatWholeDiff()` reuses the same plain-text shape. `Actions` gained optional `copyText` and `notify`. Copying never creates or clears a selection, moves the cursor or focus, appends to the draft, or closes the dock. Footer hints are appended only when they fit the current width, so existing hints are not lengthened into truncation.
- `src/ui/clipboard.ts` (new): isolated, version-pinned adapter for Pi 1.4.0's fullscreen `copySelection` runtime option (private in the installed pi-tui .d.ts), with capability detection and fallbacks to the native helper `setText` and an OSC 52 write. `true` is the only success result; host failures keep their message, native failures fall through, an unconfirmed OSC 52 write returns "sent, unverified", and payloads over 100,000 encoded characters are refused. Copied text is never logged or persisted.
- `src/index.ts`: wires `copyText: createClipboardWriter(tui)` and a guarded `notify` through `owner?.ui.notify`.
- `tests/diff-copy.test.ts` (new): exact payload parity between `a` and `c`, no ANSI, selection/draft/focus/dock preservation, cursor-row and hunk-header copies, whole-diff inclusion of collapsed files and multiple hunks, meta-notice exclusion, multi-hunk and cross-file selection headers, selection preservation after `C`, oversized whole-diff refusal, synchronous throws, rejections, `false`, missing clipboard, unavailable notice-only files, and width-gated footer hints. `tests/clipboard.test.ts` (new): capability order, false/string/throw results, native success and fallback, OSC 52 encoding, size refusal, failed writes, and empty text.
- `README.md`, `CHANGELOG.md`, `docs/REQUIREMENTS.md` (FR-27): document `c`/`C`, the payload, platform delivery paths, unverified OSC 52 behavior, and OS limits.
- `package.json`, `tests/package-install.test.ts`: version 0.1.3.

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `node --import tsx --test tests/diff-copy.test.ts tests/clipboard.test.ts` | Arch Linux, Node v26.13.0 | PASS | 16 tests, 0 failures |
| `npm run check` | Arch Linux, Node v26.13.0 | PASS | Typecheck clean; full suite 202 tests, 0 failures |

**Failures / limits / decisions**
- Design decisions: `c` without a selection copies the cursor row (or hunk header) as proposed in Issue #4; `C` covers all files of the iteration, not just the current file; copy always emits logical lines, ignoring wrap and collapse; no new setting was added. A dock too narrow for the optional footer hints hides them rather than truncating existing hints; the keys still work.
- The `formatEntries()` refactor also fixes multi-hunk selections losing earlier hunk headers from the `a` payload; `a` and `c` remain byte-identical for the same entries. A hunk-header-only entry now formats a header-only block instead of being dropped, so `a`/`c` on a hunk header have a defined payload.
- Whole-diff copy excludes meta notice rows (such as the no-final-newline marker) and refuses more than 100,000 rows or OSC 52 payloads over 100,000 encoded characters, reporting a warning instead of truncating or overclaiming.
- Real Pi/Herdr interactive copy, macOS `pbcopy`/native helper, native Windows clipboard, and Herdr terminal clipboard passthrough are NOT RUN. Automated evidence covers payload construction and adapter branches only; OSC 52 delivery cannot be verified from Node.
- A pre-existing uncommitted README heading edit (removal of the leading `#`) is preserved in the worktree and excluded from this change's commit.

**Next Step**
- Commit the feature, cut release 0.1.3, publish the tag/release, and close Issue #4. Manual Pi/Herdr clipboard validation remains pending.

### 2026-11-12 — Release 0.1.2: Resolve Issues #1, #2, and #3

**Changed**
- `src/ui/diff-panel.ts`: omit routine technical notices (net snapshot disclaimer, viewer limits, omitted paths count) in normal view (`!this.showDetails`) so empty iterations render a clean, concise notice (`No net changes observed in this iteration.`). Details remain accessible on demand via `d` or title-bar click (Issue #1).
- `src/ui/dock-width-store.ts`, `src/index.ts`: persist `Wrap long lines` (`wrapLines`) per user in `<agent-dir>/iteration-diff.json` across sessions and workspaces, with fail-closed validation for legacy/corrupted files (Issue #2).
- `src/index.ts`: auto-close the open dock immediately upon receiving user input (`pi.on("input")`), reclaiming full conversation width for the next agent run (Issue #3).
- `package.json`, `CHANGELOG.md`, `README.md`, `docs/REQUIREMENTS.md`: bump version to `0.1.2`, document auto-close behavior and per-user wrapping persistence.
- `tests/diff-panel.test.ts`, `tests/diff-auto-open.test.ts`, `tests/diff-maximized.test.ts`: add comprehensive tests for clean empty-state notices, cross-session `wrapLines` persistence, and auto-dismissal on user message.

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `npm run check` | Linux, Node v26.13.0 | PASS | Typecheck clean; full suite: 186 tests passed, 0 failed |

**Next Step**
- Commit and tag v0.1.2, close GitHub issues #1, #2, #3, and publish release.

### 2026-10-28 — Install local auto-open fix for user validation

- User authorized installation update, with push deferred until explicit approval.
- Installed Git checkout fast-forwarded from `1e30bf9` to local `c672f1a` using the development repository as fetch source; no push performed.
- Verified installed capture source matches its commit. SHA-256 checks confirm existing modified `package-lock.json` and global preferences were preserved unchanged.
- Installed-checkout regression execution BLOCKED: development dependency `tsx` is not installed there; no dependencies added. Development checkout already passed typecheck and all 159 tests.
- User must `/reload` or restart Pi before testing a fresh iteration. Interactive validation pending; do not run a remote package update before this local commit is published.

### 2026-10-28 — Binary assets no longer block opt-in auto-open

**Changed**
- `src/snapshots/capture.ts`: preserve explicit binary/non-UTF-8 omissions without treating them as capture failures; all other error classifications and auto-open guards remain unchanged.
- Regression tests cover binary assets with automatic opening, editor focus/draft preservation, text-only complete deltas, and partial text/binary transitions without invented additions/deletions.
- `README.md` and `docs/RESEARCH.md`: document text-only completeness and omission limits.

**Executed tests**
- Before fix: two new targeted tests FAIL, reproducing the blocked opening and binary capture issue.
- `npm run check`: PASS, typecheck and 159 tests, 0 failures; Arch Linux, Node v26.12.0.
- Real repository snapshot: PASS, no capture issues, self-comparison complete, screenshot remains explicitly omitted as `binary-or-encoding`.
- Active LSP diagnostics on three changed TypeScript files: no type errors; four existing auxiliary style findings in unchanged capture code.

**Limits / next step**
- Interactive Pi/Herdr and native macOS/Windows validation NOT RUN for this fix. Binary contents/changes remain outside text review.
- Architect review BLOCKED: no architect spawning tool is exposed and intercom lists no peer sessions.
- Installed extension and global preferences were not modified. Reload alone does not install workspace changes; update the installed package after this fix is available from its source.
- Pre-existing untracked `scripts/` remains untouched and excluded.

### 2026-10-27 — Fix settings persistence regression and restore width on re-enabling Remember

**Changed**
- `src/index.ts`: when re-enabling `Remember dock width` (from Off to On) during settings adjustment, restore `savedWidth.dockWidth` immediately if at default (45%), preventing premature overwrites.
- `src/index.ts`: gate live `saveWidth` during settings callbacks to explicit `autoOpen` changes; defer general width/remember persistence to settings confirmation/close. Fixes `0.45 !== 0.49` assertion failure in cross-session persistence test.

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `npm run check` | Arch Linux, Node v26.12.0 | PASS | Typecheck and full suite: 157 tests passed, 0 failed |

**Failures / limits / decisions**
- Real Pi/Herdr restart and native macOS/Windows validation NOT RUN.
- Local `~/.pi/agent/iteration-diff.json` reflects `@v0.1.0` installed in Pi; local workspace changes require package update or `-e` test to modify user agent dir.

**Next Step**
- Retain the pending manual Pi/Herdr validation matrix.


**Changed**
- `src/index.ts`: when `/diff-settings` closes with inherited `Auto-open` still On and the local JSON lacks that field, save it locally. This preserves a branch's existing opt-in even when the user enters settings without changing the On/Off value.
- `tests/diff-auto-open.test.ts`: cover legacy local JSON plus branch `Auto-open: On`, then verify that opening and closing settings adds `"autoOpen": true`.

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `node --import tsx --test tests/diff-auto-open.test.ts` | Arch Linux, Node v26.12.0 | PASS | 15 tests passed, including legacy JSON migration |
| `npm run check` | Arch Linux, Node v26.12.0 | PASS | Typecheck and full suite: 157 tests passed, 0 failed |

**Failures / limits / decisions**
- Real Pi/Herdr restart and native macOS/Windows validation NOT RUN.

**Pending Test**
- None for this automated regression; real Pi/Herdr persistence remains unverified.

**Next Step**
- Retain the pending manual Pi/Herdr validation matrix.

### 2026-10-27 — Large diff investigation / initial measurement

**Measured**
- User-provided `documentacion-QA.html` in its original workspace: 205,838 bytes and 4,390 newline characters. The file was not copied into this repository or modified.
- In-memory comparison with four synthetic edits near lines 76, 456, 981 and 1031: 205,838 / 205,910 bytes, 4,391 split lines; current viewer immediately returns the 256 KiB notice in 0.59 ms (Node v26.12.0, Arch Linux). This measures rejection, not comparison performance.
- A separate in-memory bounded Myers **distance-only prototype** on those inputs found edit distance 8 with 4,430 counted operations in 0.40 ms. It does not generate hunks, test worst cases, measure allocations, or constitute production code.
- Both versions together exceed the viewer byte limit and their combined line count exceeds its 2,000-line limit; the file itself is below the capture engine's 1 MiB per-file limit. The screenshot's `file-size-limit` notice does not establish that this particular file exceeded that capture limit.

**Next step / limits**
- Implemented bounded Myers fallback for dispersed edits; retain only generated hunks after comparison. Viewer limits are now 1 MiB and 12,000 lines for both endpoints combined; aggregate limits and work bounds remain. Snapshot capture remains limited to 1 MiB per file.
- Real file with four synthetic in-memory edits: actual viewer produced 4 additions, 4 deletions, 4 hunks, 36 rows and exact old line numbers 76/456/981/1031 in 9.72 ms on Node v26.12.0 / Arch Linux. This is one local run, not a benchmark guarantee.
- `npm run check` PASS (including pre-commit rerun): typecheck and 156 tests, including synthetic large-file capture integration, insertion/deletion, repeated lines against an independent LCS, and comparison/size limits.
- Initial edit briefly produced TypeScript syntax errors during implementation; corrected before checks. The real before version and real interactive Pi/Herdr test were not measured; native macOS/Windows validation for this change NOT RUN. The 1 MiB capture and combined-view limits still reject larger files explicitly.
- Architect review unavailable in this harness (no architect spawning tool); required independent review remains pending. Existing untracked `scripts/` is outside this change and excluded from the commit.


### 2026-10-27 — Persist auto-open locally

**Changed**
- `src/ui/dock-width-store.ts`, `src/index.ts`: save explicitly toggled auto-open in the existing local agent preferences file; read legacy files and preserve branch fallback until toggled. Width changes retain the preference.
- `tests/diff-auto-open.test.ts`: exercise opt-in and opt-out across fresh extension sessions and workspaces, including focus preservation and local precedence over an old branch.
- `README.md`, `docs/REQUIREMENTS.md`, `docs/milestones/M3.5.md`: document the revised persistence scope.

**Executed Tests**
| Command | Environment | Result | Evidence |
|---|---|---|---|
| `npm run check` (first) | Arch Linux, Node v26.12.0 | FAIL | One test expected the previous storage warning text; assertion updated. |
| `npm run check` (rerun and pre-commit) | Arch Linux, Node v26.12.0 | PASS | Typecheck; 152 tests passed on each run. |

**Limits / next step**
- Real Pi/Herdr manual restart NOT RUN; native macOS and Windows NOT RUN for this change.
- Large-file capture and viewer limits remain unchanged; address separately.
- Pre-existing untracked `scripts/` is outside this task and excluded from the commit.


**Project:** `pi-iteration-diff`
**Last Updated:** 2026-10-23
**General Status:** `M1 ACCEPTED — CROSS-PLATFORM CI PASS`
**Active Milestone:** M1 closed; stopped before M2; UI frozen
**Product Version:** 0.0.0 private; synthetic prototype, not product.

## 1. Status Summary

- **Completed in this block:** local API research; minimal scaffold; manual synthetic dock `/m0-diff`, normalized keyboard/mouse selection, editor append, and cleanup.
- **Executed tests:** `npm run check` PASS (14 tests: 6 UI + 5 SDK stream + 3 SDK HTTP). No new PTY; human tests received via operator report, not simulated.
- **Human validated:** dock, mouse/ranges, functional/visual focus, and append without autosend in direct Pi and Herdr; H7 sidebar/split/zoom and H8 resize/reload/new/resume confirmed PASS by operator.
- **Corrected and revalidated:** theme visual accent indicator, without modifying editor; test and human confirmation PASS.
- **Extended lifecycle:** loopback HTTP 429→200, real bash abort, and SDK persistent restore PASS. Iteration contract documented, without confusing grouped queues with individual request.
- **Approved final decision:** ADR-003; user provisionally accepts individual unavailability of batched windows and joint diff differentiated from Last iteration. Without attribution guarantee. Literal drag DEFERRED to M3 without removing FR-16.
- **M0 closed:** final matrix and closing minutes in `M0.md`; feasibility and design not reopened.
- **M1 functional audit accepted:** 42/42 historical PASS. Subsequent mandatory correction: shared Linux/macOS/Windows engine implemented; cross-platform certification pending real CI. Local gate and particular guarantees at the end and in `M1.md`; no local PASS equals macOS/Windows/ubuntu-latest.
- **Stop:** without M2, definitive viewer, hunks, history, or drag/drop. No new Pi/Herdr human tests.

## 2. Documentary Deliverables (2026-10-22)

| File | Result | Validation |
|---|---|---|
| `RESEARCH.md` | Verified references, hypotheses, risks, and provisional decisions | Drafting completed; local tests NOT executed |
| `research/CLAUDE_CODE_DIFF.md` | Documentary research on Claude Code `/diff` system (`mods/diff`) | Drafting completed; verifiable sources and M1+ recommendations |
| `AGENTS.md` | Instructions, architecture, limits, future commands, DoD | Drafting completed; project commands DO NOT exist yet |
| `REQUIREMENTS.md` | FR/NFRs, BDD cases, roadmap, and gates | Drafting completed; acceptance pending |
| `PROGRESS.md` | Log and template for upcoming agents | Initial file created |

## 3. Roadmap — Real Status

| Milestone | Status | Evidence / Pending Criterion |
|---|---|---|
| M0 Feasibility | **CLOSED / PASS** | 14/14 PASS; H3/H7/H8 confirmed by operator; ADR-003 approved; pending product items explicitly deferred |
| M1 Snapshots | **CLOSED / PASS (CROSS-PLATFORM CI PASS)** | Run 40018853023 (commit 116b6a8): ubuntu 56/56, macos 55/56 (1 skip procfs), windows 54/56 (2 skips procfs + bash-abort); tsc + clean checkout. Engine and ADR-003 certified |
| M2 Viewer | **CLOSED / PASS** | Dock 45%, interactive resize, two-line inline explorer, unified hunks, compact header/footer (97/97 tests pass) |
| M3 Selection and Context | **CLOSED / PASS** | Keyboard/mouse selection, hunk selection, [path \| diff \| old:X \| new:Y] format, append with 'a' to native editor without auto-send (97/97 tests pass) |
| M4 Herdr/Robustness | **NOT STARTED** | e2e matrix + cleanup + performance |
| M5 Distribution | **NOT STARTED** | Installable package, README, CI, release |

## 4. Test Evidence and Verifications

### Envisioned Commands — Prior Initial Registration to Spike

Historical state; current results in M0 entry at end.

| Envisioned Command | Status | Reason |
|---|---|---|
| `npm run typecheck` | NOT RUN | Scaffold and `package.json` missing |
| `npm test` | NOT RUN | Test suite missing |
| `npm run check` | NOT RUN | Combined script missing |
| `pi --tui-mode fullscreen -e ./src/index.ts` | NOT RUN | Implementation and local Pi environment missing |

### Pending Manual Tests

- [ ] Pi fullscreen, without Herdr: right panel, editor, focus, and resize.
- [ ] Pi inside Herdr: mouse drag/select, independent scroll, editor, and pane resize.
- [ ] Pi inside Herdr: zoom, detach/reattach, and session restore.
- [ ] `/reload`, `/new`, `/resume`, `Ctrl+C`, panel close.
- [ ] Compatibility/collision with other extensions' `/diff` and `layoutRoot`.
- [ ] Baseline dirty, two requests, `bash` changes, and staging intact.
- [ ] Select multiple lines from different files, preserve draft, no autosend.
- [ ] Literal drag-and-drop to editor; log evidence if terminal/multiplexer prevents it.

## 5. Current Open Risks

| ID | Severity | Risk | Next Action |
|---|---|---|---|
| R-01 | High | Pi internal APIs for split may change | Spike and adapter isolation |
| R-02 | High | Herdr intercepts mouse/drag | Real test matrix |
| R-03 | High | Demarcation of one request vs multiple turns | Instrument lifecycle before engine |
| R-04 | High | Incomplete/costly filesystem captures | Design secure scope and measure |
| R-05 | Medium | Editor API may overwrite draft | Editor spike + tests |
| R-06 | Medium | Conflicts with `/diff`/layout extensions | Test joint load and fallback |

## 6. Concrete Plan of Next Agent (M0)

1. Read `AGENTS.md`, `REQUIREMENTS.md`, and `RESEARCH.md` completely; do not start with cosmetic UI.
2. Inspect environment and log versions: `node --version`, `npm --version`, `pi --version`, `herdr --version` (if installed); note terminal, operating system, TUI mode, and relevant extensions.
3. Confirm in real Pi availability/typing of events (`input`, `before_agent_start`, `agent_settled`, session) and secure method of writing to editor.
4. Implement minimum layout spike with **single owner**, clean close, and resize. Measure behavior with and without another extension using root.
5. Implement selection spike with mouse + keyboard and action of attaching snippet to editor **preserving** draft; repeat inside Herdr.
6. Test drag-and-drop from panel to editor; document real result and whether it requires new API or UX fallback.
7. Only then, decide final ADRs and create scaffold `package.json`, scripts, and first unit test; update M0 status.

**Do not create a complex snapshot architecture before demonstrating fundamental TUI capabilities.**

## 7. Mandatory Format for Future Entries

Upon finishing each development iteration, append at the end:

```markdown
### YYYY-MM-DD — Mx / brief description

**Changed**
- `path/to/file.ts`: concrete description

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `npm run check` | Node vX, OS Y | PASS/FAIL/BLOCKED/NOT RUN | relevant stdout / log file |

**Failures / limits / decisions**
- Exact risk or problem; do not hide regressions.

**Pending Test**
- Pending automated or manual case.

**Next Step**
- Only prioritized action of next milestone or current correction.
```

Do not replace historical evidence with general phrases like "tests OK." Do not claim PASS without real execution. Close each milestone when it meets its gate; do not continue refining unnecessarily.

### 2026-10-22 — M0 / first iteration: local APIs and synthetic dock

**Changed**
- `package.json`, lockfile, `tsconfig.json`, `.gitignore`: private scaffold, TS strict,
  typecheck/test/check scripts, pinned Pi/TUI 1.4.0; dev dependencies only.
- `src/index.ts`: experimental commands `/m0-diff`, `/m0-events`; does not register product
  `/diff` or `/iteration-diff` yet. Dock explicit only; bounded events in memory
  without prompts/code. TUI access via empty widget public factory and dispose.
- `src/ui/layout-adapter.ts`: single internal boundary for root/focus, composition with
  native root intact, rejection of unknown ownership, idempotent and conditional cleanup.
- `src/ui/feasibility-panel.ts`: three synthetic lines, keyboard/mouse range,
  explicit draft append, without send. Crossed release diagnostic only, not drop.
- `tests/feasibility.test.ts`: real TUI renderer with simulated terminal; five cases.
- `tests/pty-smoke.py`: installed CLI in temporary PTY/agent dir/workspace;
  without discovered extensions, credentials, model. Does not save real transcript.
- `M0.md`: commands, pending human steps, and limits. `RESEARCH.md`: public/internal
  API correction, lifecycle findings, and still conditioned ADRs.

**Environment**
- Local date 2026-10-22 (UTC-03); Linux 7.2.11-arch1-1; Node v26.12.0; npm 12.2.1.
- Installed Pi 1.4.0; Herdr 0.9.5; official Pi integration v9 `current`.
- Harness: `TERM=xterm-256color`, `TERM_PROGRAM=herdr`, bash stdin without TTY.
- Smoke: synthetic PTY 120×30, TERM xterm-256color, HERDR_* removed; NOT human
  terminal test or Herdr mouse transit. Suite uses viewport 120×24 and 45×24.

**Effectively Executed Tests**

| Command / case | Result | Evidence / Scope |
|---|---|---|
| `node --version`, `npm --version`, `pi --version`, `herdr --version` | PASS | Prior versions |
| `herdr integration status` | PASS | Pi v9 current; no integration modified |
| `pi --help` | PASS | Supports `--tui-mode fullscreen -e` and discovery isolation |
| `npm install --offline --ignore-scripts --no-audit --no-fund` | FAIL | ENOTCACHED: tsx 4.23.15 tarball missing |
| `npm install --ignore-scripts --no-audit --no-fund` | PASS | 123 packages; no lifecycle scripts; dev npm access only |
| First `npm run typecheck` | FAIL | Overload `pi.on` with union and callback narrowing; corrected with explicit logs and shared cleanup |
| Initial fake terminal diagnostics | FAIL | `drainInput` required by npm types; implemented async no-op |
| `npm run check` (three complete executions) | PASS | tsc without errors; 5/5 tests, 0 failures; last suite duration ≈382 ms |
| `python3 tests/pty-smoke.py` (three executions) | PASS | CLI starts without auto-opening, explicit visible dock, append reaches editor and renders draft, reload/close commands, exit 0 and mouse reset |
| SGR press/drag/release via real TUI | PASS | Range [0,2], release with negative x reaches panel; next press restarts selection; draft intact |
| Resize 120→45→120, keyboard/focus and Unicode columns | PASS | Panel hidden/restored, focus returns to editor; tabs expanded visually only, emoji/combining and column truncation |
| Foreign root, double mount, and conditional restore | PASS | Rejects incompatible root, does not step on subsequent owner; regular rejected with explicit error |
| SHA-256 npm vs real installation | PASS | tui-alt-screen/tui/h-stack/stack and interactive-mode/chat-viewport match; renderer hash in RESEARCH |
| `lens_diagnostics source=lsp scope=paths` (5 files) | PARTIAL | 0 diagnostics; 2 clean confirmed, 3 inconclusive by silent server. tsc is type evidence, not LSP cache |
| Architect prior to plan and final review of 6 files | PASS (review) | Demanded lifecycle, conditional ownership, and not equating selection/drop; final review without new blockers. Did not re-run tests |
| `git status --short`, `git diff`, `git diff --cached`, `git log -1` | PASS / limit | Repo without commits; original docs already untracked; empty index pre/post; no staging/commits |

**Mandatory Matrix Still Pending**

| Case | Status | Reason / Next Experiment |
|---|---|---|
| Pi common terminal, human interaction | BLOCKED in this harness | Bash without human TTY; automated PTY does not substitute visual/physical validation |
| Physical mouse inside Herdr, sidebar/split/zoom/detach/reattach | BLOCKED in this harness | Human client or Herdr test instance not exercised; installed binary does not prove compatibility |
| Runtime coexistence with official integration | NOT RUN | Full static read: does not touch layout; not loaded in isolated smoke |
| Scroll/wheel and physical selection; extreme height | NOT RUN | Suite covers width, not full manual matrix |
| `/new`, `/resume`, and layout extension coexistence | NOT RUN | Suite tests foreign root, not joint load or real session change |
| Real lifecycle write/edit/bash + queues/retry/abort | NOT RUN | Probe implemented and source inspected; controlled traces with authorized model missing |
| Literal drag/drop to editor | NOT RUN | Crossed release tested with synthetic SGR only; without hit-test/editor or physical evidence |
| Product `/diff` collision | NOT RUN | Spike registers `/m0-diff` only; product command final implementation in M2 |

**Failures / limits / decisions**
- M0 remains **partial**; all criteria not yet met and does not advance to M1.
- `before_agent_start` occurs after compaction and other handlers may have effects;
  baseline prior to all of them not guaranteed. Steering/follow-up require explicit contract.
- Editor not reimplemented, global installation/config, integration files,
  Herdr states, or Git index not touched. Dependencies use network only for dev installation.
- PTY verifies ANSI markers and command sending; does not interpret full screen,
  does not certify absence of artifacts or total reload semantics.
- Root recognition is specific to verified structure of Pi 1.4.0, not stable
  ownership API. Current safe fallback: warning and do not mount. Cursor/undo uncertified.
- No commit: repository without history with four original docs already untracked;
  prior user files not included nor mixed initial commit created.

**Next Step**
- Execute human matrix of `M0.md` in common terminal and test Herdr, and log
  `/m0-events` for controlled run with tools/queues/retry/abort. Resolve
  iteration contract and confirm ADR before closing M1. No snapshots/M1 yet.

### 2026-10-25 — M5 / real product screenshot for README

**Changed**
- `docs/assets/iteration-diff-demo.png`: authentic, unedited product screenshot of Pi inside Herdr (1920×1080) displaying the side-by-side dock with 4 files, expanded hunks, line numbers, active selection (`Sel: old:1-8, new:7-16 (10 lines)`), and appended diff excerpt in the native editor draft without modifying Git state.
- `README.md`: added image reference `![pi-iteration-diff demo](docs/assets/iteration-diff-demo.png)` below initial description.
- `docs/milestones/PROGRESS.md`: recorded screenshot artifact, test validation, and environment verification.

**Environment**
- Local date 2026-10-25 (UTC-03); Linux 7.2.11-arch1-1; Node v26.12.0; npm 12.2.1.
- Pi 1.4.0; Herdr 0.9.5; Hyprland 0.56.2; Kitty terminal (1920×1080 monitor, scale 1.2).

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `npm run check` | Node v26.12.0, Arch Linux | PASS | 151 tests pass, 0 fail; tsc clean (11.4s) |
| `test -f docs/assets/iteration-diff-demo.png` | Arch Linux | PASS | File exists; 1920×1080 PNG, 866 KiB |
| Real Pi inside Herdr session | Arch Linux / Herdr 0.9.5 | PASS | Live interactive execution in isolated demo workspace (`/home/agus-hy/Documentos/pi-diff-demo`), clean TUI fullscreen without third-party extensions, diff dock expanded with multiline selection and draft append |

**Failures / limits / decisions**
- Pi was launched with `--no-extensions --no-skills --no-mcp --no-context-files --no-prompt-templates` to eliminate visual noise from third-party plugins (ponytail, disambiguator, pi-lens linter warnings) and highlight core product functionality.
- Screenshot was captured authentically directly from Herdr without simulated mockups or image tampering.

**Pending Test**
- None for documentation and assets.

**Next Step**
- Continue with M5 release checklist or tag preparation.

### 2026-10-28 — Dotfiles auto-open scope regression

**Changed**
- Metadata-only inspection in `~/Documentos/dotfiles` found 12 oversized PNG files (10 in `assets/wallpapers/`, two in `yazi/.config/yazi/flavors/`) and two internal symlinks (`kitty/.config/kitty/themes/active.conf`, `micro/.config/micro/colorschemes/kitty-sync.micro`). No contents were printed and the repository was not modified.
- `src/snapshots/capture.ts`: bounded PNG signature probe after verified open, with post-read identity/parent checks; links count as scoped omissions only when their internal relative target was independently captured as text. All other size/type/read/identity/cancellation failures remain partial.
- `src/snapshots/model.ts`: symlink creation/removal/retargeting and link-to-text transitions remain unknown endpoints, not confirmed creations/deletions. Regression tests in `tests/snapshot-capture.test.ts` and `tests/diff-auto-open.test.ts` cover the paths, focus/draft, oversized text, external/uncaptured links and a link replacement race. `README.md` and `docs/RESEARCH.md` record scope and limits.

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `node --import tsx --test tests/snapshot-capture.test.ts tests/diff-auto-open.test.ts tests/snapshot-model.test.ts` | Arch Linux, Node v26.12.0 | PASS | 30 tests; targeted pre-final run |
| `npm run check` | Arch Linux, Node v26.12.0; Pi 1.4.0, Herdr 0.9.5 installed | PASS | Typecheck and 162 tests, 0 failures |
| Two read-only snapshot comparisons of dotfiles (`maxMs: 10000`) | Arch Linux | PASS | Both `issues=[]`; 121 captured text paths; identical delta `complete`, 0 changes; no code contents logged |
| Live Pi/Herdr request with changed `style.css` and opt-in auto-open | Installed checkout still c672f1a | NOT RUN | Installation update requires explicit authorization and Pi reload/restart |
| Native macOS / Windows on this change | Local Linux host | NOT RUN | No CI run for this change |

**Failures / limits / decisions**
- Existing user modification at the top of this log (local-installation note) and untracked `scripts/` were present before this block and preserved. No global preferences, installed extension, Herdr integration, Git index in dotfiles, or push changed.
- PNG magic establishes a binary (non-UTF-8) prefix, not a complete PNG parser; those file changes and symlink metadata changes without retargeting are outside text review. Node identity checks do not guarantee exclusion of adversarial ABA races.
- Architect review not available: intercom listed no architect peer and no spawn tool exposed. Manual Pi/Herdr focus/resize/closure and real dotfiles iteration NOT RUN; automated focus and draft checks are not physical interaction evidence.

**Next Step**
- Request authorization for installed-extension update, then manually reload Pi and run a fresh dotfiles iteration with auto-open, editor focus and draft checks. Do not declare the live case resolved from automated evidence alone.

### 2026-10-28 — Suppress empty opt-in auto-open

**Changed**
- `src/index.ts`: an automatic opening now additionally requires a nonempty net file delta; manual `/diff` and an already open dock retain their existing empty-result behavior.
- `tests/diff-auto-open.test.ts`: a Git commit of staged pre-existing content and a conversation-only iteration keep a closed dock closed; manual empty review, existing dock refresh, later edits, editor focus and draft preservation are verified.
- `README.md` and `docs/REQUIREMENTS.md`: document the new empty-iteration behavior and reason.

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `node --import tsx --test tests/diff-auto-open.test.ts` before fix | Arch Linux, Node v26.12.0 | FAIL (expected) | Commit-only fixture opened 1 dock instead of 0 |
| `node --import tsx --test tests/diff-auto-open.test.ts` after fix | Arch Linux, Node v26.12.0 | PASS | 19 tests, 0 failures |
| `npm run check` | Arch Linux, Node v26.12.0 | PASS | Typecheck and 164 tests, 0 failures |

**Failures / limits / decisions**
- Push was not simulated: commit-only fixture proves Git metadata changes alone do not change the captured file contents. Screenshot behavior may include an already open panel; this change deliberately does not close it.
- Interactive Pi/Herdr tests and native macOS/Windows CI for this change NOT RUN; installed extension not updated, no push. Existing user-modified progress header and untracked `scripts/` preserved.
- Architect review unavailable: no architect spawning tool or peer in intercom.

**Next Step**
- After explicit authorization, install the new local commit and test a fresh commit/push-only request and a conversation request in Pi/Herdr, with both closed and already open dock states.

### 2026-10-28 — Authorized push and installed checkout update

**Changed**
- User explicitly authorized a Conventional Commit, push, and installation update. Implementation already committed in `bf6d5af` and `63fd238`; pushed `main` from `1e30bf9` to `63fd238` on `origin` without force.
- Installed Git checkout at `~/.pi/agent/git/github.com/agmonetti/pi-iteration-diff` fast-forwarded from `c672f1a` to `63fd238` via local development repo. Existing modified installed `package-lock.json` and global `iteration-diff.json` preferences retained identical SHA-256 values before and after; no Herdr integration touched.

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `npm run check` | Arch Linux, Node v26.12.0 | PASS | Typecheck; 164 tests, 0 failures, before push |
| `git ls-remote origin refs/heads/main`; `git push origin main` | GitHub remote | PASS | Remote matched local tracking SHA `1e30bf9` before push; non-force fast-forward to `63fd238` |
| `git fetch <development checkout> main`; `git merge --ff-only FETCH_HEAD` in installed checkout | Pi 1.4.0 package checkout | PASS | Detached installed HEAD advanced `c672f1a` → `63fd238`; only pre-existing modified lockfile remains |
| Interactive Pi `/reload` and real dotfiles iteration | Running user session | NOT RUN | Checkout update alone does not reload already running Pi; manual validation needed |

**Failures / limits / next step**
- No installed dependencies changed. The installed checkout has no `tsx` development dependency: installed-checkout test suite NOT RUN; development checkout gate passed. Native macOS/Windows CI and Pi/Herdr manual matrix NOT RUN for these changes.
- Existing user-modified header in this log and untracked `scripts/` remain outside commits. Ask user to `/reload` or restart Pi, then validate a fresh dotfiles edit, commit/push-only iteration and conversation, confirming focus and draft preservation. Do not infer the live behavior from checks alone.

### 2026-11-10 — Maximized full view via `/diff-settings` (FR-24)

**Changed**
- `src/ui/layout-adapter.ts`: `ResizableDockRoot` gains an opt-in maximized state and a focus probe installed by `mountDock`; while the dock holds focus and the terminal is at least 90 columns, the native column is hidden (`visible` callback) and the dock basis spans the full width. `resizeBy`/`setDockWidth` are inert while maximized; the stored 30–60% ratio is never rewritten. `focusPanel`/`focusEditor`/native-focus now request a render so the layout switches immediately.
- `src/ui/diff-settings.ts`: new `maximized` preference (default Off) with item, toggle and arrow handling; `parseSettings` accepts legacy payloads without the field and rejects non-boolean values.
- `src/ui/dock-width-store.ts`: `SavedDockWidth` persists optional `maximized` with validation; legacy files load unchanged.
- `src/index.ts`: `mountDock` receives the initial maximized state; settings changes apply it live, persist it in the branch entry and in the local JSON alongside `Auto-open`; `restore()` adopts the saved value across branches and sessions.
- `tests/diff-maximized.test.ts` (new): full-width rendering while focused with Esc restore, narrow fallback below 90 columns, effective-state gating and inert resizing, legacy/invalid settings payloads, settings UI toggle, and store round trip including legacy and invalid files.
- `tests/diff-auto-open.test.ts`: end-to-end opt-in through `/diff-settings`, JSON persistence, focus-linked full view with draft preservation, and survival across branches.
- `README.md`, `CHANGELOG.md`, `docs/REQUIREMENTS.md` (FR-24): document the behavior, persistence, and the Herdr ceiling (Pi pane; Herdr zoom covers the rest of the window).

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `npx tsc --noEmit` | Arch Linux, Node v26.13.0 | PASS | Typecheck clean |
| `node --import tsx --test tests/diff-maximized.test.ts tests/diff-auto-open.test.ts` | Arch Linux, Node v26.13.0 | PASS | 26 tests, 0 failures (including the new end-to-end case) |
| `npm run check` | Arch Linux, Node v26.13.0 | PASS | Typecheck and full suite: 171 tests passed, 0 failures |

**Failures / limits / decisions**
- Design decision: maximized applies only while the dock holds focus; `Esc` or editor focus always restores a visible conversation and editor. An always-full layout would leave the editor focused but hidden, so keystrokes would land in an invisible draft.
- Mouse clicks on the hidden native area are impossible while maximized (no native columns remain), so native focus is reached only via `Esc`, matching the existing focus contract.
- In Herdr the maximum is the full Pi pane; Herdr's sidebar, tabs, and status bar belong to Herdr, and its own zoom feature covers the rest of the window. Documented in README/FR-24.
- Interactive Pi/Herdr manual validation for this feature NOT RUN; native macOS/Windows CI for this change NOT RUN.
- Architect review unavailable in this harness (no architect spawning tool), consistent with previous entries.

**Pending Test**
- Manual matrix: Pi fullscreen and Pi inside Herdr with `Maximized full view` On — F6 focus fills the pane, `Esc` restores layout and draft, `/diff-settings` toggle round trip, resize below/above 90 columns, and Herdr zoom coexistence.

**Next Step**
- User validates interactively after `/reload`; push/install of this change requires explicit authorization per the established policy.

### 2026-11-11 — Auto-open + Maximized opens the dock focused on the full view

**Changed**
- `src/index.ts`: `open()` returns the mounted handle; when `Auto-open after iteration` fires with `Maximized full view` enabled, the auto-opened dock takes panel focus so the full view applies immediately. Rationale recorded in code: without the focus move, the maximized layout would hide a still-focused editor and keystrokes would land in an invisible draft. Manual `/diff`/`F6` behavior is unchanged (they already focus the dock), and with Maximized Off auto-open still never steals focus.
- `tests/diff-auto-open.test.ts`: new case — branch entry with `maximized: true` and Auto-open On; auto-open focuses the dock at full width (stored ratio untouched), `Esc` returns to the editor at the stored width, draft preserved.
- `README.md`, `CHANGELOG.md`, `docs/REQUIREMENTS.md` (FR-24): document the auto-open interaction.

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `npx tsc --noEmit` | Arch Linux, Node v26.13.0 | PASS | Typecheck clean |
| `node --import tsx --test tests/diff-auto-open.test.ts tests/diff-maximized.test.ts` | Arch Linux, Node v26.13.0 | PASS | 27 tests, 0 failures |
| `npm run check` | Arch Linux, Node v26.13.0 | PASS | Typecheck and full suite: 172 tests passed, 0 failures |

**Failures / limits / decisions**
- Design decision: the maximized auto-open focus move is a deliberate exception to "auto-open does not steal focus", consented by the explicit Maximized opt-in; with Maximized Off the original invariant holds unchanged.
- First user report (`/diff-settings` overlay showed the dock un-maximized) was the focus-linked design working as implemented; this change addresses the auto-open gap the user identified. F6/click maximization was not yet independently confirmed in the user's live Pi/Herdr environment.
- Native macOS/Windows CI for this change NOT RUN.

**Pending Test**
- Live user validation: fresh auto-opened iteration fills the pane, Esc restores editor and draft, F6 toggling, Herdr zoom/mouse coexistence.

**Next Step**
- Commit, fast-forward the installed checkout again, and ask the user to `/reload` and validate.

### 2026-11-11 — Maximized pane now truly fills the width (stale basis fix)

**Changed**
- `src/ui/layout-adapter.ts`: root cause found — Pi's layout engine (`pi-tui/dist/layout.js`) resolves stacks via `getLayoutNode`, evaluating `visible` flags and consuming each entry's `basis` directly, and never calls `Stack.render()`. The previous per-render basis recomputation therefore never ran in real Pi: after a focus change the layout used a stale basis (the user's stored 60%), hiding the native column while leaving the dock narrow and left-aligned with dead space to the right. The dock basis is now refreshed inside the native column's `visible` callback, which the engine always evaluates before allocation, so maximized/full/narrow widths are computed from live focus and viewport state at layout time.
- `tests/diff-maximized.test.ts`: the full-width test now asserts the rendered heading starts at column 0 and its file count sits at the full-width right edge (`> 100` at 120 columns); regression verified by temporarily removing the sync (test FAIL, stale 54-column dock) and passing again with the fix.
- `docs/milestones/PROGRESS.md`: this entry.

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `node --import tsx --test tests/diff-maximized.test.ts` without the sync (temporary revert) | Arch Linux, Node v26.13.0 | FAIL (expected) | Heading count at stale position; reproduces the user screenshot |
| `npx tsc --noEmit` + `node --import tsx --test tests/diff-maximized.test.ts` with the fix | Arch Linux, Node v26.13.0 | PASS | 6 tests, 0 failures |
| `npm run check` | Arch Linux, Node v26.13.0 | PASS | Typecheck and full suite: 172 tests passed, 0 failures |

**Failures / limits / decisions**
- Earlier maximized screen assertions only checked content presence/absence and the extension's own `getDockWidth()`, not the panel's allocated on-screen width, which is why the first maximized build passed the suite while showing the user a narrow dock. Width assertions are now part of the suite.
- Real interactive Pi/Herdr validation of this specific fix NOT RUN yet (user reported the bug from `912fcbf`); native macOS/Windows CI NOT RUN.

**Pending Test**
- User `/reload`, fresh auto-opened iteration must fill the entire Pi pane width; Esc/F6 round trip unchanged.

**Next Step**
- Commit, fast-forward the installed checkout, ask the user to retest.

### 2026-11-11 — Esc dismisses the maximized dock entirely

**Changed**
- `src/ui/diff-panel.ts`: `DiffPanelPreferences` gains `maximized` (default false, fed from the extension settings already passed at construction and via `setPreferences`). With maximized enabled, `Esc` in the dock calls the close action (full manual dismissal, including auto-open suppression for that iteration) instead of returning focus to the editor behind a narrowed panel; `Tab` still moves focus to the editor. The footer hint shows `Esc: close` in maximized mode and `Esc: editor` otherwise.
- `tests/diff-maximized.test.ts`: the fixture passes the maximized preference into the panel; the maximized Esc case now asserts complete dismissal (no diff panel rendered, editor focused, draft intact) and a new case verifies that with maximized Off the side dock survives Esc at the stored width.
- `tests/diff-auto-open.test.ts`: fixture exposes `widgetOpen()`; the maximized auto-open case asserts Esc closes the widget and `F6` reopens it focused at full width.
- `README.md` (usage table and maximized paragraph), `CHANGELOG.md`, `docs/REQUIREMENTS.md` (FR-24): document the behavior.

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `npx tsc --noEmit` | Arch Linux, Node v26.13.0 | PASS | Typecheck clean |
| `node --import tsx --test` over maximized, auto-open, panel, feasibility, native-pane-focus | Arch Linux, Node v26.13.0 | PASS | 78 tests, 0 failures |
| `npm run check` | Arch Linux, Node v26.13.0 | PASS | Typecheck and full suite: 173 tests passed, 0 failures |

**Failures / limits / decisions**
- Design decision: with Maximized On, `Esc` dismisses the dock (matching the user's fullscreen-model request); with Maximized Off, the classic side-dock behavior (`Esc` → editor, dock stays) is unchanged. Manual dismissal semantics (closed window suppression, draft preservation) are reused, not reimplemented.
- Initial test run caught the fixture not feeding `maximized` into the panel — fixed in the fixture, mirroring the real `index.ts` wiring.
- Real interactive Pi/Herdr validation of this behavior NOT RUN yet; native macOS/Windows CI NOT RUN.

**Pending Test**
- User `/reload`: Esc from the maximized dock must show only Pi (no diff panel); F6 reopens maximized; Auto-open still opens maximized on the next iteration.

**Next Step**
- Commit, fast-forward the installed checkout, ask the user to retest.

### 2026-11-10 — Local installed-checkout update for maximized full view testing

- User authorized a local installation update to test the new feature; push remains deferred until explicit approval.
- Installed Git checkout at `~/.pi/agent/git/github.com/agmonetti/pi-iteration-diff` fast-forwarded from `1009f84` to `c57a3df` (`feat(ui): add maximized full view setting to the diff dock`) by fetching from the local development repository; non-force, no remote access.
- SHA-256 checks confirm the installed `src/index.ts`, `src/ui/layout-adapter.ts`, `src/ui/diff-settings.ts`, `src/ui/dock-width-store.ts`, and `tests/diff-maximized.test.ts` match the development checkout. The pre-existing modified installed `package-lock.json` was preserved unchanged; no dependencies added or removed.
- Development checkout gate remains PASS (`npm run check`: 171 tests, 0 failures, Node v26.13.0, Arch Linux). Installed checkout has no `tsx` development dependency; installed-checkout test suite NOT RUN, consistent with previous updates.
- User must `/reload` or restart Pi before testing. Manual validation matrix for maximized mode (F6 fills the pane, Esc restores layout and draft, settings toggle round trip, narrow resize, Herdr zoom coexistence) NOT RUN and pending.

### 2026-11-11 — Configurable wrapping of long diff lines (FR-25)

**Changed**
- `src/ui/diff-panel.ts`: `DiffPanelPreferences` gains `wrapLines` (default Off). A logical-entry → display-row mapping (`displayRows`/`rowStart` prefix sums) is recomputed on `rebuild()` and whenever the panel width changes (`onViewportWidth`, guarded by a layout-width cache, also re-syncing the scroll model's content height). `VirtualDiffScroll` now counts and renders display rows: code rows longer than `codeWidth` expand into a head segment plus continuation rows — blank line-number gutter, a dim `│` marker under the `+`/`-` sign column, and the next column segment of the original text (sliced column-exactly, never splitting wide graphemes). Cursor navigation, selection, hunk/file jumps, `reveal()`, `scrollBy()` (mapped display delta), PageUp/PageDown (one viewport of display rows, landing on the owning logical entry), and mouse hit-testing (screen row → logical entry) all go through the mapping; identity when wrap is Off, so legacy behavior is bit-identical. While wrapping, horizontal pan and its `«`/`»` markers are inert and pan offsets are cleared on toggle; `DiffPanel.render()` syncs the mapping because `body.visible()` bypasses the scroll content's own render (prepare) — otherwise the mapping would go stale in real Pi.
- `src/ui/diff-settings.ts`: `DiffSettings` gains `wrapLines` (optional boolean in `parseSettings`, legacy payloads default Off), `SETTING_ITEMS` index 7 `Wrap long lines` with Enter and arrow toggles, rendered like the other On/Off items. Flows into the panel through the existing wholesale `settings` → `DiffPanel` wiring; no `src/index.ts` change needed.
- `tests/diff-wrap.test.ts` (new): wrap Off truncates with `»` and no continuations; wrap On expands into head + `│` continuations holding the full text with no ellipsis; Unicode column exactness (emoji/wide/combining, several widths, no row over the viewport); `setPreferences` toggle round trip; cursor navigation and mouse clicks on continuations resolving to the logical row (`formatSelectedContext` carries the full original text); PageDown/PageUp travel one viewport of display rows in the mounted TUI harness (logical paging would overshoot to the last entry); pan inert while wrapping and restored after; settings payload validation and `DiffSettingsComponent` item at index 7 with Enter/arrow toggles.
- `README.md` (config table, usage paragraph, "Next steps" wrap item resolved), `CHANGELOG.md`, `docs/REQUIREMENTS.md` (FR-25): documented.

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `npx tsc --noEmit` | Arch Linux, Node v26.13.0 | PASS | Typecheck clean |
| `node --import tsx --test tests/diff-wrap.test.ts` | Arch Linux, Node v26.13.0 | PASS | 8 tests, 0 failures (after fixing fixture double-expand and `»`-vs-`…` expectations) |
| `npm run check` | Arch Linux, Node v26.13.0 | PASS | Typecheck and full suite: 181 tests passed, 0 failures (173 prior + 8 new) |

**Failures / limits / decisions**
- Design decisions: wrapping applies only to code rows (headers, hunk headers and notices stay single-row, truncating as before); continuation rows render `│` (dim) in the sign column per the user's mockup; cursor and selection remain logical (a selection spans all segments of its row; the `>` cursor shows on the head segment); PageUp/PageDown/`scrollBy` are display-row-accurate under wrapping via the same mapping.
- Initial failures were test-side only: the fixture expanded the file twice (auto-expand + explicit `\r`), wrap-off truncation uses the `»` pan marker rather than `…`, and screen-line assertions in the mounted harness must `includes` rather than `startsWith` (dock renders right of the native column). No production-code failures.
- Width-exactness invariant preserved: `tests/diff-horizontal.test.ts` ("one visual row per original row", per-width overflow checks) passes unchanged with wrap Off, confirming the identity mapping.
- Real interactive Pi/Herdr validation NOT RUN yet; native macOS/Windows CI NOT RUN.

**Pending Test**
- User `/reload`, enable `Wrap long lines` in `/diff-settings` on a diff with a long row: continuation rows with `│`, full text readable, click/drag on continuations selects the row, `←`/`→` inert while On, Off restores truncation and pan.

**Next Step**
- Commit, fast-forward the installed checkout, ask the user to retest.

### 2026-11-11 — Wrap long lines now breaks between words (FR-25 refinement)

**Changed**
- `src/ui/diff-panel.ts`: user feedback — the first wrapping implementation cut at a fixed column count, splitting words mid-word (e.g. "coincidenc/ia" in a real diff). Added `wrapByColumns()`, a greedy word-aware wrapper measured in terminal columns: chunks end after whitespace, so breaks fall between words exactly like a school-style line fill; a single chunk wider than the whole line (long URL or identifier) hard-splits by columns as a fallback so no content is lost. `relayout()` now computes and caches per-row `WrapSegment[]` ranges (`wrappedSegments`, keyed `path\0rowIndex`) and counts display rows from them; `entryLine` (head) and `continuationLine` render the cached column ranges via `sliceByColumn` instead of assuming uniform `available`-column segments. Continuation rows now have a ragged right edge, as word wrap does.
- `tests/diff-wrap.test.ts`: updated the two segment-count assertions (the x-run token now hard-splits into 3 continuations), added "wrapping breaks at word boundaries, never mid-word" (naive split would cut "nueve"; continuation is exactly "diez") and "a token longer than the whole line hard-splits by columns" (220-column URL fully visible, no row over width).
- `README.md`, `CHANGELOG.md`, `docs/REQUIREMENTS.md` (FR-25): document word-boundary breaking and the oversized-token fallback.

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `npx tsc --noEmit` | Arch Linux, Node v26.13.0 | PASS | Typecheck clean |
| `node --import tsx --test tests/diff-wrap.test.ts tests/diff-horizontal.test.ts` | Arch Linux, Node v26.13.0 | PASS | 18 tests, 0 failures |
| `npm run check` | Arch Linux, Node v26.13.0 | PASS | Typecheck and full suite: 183 tests passed, 0 failures (181 prior + 2 new) |

**Failures / limits / decisions**
- Decision: break opportunities are whitespace only (no syllable hyphenation and no breaks inside punctuation runs); oversized single tokens hard-split by columns. This matches the user's request ("catalo-go or cata-logo") for prose without inventing language-specific hyphenation rules.
- Real interactive Pi/Herdr validation of word-boundary wrapping NOT RUN yet; native macOS/Windows CI NOT RUN.

**Pending Test**
- User `/reload`: long prose rows must wrap between words (no mid-word cuts like "coincidenc/ia"); long URLs still fully visible; selection/pan/page behavior unchanged.

**Next Step**
- Commit, fast-forward the installed checkout, ask the user to retest.

### 2026-11-11 — Release 0.1.1 pushed (user-authorized)

**Changed**
- `CHANGELOG.md`: Unreleased section finalized as `[0.1.1] - 2026-11-11` with two Added entries (Maximized full view; word-aware Wrap long lines) and two Fixed entries (layout-time dock width; focused maximized auto-open). Concise, no emojis.
- `package.json` and `tests/package-install.test.ts`: version 0.1.0 → 0.1.1. `package-lock.json` left untouched (stale 0.0.0 header predates this work and carries the user's local modification).
- `docs/milestones/PROGRESS.md`: this entry.

**Executed Tests**
| Command / case | Environment | Result | Evidence |
|---|---|---|---|
| `npm run check` (with version 0.1.1) | Arch Linux, Node v26.13.0 | PASS | Typecheck and full suite: 183 tests, 0 failures |
| `git push origin main v0.1.1` | HTTPS origin github.com/agmonetti/pi-iteration-diff | PASS | Executed after this entry; remote heads and tags verified |

**Failures / limits / decisions**
- Release channel: git tag + GitHub push, as for v0.1.0 (package not published to npm; `npm view` 404 confirmed). No npm publish performed.
- Native macOS/Windows CI still NOT RUN (no workflow executed in this session).

**Next Step**
- User `/reload` on the installed checkout fast-forwarded to the release tag.

### 2026-11-11 — Issues filed (no code changes)

- [Issue #1](https://github.com/agmonetti/pi-iteration-diff/issues/1): dock opens for an iteration without net changes and renders only notices (auto-open gating vs. empty-state presentation, under investigation). Evidence: user screenshot on v0.1.1, maximized mode inside Herdr.
- [Issue #2](https://github.com/agmonetti/pi-iteration-diff/issues/2): persist the `Wrap long lines` setting per user in `<agent-dir>/iteration-diff.json` (currently per branch only).
- Filed at the user's request; both are backlog items, not scheduled for the current session.
- [Issue #3](https://github.com/agmonetti/pi-iteration-diff/issues/3): enhancement — auto-close the split-mode dock immediately when the user sends a new message (scope and maximized-mode behavior open for discussion). No README changes; documentation deferred until the behavior is agreed.
