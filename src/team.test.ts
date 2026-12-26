import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TeamStore, member } from "./team";
import type { Capabilities } from "./probe";

const m = (value: string, label = value, description?: string) => ({ value, label, description, efforts: [] });
// As the CLIs reported them in December 2026.
const claude: Capabilities = { account: "Claude Pro", skills: [], models: [m("", "Default"), m("opus", "Opus 5.6", "For complex work and everyday tasks"), m("sonnet", "Sonnet 5.6", "Most efficient for simpler tasks"),
  m("fable", "Fable 5.2", "For your toughest challenges"), m("haiku", "Haiku 5.5", "Fastest for quick answers"), m("claude-opus-4-8", "Opus 4.8", "For complex work and everyday tasks")] };
const codex: Capabilities = { account: "ChatGPT plus", skills: [], models: [m("", "Default"), m("gpt-6.3-astra", "GPT-6.3-Astra", "Our most capable and intuitive model."), m("gpt-6.2-sol", "GPT-6.2-Sol", "Fast, go-to model for coding and everyday work."),
  m("gpt-6.2-astra", "GPT-6.2-Astra", "Previous generation model for complex coding and professional work."), m("gpt-6-luna", "GPT-6-Luna", "Fast and affordable model for easier tasks."), m("gpt-5.5", "GPT-5.5", "Legacy coding model.")] };
const opencode: Capabilities = { skills: [], mcp: [], models: [m(""), m("opencode/super-coder-free"), m("openrouter/most-capable")] };

test("each job gets a model by the vendor's own words, and a model without any is not guessed", () => {
  const of = (tool: string, caps: Capabilities) => Object.fromEntries(Object.entries(member(tool, caps).picks).map(([job, p]) => [job, p.model]));
  assert.deepEqual(of("claude", claude), { plan: "opus", fast: "haiku", code: "sonnet" });
  assert.deepEqual(of("codex", codex), { plan: "gpt-6.3-astra", fast: "gpt-6-luna", code: "gpt-6.2-sol" });
  assert.deepEqual(member("opencode", opencode), { models: 2, picks: {} });
  // Any other account, and models nobody has heard of yet.
  const has = (...models: Capabilities["models"]): Capabilities => ({ account: "API key", skills: [], models: [m("", "Default"), ...models] });
  assert.deepEqual(of("codex", has(m("gpt-6.1-terra", "Terra", "Efficient model that excels at visual understanding."), codex.models[4])), { plan: "gpt-6.1-terra", code: "gpt-6.1-terra", fast: "gpt-6-luna" });
  assert.deepEqual(of("codex", has(m("nova-9", "Nova", "Our new flagship."), m("nova-9-air", "Air", "A lighter sibling."))), { plan: "nova-9", code: "nova-9-air", fast: "nova-9-air" });
  assert.deepEqual(of("codex", has(codex.models[5])), { plan: "gpt-5.5", code: "gpt-5.5", fast: "gpt-5.5" }, "older models only");
  assert.deepEqual(of("claude", has(m("saga", "Saga", "Most capable"), m("ode", "Ode", "Fastest"))), { plan: "saga", fast: "ode", code: "saga" }, "the known names are gone");
});

test("a lead is told the connected team, also after a restart, and a signed-out agent leaves it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-team-"));
  try {
    const store = new TeamStore(root);
    assert.equal(store.brief("claude"), "");
    store.learn("opencode", opencode); store.learn("codex", codex); store.learn("claude", claude); // in any order
    const brief = new TeamStore(root).brief("opencode", "a/b");
    assert.match(brief, /final review:\n  - agent=claude model=opus \(Opus 5\.6: For complex work and everyday tasks\)\n  - agent=codex model=gpt-6\.3-astra/);
    assert.match(brief, /settled plan:\n  - agent=codex model=gpt-6\.2-sol .*\n  - agent=claude model=sonnet/, "Claude's plan is kept for planning");
    assert.match(brief, /not rated: agent=opencode \(2 models\)/); assert.match(brief, /You are agent=opencode, model=a\/b\.$/);
    assert.equal(store.learn("claude", claude), false, "nothing new");
    store.learn("claude", { models: [m("")], skills: [], account: undefined, error: "Claude Code did not answer." });
    assert.ok(store.list().claude, "no answer is not a sign-out");
    store.learn("codex", { ...codex, account: undefined, error: "Codex is not signed in" });
    assert.equal(store.list().codex, undefined);
    fs.writeFileSync(path.join(root, "team.json"), "{broken"); assert.deepEqual(new TeamStore(root).list(), {});
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
