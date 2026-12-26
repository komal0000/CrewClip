import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { CapabilityCache, credentialStamp } from "./probe";
test("model discovery can dispatch before slow MCP metadata without duplicating the probe", async () => {
  let release!: () => void, calls = 0;
  const slow = new Promise<void>(resolve => release = resolve);
  const cache = new CapabilityCache(async (_tool, _cwd, _env, early) => {
    calls++; early?.({ models: [{ value: "reported", label: "Reported", efforts: ["low"] }], skills: [] });
    await slow;
    return { models: [{ value: "reported", label: "Reported", efforts: ["low"] }], skills: [], mcp: [] };
  });
  try {
    const full = cache.get("claude", process.cwd(), {});
    const models = await cache.models("claude", process.cwd(), {});
    assert.equal(models.models[0].value, "reported"); assert.equal(models.mcp, undefined);
    assert.equal((await cache.models("claude", process.cwd(), {})).models[0].value, "reported");
    assert.equal(calls, 1); release(); assert.deepEqual((await full).mcp, []);
  } finally { release(); }
});
test("the window and its workers share one probe, and an old model list is used while it is refreshed", async () => {
  let calls = 0;
  const cache = new CapabilityCache(async () => { calls++; return { models: [{ value: "m", label: "M", efforts: [] }], skills: [], mcp: [] }; }, 1);
  await cache.get("claude", process.cwd(), {});
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await cache.models("claude", process.cwd(), { CREWCLIP_DELEGATED: "1" })).models[0].value, "m");
  assert.equal(calls, 1);
});
test("capabilities coalesce requests, replay early results, expire, and isolate credentials/projects", async () => {
  let calls = 0;
  const cache = new CapabilityCache(async (_tool, _cwd, _env, early) => {
    calls++; early?.({ models: [], skills: [] });
    await new Promise(resolve => setTimeout(resolve, 10));
    return { models: [], skills: [], mcp: [] };
  }, 20);
  let early = 0;
  await Promise.all([cache.get("codex", process.cwd(), {}, () => early++), cache.get("codex", process.cwd(), {}, () => early++)]);
  assert.equal(calls, 1); assert.equal(early, 2);
  await cache.get("codex", process.cwd(), {}); assert.equal(calls, 1);
  await cache.get("codex", process.cwd(), { OPENAI_API_KEY: "different" }); assert.equal(calls, 2);
  await cache.get("codex", process.cwd() + "/src", {}); assert.equal(calls, 3);
  cache.clear(); await cache.get("codex", process.cwd(), {}); assert.equal(calls, 4);
  await new Promise(resolve => setTimeout(resolve, 25));
  await cache.get("codex", process.cwd(), {}); assert.equal(calls, 5);
});
test("shutdown terminates in-flight capability probes and settles their callers", async () => {
  const mod = require("./probe");
  const original = mod.spawnCli;
  let child: ReturnType<typeof spawn> | undefined;
  mod.capabilityCache.clear();
  mod.spawnCli = (_bin: string, _args: string[], opts: object) => child = spawn(process.execPath,
    [path.join(__dirname, "../scripts/runtime-fixture.cjs"), "claude"], { ...opts, shell: false });
  try {
    const result = mod.probe("claude", process.cwd(), {});
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.ok(child);
    await mod.closeProbes();
    assert.notEqual(child.exitCode, null);
    assert.match((await result).error, /did not answer/);
  } finally { mod.spawnCli = original; mod.capabilityCache.clear(); if (child?.exitCode === null) child.kill(); }
});
test("a signed-out Codex says its model list is the built-in one, unless it runs on an API key", async () => {
  const mod = require("./probe"), original = mod.spawnCli;
  const peer = `require("node:readline").createInterface({ input: process.stdin }).on("line", l => { const { id } = JSON.parse(l);
    if (id) console.log(JSON.stringify({ id, result: id === 1 ? { data: [{ model: "gpt-1", displayName: "M" }] } : id === 4 ? { account: null, requiresOpenaiAuth: true } : { data: [] } })); });`;
  mod.spawnCli = (_bin: string, _args: string[], opts: object) => spawn(process.execPath, ["-e", peer], { ...opts, shell: false });
  const realFetch = globalThis.fetch;
  let answer = () => new Response(JSON.stringify({ data: [{ id: "gpt-1" }, { id: "gpt-5.4-mini" }] }));
  globalThis.fetch = (async () => answer()) as typeof fetch;
  try {
    const [out, key] = await Promise.all([mod.probe("codex", process.cwd(), {}), mod.probe("codex", process.cwd(), { OPENAI_API_KEY: "k" })]);
    assert.match(out.error, /not signed in/); assert.equal(out.models.length, 2);
    assert.equal(key.error, undefined); assert.deepEqual(key.models.map((m: { value: string }) => m.value), ["", "gpt-1", "gpt-5.4-mini"], "only what the key may use");
    answer = () => new Response("", { status: 401 });
    const refused = await mod.probe("codex", process.cwd(), { OPENAI_API_KEY: "bad" });
    assert.match(refused.error, /answered 401/); assert.equal(refused.models.length, 1, "a list the key may not use must not replace the last good one");
  } finally { mod.spawnCli = original; globalThis.fetch = realFetch; mod.capabilityCache.clear(); }
});
test("OAuth token refresh preserves runtime identity; account and API-key changes invalidate it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-auth-stamp-"));
  const env = { USERPROFILE: root, HOME: root };
  try {
    fs.mkdirSync(path.join(root, ".claude")); fs.mkdirSync(path.join(root, ".codex"));
    const file = path.join(root, ".claude", ".credentials.json"), config = path.join(root, ".claude.json");
    fs.writeFileSync(config, JSON.stringify({ oauthAccount: { accountUuid: "account-one", organizationUuid: "org" } }));
    fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: "first", scopes: ["read"], subscriptionType: "max" } }));
    const first = credentialStamp("claude", env);
    fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: "rotated-token", scopes: ["read"], subscriptionType: "max" } }));
    assert.equal(credentialStamp("claude", env), first);
    fs.writeFileSync(config, JSON.stringify({ oauthAccount: { accountUuid: "account-two", organizationUuid: "org" } }));
    assert.notEqual(credentialStamp("claude", env), first);
    const codexFile = path.join(root, ".codex", "auth.json");
    fs.writeFileSync(codexFile, JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "one", access_token: "first" } }));
    const codex = credentialStamp("codex", env);
    fs.writeFileSync(codexFile, JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "one", access_token: "rotated" } }));
    assert.equal(credentialStamp("codex", env), codex);
    fs.writeFileSync(codexFile, JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "new-key" }));
    assert.notEqual(credentialStamp("codex", env), codex);
    const data = path.join(root, ".local", "share", "opencode"); fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, "auth.json"), "{}"); fs.writeFileSync(path.join(data, "opencode.db"), "one");
    const opencode = credentialStamp("opencode", env);
    fs.writeFileSync(path.join(data, "opencode.db"), "one more message");
    assert.equal(credentialStamp("opencode", env), opencode);
    fs.writeFileSync(path.join(data, "auth.json"), '{"openrouter":{}}');
    assert.notEqual(credentialStamp("opencode", env), opencode);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
