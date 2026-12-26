import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeCaps, codexCaps, codexKeyModels, geminiModels, opencodeModels } from "./probe";

// Trimmed from claude 2.1.304 `initialize` + `mcp_status` and codex-cli 0.163.0 app-server replies.
test("claude capabilities", () => {
  const c = claudeCaps({
    account: { subscriptionType: "Claude Pro", apiProvider: "firstParty" },
    models: [
      { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", supportedEffortLevels: ["low", "max"] },
      { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", description: "Best for everyday, complex tasks", supportedEffortLevels: ["low", "max"] },
      { value: "claude-haiku-4-5-20251001", resolvedModel: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5", description: "Fastest" },
    ],
    commands: [
      { name: "pdf", description: "Use this skill for PDFs. (claude.ai sync)", argumentHint: "" },
      { name: "be-ambitious", description: "Aim higher. (user)", argumentHint: "" },
      { name: "compact", description: "Free up context", argumentHint: "<optional instructions>", builtin: true },
    ],
  }, { mcpServers: [
    { name: "claude.ai Claude Docs", status: "connected", source: "claudeai", tools: [{ name: "create" }, { name: "read" }] },
    { name: "plugin:design:slack", status: "needs-auth", source: "plugin" },
    { name: "rea", status: "pending", source: "user" },
  ] });
  assert.equal(c.account, "Claude Pro");
  assert.deepEqual(c.models.map((m) => [m.value, m.label, m.efforts.length]), [["", "Default · Opus 5.5", 2], ["opus", "Opus 5.5", 2], ["claude-haiku-4-5-20251001", "Haiku 4.5", 0]]);
  assert.deepEqual(c.skills.map((s) => [s.name, s.source, s.description, s.hint]),
    [["pdf", "account", "Use this skill for PDFs.", undefined], ["be-ambitious", "local", "Aim higher.", undefined], ["compact", "builtin", "Free up context", "<optional instructions>"]]);
  assert.deepEqual(c.mcp?.map((s) => [s.name, s.status, s.tools, s.account]),
    [["claude.ai Claude Docs", "connected", 2, true], ["plugin:design:slack", "needs-auth", undefined, undefined], ["rea", "pending", undefined, undefined]]);
});

test("codex capabilities", () => {
  const c = codexCaps(
    { data: [
      { model: "gpt-6.1-sol", displayName: "GPT-6.1-Sol", description: "x", hidden: false, isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }] },
      { model: "gpt-6-luna", displayName: "GPT-6-Luna", hidden: false, isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
      { model: "secret", displayName: "Hidden", hidden: true, isDefault: false, supportedReasoningEfforts: [] },
    ] },
    { data: [{ cwd: "C:/p", skills: [{ name: "pdf:pdf", description: "long", shortDescription: "PDFs", enabled: true }, { name: "off", description: "d", enabled: false }], errors: [] }] },
    { data: [{ name: "codex_apps", authStatus: "bearerToken", tools: { a: {}, b: {} }, toolsError: null, runtimeStatus: null },
             { name: "notion", authStatus: "notLoggedIn", tools: {}, toolsError: null, runtimeStatus: null }] },
    { account: { type: "chatgpt", email: "x", planType: "plus" } });
  assert.equal(c.account, "ChatGPT plus");
  assert.deepEqual(c.models.map((m) => [m.value, m.label, m.efforts.join()]), [["", "Default · GPT-6.1-Sol", "low,ultra"], ["gpt-6.1-sol", "GPT-6.1-Sol", "low,ultra"], ["gpt-6-luna", "GPT-6-Luna", "low"]]);
  assert.deepEqual(c.skills, [{ name: "pdf:pdf", description: "PDFs", source: "local" }]);
  assert.deepEqual(c.mcp?.map((s) => [s.name, s.status, s.tools, s.account]), [["codex_apps", "connected", 2, true], ["notion", "needs-auth", 0, undefined]]);
});

test("gemini models", () => {
  assert.deepEqual(geminiModels({ models: [
    { name: "models/gemini-3-pro", displayName: "Gemini 3 Pro", supportedGenerationMethods: ["generateContent"] },
    { name: "models/text-embedding-004", displayName: "Embedding", supportedGenerationMethods: ["embedContent"] },
  ] }).map((m) => m.value), ["", "gemini-3-pro"]);
});

test("opencode models", () => {
  const m = opencodeModels("opencode/big-pickle\ndeepseek/deepseek-v4-pro\r\nopenrouter/~anthropic/claude-opus-latest\nINFO starting server\n\n");
  assert.deepEqual(m.map((x) => [x.value, x.label, x.group]), [["", "Default model", undefined],
    ["opencode/big-pickle", "big-pickle", "opencode"], ["deepseek/deepseek-v4-pro", "deepseek-v4-pro", "deepseek"],
    ["openrouter/~anthropic/claude-opus-latest", "~anthropic/claude-opus-latest", "openrouter"]]);
});

test("an API key gets the models it may use, also ones named after a scheme that does not exist yet", () => {
  const m = (value: string) => ({ value, label: value.toUpperCase(), description: "x", efforts: ["low"] });
  const of = (listed: string[], ids: string[]) => codexKeyModels({ skills: [], models: [{ value: "", label: `Default · ${listed[0].toUpperCase()}`, efforts: [] }, ...listed.map(m)] }, ids).models;
  const today = of(["gpt-6.3-astra", "gpt-6-luna"], ["gpt-6-luna", "gpt-5.4-mini", "gpt-5.4-mini-2026-03-17", "gpt-image-3", "text-embedding-3-small"]);
  assert.deepEqual(today.map(x => x.value), ["", "gpt-6-luna", "gpt-5.4-mini"]);
  assert.equal(today[0].label, "Default model", "not the one the key may not use"); assert.match(today[2].group!, /may not work/); assert.equal(today[1].group, undefined);
  assert.deepEqual(of(["nova-9"], ["nova-9", "nova-9-air", "gpt-6-luna"]).map(x => x.value), ["", "nova-9", "nova-9-air"]);
});
