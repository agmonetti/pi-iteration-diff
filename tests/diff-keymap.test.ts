import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ACTIONS, DEFAULT_KEYMAP, canonicalKey, parseKeymap, resolveAction, resolveKeymap, type ActionId, type KeyOverrides } from "../src/ui/keymap.js";
import { KEYMAP_FILE, loadKeymap, saveKeymap } from "../src/ui/keymap-store.js";
import { KeymapMenu } from "../src/ui/keymap-settings.js";

const context = (id: ActionId): "global" | "panel" | "search" => id.startsWith("global.") ? "global"
  : ["search.cancel", "search.confirm", "search.backspace"].includes(id) ? "search" : "panel";

const defaults: Record<ActionId, readonly string[]> = {
  "global.open": ["\x1b[17~"], "global.toggle": ["\x1b[18~"],
  "panel.close": ["q"], "panel.editor": ["\t", "\x1b"], "panel.help": ["H", "\x1bOP", "\x1b[11~"],
  "panel.search": ["/"], "search.next": ["n"], "search.prev": ["N"],
  "search.cancel": ["\x1b"], "search.confirm": ["\r"], "search.backspace": ["\x7f", "\b"],
  "panel.toggleDetails": ["d"], "panel.inspect": ["i"], "panel.append": ["a"],
  "panel.fix": ["f"], "panel.discuss": ["?"], "panel.comment": ["m"], "panel.clearStaged": ["X"],
  "panel.gitStatus": ["g"], "panel.cycleSource": ["s"], "panel.sideBySide": ["v"],
  "panel.foldHunk": ["z"], "panel.foldAll": ["Z"], "panel.openEditor": ["o"],
  "panel.copySelection": ["c"], "panel.copyAll": ["C"], "nav.up": ["\x1b[A"], "nav.down": ["\x1b[B"],
  "nav.pageUp": ["\x1b[5~"], "nav.pageDown": ["\x1b[6~"], "nav.left": ["\x1b[D", "h"], "nav.right": ["\x1b[C", "l"],
  "nav.home": ["\x1b[H", "0"], "nav.end": ["\x1b[F"], "nav.selectUp": ["\x1b[1;2A"], "nav.selectDown": ["\x1b[1;2B"],
  "nav.prevFile": ["["], "nav.nextFile": ["]"], "nav.prevHunk": ["{"], "nav.nextHunk": ["}"],
  "nav.resizeLeft": ["\x1b[1;5D", "<", ","], "nav.resizeRight": ["\x1b[1;5C", ">", "."], "nav.activate": ["\r"],
};

test("all actions preserve their legacy terminal inputs and can be remapped or unbound independently", () => {
  for (const id of ACTIONS) {
    const where = context(id);
    const custom = parseKeymap({ [id]: ["alt+9"] });
    const unbound = parseKeymap({ [id]: null });
    assert.equal(custom.error ?? unbound.error, undefined, id);
    const remapped = resolveKeymap(custom.overrides);
    assert.equal(resolveAction(remapped, "\x1b9", where), id);
    for (const data of defaults[id]) {
      assert.equal(resolveAction(DEFAULT_KEYMAP, data, where), id, JSON.stringify([id, data]));
      assert.notEqual(resolveAction(remapped, data, where), id);
      assert.notEqual(resolveAction(resolveKeymap(unbound.overrides), data, where), id);
    }
  }
});

test("key validation is case-aware and rejects ambiguous, reserved or malformed keys deterministically", () => {
  const valid = parseKeymap({ "panel.append": ["ctrl+a", "A"], "nav.home": [], future: ["f12"] });
  assert.deepEqual(valid.overrides, { "panel.append": ["ctrl+a", "shift+a"], "nav.home": [] });
  assert.match(valid.warnings.join(""), /unknown diff action.*future/);
  assert.equal(canonicalKey("Ctrl+Shift+Up"), "ctrl+shift+up");
  assert.equal(canonicalKey("ctrl++"), "ctrl++");
  assert.equal(canonicalKey("esc"), "escape");
  assert.equal(canonicalKey("shift+shift+x"), undefined);
  for (const [input, expected] of [
    [{ "panel.close": ["d"] }, /panel.close and panel.toggleDetails/],
    [{ "panel.close": ["ctrl+c"] }, /reserved/],
    [{ "panel.close": ["shift+,"], "nav.resizeLeft": ["<"] }, /conflicts/],
    [{ "panel.editor": ["esc", "escape"] }, /conflicts/],
    [{ "panel.close": ["Tab Tab"] }, /invalid key/],
    [{ "panel.close": [5] }, /invalid key/],
    [{ "panel.close": "x" }, /expected null or an array/],
    [{ "global.open": ["x"] }, /protect the editor/],
    [{ "panel.close": [], "panel.editor": [], "panel.append": ["escape"] }, /Escape is reserved/],
  ] as const) {
    const result = parseKeymap(input);
    assert.deepEqual(result.overrides, {});
    assert.match(result.error ?? "", expected);
  }
});

test("key settings capture validates before saving, supports add/unbind/reset, and confirms reset all", () => {
  let overrides: KeyOverrides = {};
  let writes = 0;
  let backs = 0;
  const menu = new KeymapMenu({ current: () => overrides, save(next) { overrides = next; writes++; } }, () => { backs++; }, {
    fg: (role, text) => role === "accent" ? `\x1b[35m${text}\x1b[39m` : text,
  });
  const key = (data: string): void => menu.handleInput(data);
  const rendered = () => menu.render(100, 12).join("\n");
  assert.match(rendered(), /global.open: F6 \(Default\)/);
  assert.ok(rendered().includes("\x1b[35mEnter\x1b[39m: replace"));
  key("\x1b[B"); key("\x1b[B"); key("\r");
  assert.equal(menu.capturesKey, true);
  assert.ok(rendered().includes("\x1b[35mEsc\x1b[39m: cancel · \x1b[35mBackspace\x1b[39m: reset"));
  key("a"); assert.match(rendered(), /panel.close and panel.append/);
  key("\x03"); assert.match(rendered(), /reserved/);
  assert.equal(writes, 0);
  key("\x1b"); assert.equal(backs, 0); assert.equal(menu.capturesKey, false);
  key("\r"); key("x");
  assert.deepEqual(overrides["panel.close"], ["x"]);
  key("+"); key("y"); assert.deepEqual(overrides["panel.close"], ["x", "y"]);
  key("-"); assert.deepEqual(overrides["panel.close"], []);
  key("\x1b[3~"); assert.equal(overrides["panel.close"], undefined);
  key("\r"); key("x"); key("\r"); key("\x7f"); assert.equal(overrides["panel.close"], undefined);
  key("\r"); key("x");
  for (let i = 0; i < 5; i++) key("\x1b[6~");
  key("\r"); assert.ok(rendered().includes("Reset all? \x1b[35mEnter\x1b[39m: confirm"));
  key("\x1b"); assert.deepEqual(overrides["panel.close"], ["x"]);
  key("\r"); key("\r"); assert.deepEqual(overrides, {});
  key("\x1b"); assert.equal(backs, 1);
});

test("dedicated user file is atomically replaced, bounded and never overwrites corrupt/future/symlink files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-diff-keys-"));
  try {
    const target = join(dir, KEYMAP_FILE);
    const prefs = join(dir, "iteration-diff.json");
    await writeFile(prefs, "separate presentation preferences");
    assert.deepEqual(loadKeymap(dir).overrides, {});
    const setup = { "panel.close": ["x"], "nav.home": [] } as const;
    saveKeymap(setup, dir);
    assert.deepEqual(loadKeymap(dir).overrides, setup);
    if (process.platform !== "win32") assert.equal((await stat(target)).mode & 0o777, 0o600);
    saveKeymap({ "global.toggle": ["f8"] }, dir);
    assert.deepEqual(loadKeymap(dir).overrides, { "global.toggle": ["f8"] });
    assert.deepEqual((await readdir(dir)).sort(), [KEYMAP_FILE, "iteration-diff.json"].sort());
    await writeFile(target, JSON.stringify({ version: 2, keybindings: { "future.action": ["f10"], "panel.close": ["x"] } }));
    assert.match(loadKeymap(dir).warnings.join(" "), /future.action/);
    saveKeymap({}, dir);
    assert.deepEqual(JSON.parse(await readFile(target, "utf8")).keybindings, { "future.action": ["f10"] });
    for (const corrupt of ["{", '{"version":999,"keybindings":{}}', " ".repeat(16_385)]) {
      await writeFile(target, corrupt);
      assert.ok(loadKeymap(dir).error);
      assert.throws(() => saveKeymap({}, dir), /Fix or remove/);
      assert.equal(await readFile(target, "utf8"), corrupt);
    }
    if (process.platform !== "win32") {
      await rm(target); await symlink(prefs, target);
      assert.ok(loadKeymap(dir).error);
      assert.throws(() => saveKeymap({}, dir), /Fix or remove/);
    }
    assert.equal(await readFile(prefs, "utf8"), "separate presentation preferences");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
