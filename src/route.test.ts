import { test } from "node:test";
import assert from "node:assert/strict";
import { route } from "./route";

// Labelled before the rules were written. dev tunes the rules; heldOut is only scored, never tuned against.
const dev: [string, "haiku" | "sonnet" | "opus"][] = [
  ["what does parseLine return?", "haiku"],
  ["where is the session id saved?", "haiku"],
  ["explain what killTree does", "haiku"],
  ["fix the typo in the README heading", "haiku"],
  ["rename the variable buf to buffer in mcp.ts", "haiku"],
  ["list the npm scripts", "haiku"],
  ["what's the default timeout for run_agent?", "haiku"],
  ["format this file", "haiku"],
  ["add a --verbose flag to the CLI and print each request", "sonnet"],
  ["write a unit test for listSessions sorting", "sonnet"],
  ["the login button doesn't open the terminal on Windows, fix it", "sonnet"],
  ["add a dark mode toggle to the settings page", "sonnet"],
  ["make the probe retry once when OpenCode lists no models", "sonnet"],
  ["implement pagination for the session list", "sonnet"],
  ["plan how to add ACP transport for all adapters and what has to change", "opus"],
  ["refactor the adapter registry so third parties can add adapters, across main, mcp and the renderer", "opus"],
  ["investigate why runs sometimes hang for minutes and find the root cause", "opus"],
  ["design a routing architecture for delegating tasks between agents", "opus"],
  ["review the whole codebase for security issues around API keys", "opus"],
  ["migrate the app from CommonJS to ES modules", "opus"],
];
const heldOut: [string, "haiku" | "sonnet" | "opus"][] = [
  ["how do I run the e2e test?", "haiku"],
  ["which file defines the MCP tools?", "haiku"],
  ["remove the unused import in probe.ts", "haiku"],
  ["add a keyboard shortcut to stop the current run", "sonnet"],
  ["write a test that the key pipe rejects malformed lines", "sonnet"],
  ["show the token usage of each worker in the turn footer", "sonnet"],
  ["think through the tradeoffs of keeping a warm process per agent versus one shared one and recommend a design", "opus"],
  ["why do delegated workers sometimes write to the wrong folder? debug it end to end", "opus"],
  ["restructure the renderer into modules without breaking anything", "opus"],
];

const score = (set: typeof dev) => set.filter(([p, want]) => route(p).model === want);
const misses = (set: typeof dev) => set.filter(([p, want]) => route(p).model !== want).map(([p, want]) => `${want} ← ${route(p).model}: ${p}`);

test("routing matches the labelled dev prompts", () => {
  assert.deepEqual(misses(dev), []);
});

test("routing on held-out prompts (scored, not tuned)", () => {
  console.log(`held-out: ${score(heldOut).length}/${heldOut.length}`, misses(heldOut));
  assert.ok(score(heldOut).length >= heldOut.length - 1, misses(heldOut).join("\n"));
});

test("a very long brief goes to the strongest model, and every route says why", () => {
  assert.equal(route("add a button. " + "Context line. ".repeat(200)).model, "opus");
  for (const [p] of [...dev, ...heldOut]) assert.ok(route(p).why);
});
