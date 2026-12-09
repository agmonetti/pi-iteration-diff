import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { DiffRow, IterationView } from "../src/diffs/iteration-diff.js";
import { DiffPanel } from "../src/ui/diff-panel.js";
import { resolveKeymap } from "../src/ui/keymap.js";

function makeSearchPanel() {
  let editorCalls = 0;
  let closeCalls = 0;
  const notices: string[] = [];
  const panel = new DiffPanel({
    render() {},
    editor() { editorCalls++; },
    close() { closeCalls++; },
    style: (_r, text) => text,
    notify(msg) { notices.push(msg); },
  });
  const rowsA: DiffRow[] = [
    { kind: "hunk", text: "@@ -1,3 +1,3 @@" },
    { kind: "context", oldLine: 1, newLine: 1, text: "export function parseToken(raw: string) {" },
    { kind: "removed", oldLine: 2, text: "  return raw.trim();" },
    { kind: "added", newLine: 2, text: "  return validateToken(raw.trim());" },
  ];
  const rowsB: DiffRow[] = [
    { kind: "hunk", text: "@@ -1,2 +1,2 @@" },
    { kind: "added", newLine: 1, text: "const tokenLimit = 100;" },
  ];
  const view: IterationView = {
    key: "search-help",
    title: "Última iteración",
    notices: [],
    files: [
      { path: "src/auth-token.ts", kind: "modified", added: 1, removed: 1, getRows: () => rowsA },
      { path: "src/config.ts", kind: "modified", added: 1, removed: 0, getRows: () => rowsB },
    ],
  };
  panel.setView(view);
  return { panel, notices, editorCalls: () => editorCalls, closeCalls: () => closeCalls };
}

test("in-panel search (/ + live typing + Enter + n/N wrap + Esc clear) finds paths and code rows", () => {
  const { panel, editorCalls } = makeSearchPanel();
  // Expand both files so code rows are searchable too.
  panel.handleInput("\r");
  panel.handleInput("]");
  panel.handleInput("\r");
  panel.handleInput("["); // back to top

  // Start search with '/' and type 'token'
  panel.handleInput("/");
  for (const ch of "token") panel.handleInput(ch);
  assert.equal(panel.activeSearchQuery, "token");
  // Matches: src/auth-token.ts header, parseToken line, validateToken line, tokenLimit line = 4 matches
  assert.equal(panel.searchMatchCount, 4);
  assert.ok(stripTerminalSequences(panel.render(100).at(-1)!).includes("/token█ (1/4)"));

  // Backspace + retype works live
  panel.handleInput("\x7f");
  assert.equal(panel.activeSearchQuery, "toke");
  panel.handleInput("n");
  assert.equal(panel.activeSearchQuery, "token");

  // Confirm with Enter
  panel.handleInput("\r");
  assert.ok(stripTerminalSequences(panel.render(100).at(-1)!).includes("/token (1/4)"));

  // Jump forward through matches with 'n' and backward with 'N'
  panel.handleInput("n");
  assert.ok(stripTerminalSequences(panel.render(100).at(-1)!).includes("/token (2/4)"));
  panel.handleInput("n");
  assert.ok(stripTerminalSequences(panel.render(100).at(-1)!).includes("/token (3/4)"));
  panel.handleInput("n");
  assert.ok(stripTerminalSequences(panel.render(100).at(-1)!).includes("/token (4/4)"));
  panel.handleInput("n"); // wraps to 1/4
  assert.ok(stripTerminalSequences(panel.render(100).at(-1)!).includes("/token (1/4)"));
  panel.handleInput("N"); // wraps back to 4/4
  assert.ok(stripTerminalSequences(panel.render(100).at(-1)!).includes("/token (4/4)"));

  // First Esc clears active search without leaving dock; second Esc returns to editor
  panel.handleInput("\x1b");
  assert.equal(panel.activeSearchQuery, "");
  assert.equal(editorCalls(), 0);
  panel.handleInput("\x1b");
  assert.equal(editorCalls(), 1);
});

test("hotkey cheatsheet (H and F1) renders column-safe help and exits cleanly without closing dock", () => {
  const { panel, editorCalls, closeCalls } = makeSearchPanel();
  assert.equal(panel.isHelpShown, false);

  // Open via 'H'
  panel.handleInput("H");
  assert.equal(panel.isHelpShown, true);
  for (const width of [34, 60, 100]) {
    const lines = panel.render(width);
    assert.ok(lines.every(l => visibleWidth(l) <= width), `help never overflows width=${width}`);
  }
  const text = panel.render(100).map(stripTerminalSequences).join("\n");
  assert.ok(text.includes("DIFF SHORTCUTS"));
  assert.ok(text.includes("Toggle Git status badges"));
  assert.ok(text.includes("Open file:line in $EDITOR"));
  assert.ok(text.includes("Search · next/prev · clear"));

  // Close via Esc (must NOT close dock or move focus to editor)
  panel.handleInput("\x1b");
  assert.equal(panel.isHelpShown, false);
  assert.equal(editorCalls(), 0);
  assert.equal(closeCalls(), 0);

  // Open via F1 escape sequence (\x1bOP) and close via 'q' (exits help only, not dock)
  panel.handleInput("\x1bOP");
  assert.equal(panel.isHelpShown, true);
  panel.handleInput("q");
  assert.equal(panel.isHelpShown, false);
  assert.equal(closeCalls(), 0);
});

test("remapped search and help use active bindings, with Esc as a safe exit", () => {
  const { panel, closeCalls } = makeSearchPanel();
  panel.setKeymap(resolveKeymap({
    "panel.search": ["t"], "search.confirm": ["f10"], "search.backspace": ["f11"],
    "panel.help": ["f12"], "panel.editor": [], "panel.close": [],
  }));
  panel.handleInput("/");
  assert.doesNotMatch(panel.render(100).at(-1)!, /type to search/);
  panel.handleInput("t");
  assert.match(panel.render(100).at(-1)!, /F10: jump/);
  panel.handleInput("tokenx");
  panel.handleInput("\x7f"); assert.equal(panel.activeSearchQuery, "tokenx");
  panel.handleInput("\x1b[23~"); assert.equal(panel.activeSearchQuery, "token");
  panel.handleInput("\r"); assert.match(panel.render(100).at(-1)!, /token█/);
  panel.handleInput("\x1b[21~"); assert.doesNotMatch(panel.render(100).at(-1)!, /token█/);
  panel.handleInput("H"); assert.equal(panel.isHelpShown, false);
  panel.handleInput("\x1b[24~"); assert.equal(panel.isHelpShown, true);
  const help = panel.render(100).join("\n");
  assert.match(help, /t · n · N · Esc\s+Search/);
  assert.match(help, /F10 · F11\s+Search input/);
  panel.handleInput("\x1b"); assert.equal(panel.isHelpShown, false);
  panel.handleInput("\x1b"); assert.equal(closeCalls(), 0, "first Escape clears the active query");
  panel.handleInput("\x1b"); assert.equal(closeCalls(), 1, "Escape can leave even an unbound panel");
});
