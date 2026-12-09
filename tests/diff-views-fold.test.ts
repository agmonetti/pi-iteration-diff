import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import type { DiffRow, IterationView } from "../src/diffs/iteration-diff.js";
import { DiffPanel } from "../src/ui/diff-panel.js";
import { DEFAULT_SETTINGS, DiffSettingsComponent, parseSettings, type DiffSettings } from "../src/ui/diff-settings.js";

const multiHunkRows: DiffRow[] = [
  { kind: "hunk", text: "@@ -1,3 +1,3 @@" },
  { kind: "context", oldLine: 1, newLine: 1, text: "const header = true;" },
  { kind: "removed", oldLine: 2, text: "const oldVal = 'café 😀';" },
  { kind: "added", newLine: 2, text: "const newVal = 'updated 🚀';" },
  { kind: "context", oldLine: 3, newLine: 3, text: "export default header;" },
  { kind: "hunk", text: "@@ -20,2 +20,3 @@" },
  { kind: "context", oldLine: 20, newLine: 20, text: "function tail() {" },
  { kind: "added", newLine: 21, text: "  return 42;" },
  { kind: "context", oldLine: 21, newLine: 22, text: "}" },
];

function makePanel(prefs?: Partial<{ sideBySide: boolean; collapseHunks: boolean; lineNumbers: boolean }>) {
  const appended: string[] = [];
  const copied: string[] = [];
  const panel = new DiffPanel({
    render() {},
    editor() {},
    close() {},
    style: (_role, text) => text,
    appendContext(s) { appended.push(s); },
    copyText(s) { copied.push(s); return true; },
  }, prefs);
  const view: IterationView = {
    key: "sbs-fold",
    title: "Última iteración",
    notices: [],
    files: [{ path: "src/app.ts", kind: "modified", added: 2, removed: 1, getRows: () => multiHunkRows }],
  };
  panel.setView(view);
  return { panel, appended, copied };
}

test("hotkey v toggles Side-by-Side view with paired old/new lines, exact widths and context/copy parity", () => {
  const { panel, appended, copied } = makePanel();
  panel.handleInput("\r"); // expand file
  let lines = panel.render(100).map(stripTerminalSequences);
  assert.ok(!lines.some(l => l.includes(" │ ")), "starts unified by default");

  // Toggle side-by-side with 'v'
  panel.handleInput("v");
  assert.equal(panel.getPreferences().sideBySide, true);
  for (const width of [40, 60, 100, 140]) {
    const rendered = panel.render(width);
    assert.ok(rendered.every(l => visibleWidth(l) <= width), `never overflows width=${width}`);
  }
  lines = panel.render(100).map(stripTerminalSequences);
  const pairedLine = lines.find(l => l.includes("oldVal") && l.includes("newVal"));
  assert.ok(pairedLine, "removed and added lines are aligned side-by-side on one row");
  assert.ok(pairedLine!.includes(" │ "), "center column divider is shown");

  // Select the paired row and verify append ('a') and copy ('c') emit both old and new lines.
  panel.handleInput("\x1b[B"); // hunk 1
  panel.handleInput("\x1b[B"); // context
  panel.handleInput("\x1b[B"); // paired removed/added row
  panel.handleInput("c");
  panel.handleInput("a");
  assert.equal(copied.length, 1);
  assert.equal(appended.length, 1);
  assert.equal(copied[0], appended[0]);
  assert.ok(appended[0]!.includes("-const oldVal = 'café 😀';"));
  assert.ok(appended[0]!.includes("+const newVal = 'updated 🚀';"));
  assert.ok(appended[0]!.includes("old:2 | new:2"));

  // Toggle back to unified
  panel.handleInput("v");
  assert.equal(panel.getPreferences().sideBySide, false);
});

test("hotkeys z and Z collapse and expand individual or all hunks while preserving C whole-diff copy", () => {
  const { panel, copied } = makePanel();
  panel.handleInput("\r"); // expand file
  panel.handleInput("\x1b[B"); // hunk 1
  panel.handleInput("\x1b[B"); // context row inside hunk 1

  // Collapse hunk 1 from a row inside it via 'z'
  panel.handleInput("z");
  let lines = panel.render(100).map(stripTerminalSequences);
  assert.ok(lines.some(l => l.includes("▸ @@ -1,3 +1,3 @@ [4 lines collapsed]")));
  assert.ok(!lines.some(l => l.includes("oldVal")), "collapsed hunk rows are hidden");
  assert.ok(lines.some(l => l.includes("return 42")), "second hunk stays expanded");

  // Whole-diff copy 'C' still includes collapsed hunks
  panel.handleInput("C");
  assert.equal(copied.length, 1);
  assert.ok(copied[0]!.includes("-const oldVal = 'café 😀';"));
  assert.ok(copied[0]!.includes("+  return 42;"));

  // Expand hunk 1 again via 'z'
  panel.handleInput("z");
  lines = panel.render(100).map(stripTerminalSequences);
  assert.ok(lines.some(l => l.includes("oldVal")));

  // Collapse all hunks in file via 'Z', then re-expand all via 'Z'
  panel.handleInput("Z");
  lines = panel.render(100).map(stripTerminalSequences);
  assert.ok(lines.some(l => l.includes("▸ @@ -1,3 +1,3 @@ [4 lines collapsed]")));
  assert.ok(lines.some(l => l.includes("▸ @@ -20,2 +20,3 @@ [3 lines collapsed]")));
  panel.handleInput("Z");
  lines = panel.render(100).map(stripTerminalSequences);
  assert.ok(lines.some(l => l.includes("oldVal")));
  assert.ok(lines.some(l => l.includes("return 42")));
});

test("collapseHunks and sideBySide preferences validate, default Off, and toggle in DiffSettingsComponent", () => {
  const { panel } = makePanel({ collapseHunks: true });
  panel.handleInput("\r");
  const lines = panel.render(100).map(stripTerminalSequences);
  assert.ok(lines.some(l => l.includes("[4 lines collapsed]")));
  assert.ok(lines.some(l => l.includes("[3 lines collapsed]")));

  const data = { version: 1, ...DEFAULT_SETTINGS };
  assert.equal(parseSettings(data)?.sideBySide, false);
  assert.equal(parseSettings(data)?.collapseHunks, false);
  assert.equal(parseSettings({ ...data, sideBySide: true, collapseHunks: true })?.sideBySide, true);
  assert.equal(parseSettings({ ...data, sideBySide: "yes" }), undefined);
  assert.equal(parseSettings({ ...data, collapseHunks: 1 }), undefined);

  let changed: DiffSettings | undefined;
  const tui = { terminal: { rows: 24 }, requestRender() {} } as unknown as TUI;
  const theme = { fg: (_r: string, t: string) => t, bg: (_r: string, t: string) => t, bold: (t: string) => t } as unknown as Theme;
  const comp = new DiffSettingsComponent(tui, theme, DEFAULT_SETTINGS, next => { changed = next; }, () => {});
  const rendered = comp.render(80).map(stripTerminalSequences).join("\n");
  assert.ok(rendered.includes("Side-by-side view"));
  assert.ok(rendered.includes("Collapse hunks by default"));
  for (let i = 0; i < 8; i++) comp.handleInput("\x1b[B");
  comp.handleInput("\r");
  assert.equal(changed?.sideBySide, true);
  comp.handleInput("\x1b[B");
  comp.handleInput("\r");
  assert.equal(changed?.collapseHunks, true);
});
