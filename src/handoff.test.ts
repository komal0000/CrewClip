import { test } from "node:test";
import assert from "node:assert/strict";
import { contextHandoff, undoneNotice } from "./handoff";
import { Turn } from "./thread";
const turn = (tool: Turn["tool"], prompt: string): Turn => ({ tool, prompt, meta: "", items: [{ text: `Result: ${prompt}` }], ms: 1, stopped: false, exitCode: 0 });
test("handoffs preserve the initial goal and recent work, and only run across runtime switches", () => {
  const history = [turn("claude", "Keep SQLite and preserve credentials"), turn("codex", "implemented index"), turn("codex", "checked tests")];
  const back = contextHandoff(history, "claude")!;
  assert.match(back, /Keep SQLite/); assert.match(back, /implemented index/); assert.match(back, /checked tests/);
  assert.equal(contextHandoff(history, "codex"), undefined);
  assert.equal(contextHandoff([], "claude"), undefined);
  const bounded = contextHandoff([...history, ...Array.from({ length: 25 }, () => turn("codex", "x".repeat(20_000)))], "claude")!;
  assert.ok(bounded.length <= 16_000); assert.match(bounded, /Keep SQLite/);
  const failedSwitch = [...history.slice(0, 1), { ...turn("codex", "next"), exitCode: 1 }];
  assert.match(contextHandoff(failedSwitch, "codex", 16_000, false)!, /Keep SQLite/);
  assert.match(contextHandoff(failedSwitch, "codex", 16_000, true)!, /Keep SQLite/);
});
test("an undone reply is passed on as undone, once to each agent that knew it", () => {
  const history = [{ ...turn("claude", "add a cache"), at: 1, undone: 5 }, { ...turn("codex", "test it"), at: 2 }];
  assert.match(undoneNotice(history, "claude")!, /- add a cache$/);
  assert.match(undoneNotice(history, "codex")!, /- add a cache$/, "another agent had seen the reply too");
  const told = [...history, { ...turn("codex", "go on"), at: 6 }];
  assert.equal(undoneNotice(told, "codex"), undefined); assert.ok(undoneNotice(told, "claude"));
  assert.ok(undoneNotice([...history, { ...turn("claude", "crashed"), at: 6, exitCode: 1 }], "claude"), "a failed turn may not have told it");
  assert.match(undoneNotice([...history, { ...turn("claude", "crashed"), at: 6, exitCode: 1, undone: 8 }], "claude")!, /- add a cache\n- crashed$/);
  const text = contextHandoff(history, "codex", 16_000, false)!;
  assert.match(text, /undone by the user/); assert.doesNotMatch(text, /Result: add a cache/); assert.match(text, /Result: test it/);
});
