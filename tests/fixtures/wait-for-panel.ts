import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";

export async function waitForPanel(panel: Component, pattern: RegExp, width = 120): Promise<string> {
  const until = Date.now() + 4_000;
  let rendered: string;
  do {
    rendered = stripTerminalSequences(panel.render(width).join("\n"));
    if (pattern.test(rendered)) return rendered;
    await delay(20);
  } while (Date.now() < until);
  assert.match(rendered, pattern);
  return rendered;
}
