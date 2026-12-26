import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acpCaps, acpMode, acpUsage } from "./acp";
import { adapters, addAgent, loadAgents, saveAgents, isToolId } from "./adapters";
import { DesktopEngine } from "./engine";
import { executeManagedWorker } from "./mcp";
import { RuntimePool, RuntimeEvent } from "./runtime";

const pool = (kind = "acp") => new RuntimePool({ room: () => 3, spawn: (_tool, _args, opts) =>
  spawn(process.execPath, [path.join(__dirname, "../scripts/runtime-fixture.cjs"), kind], { ...opts, shell: false }) });
addAgent({ label: "Fixture Agent", command: "fixture acp" });
const request = (more = {}) => ({ tool: "fixture-agent", owner: "a", cwd: process.cwd(), mode: "default", env: process.env, ...more });

test("an ACP agent streams, reuses its process, and changes model and effort without a restart", async () => {
  const p = pool();
  try {
    const r = p.get(request()), events: RuntimeEvent[] = [];
    const first = await r.run("tools", e => events.push(e));
    assert.equal(first.code, 0);
    assert.equal(first.reply, "Looking\n\nDone", "thoughts stay out and a new message starts a new paragraph");
    assert.deepEqual(events.flatMap(e => e.activity ?? []), [{ tool: "Bash", detail: "npm test" }], "a call shows once, when its command is known");
    assert.deepEqual(first.usage, { input: 5, output: 1 });
    assert.equal(p.get(request({ model: "m2", effort: "high", sessionId: first.sessionId })), r);
    assert.equal((await r.run("settings", () => {})).reply, "m2/high/build");
    assert.equal(p.get(request({ model: "missing", effort: "high" })).req.model, "missing");
    const missing: RuntimeEvent[] = [];
    assert.equal((await r.run("settings", e => missing.push(e))).code, 1, "an unknown model must not run on another one");
    assert.match(missing.map(e => e.stderr ?? "").join(""), /does not offer model missing/);
  } finally { await p.close(); }
});

test("ACP approvals answer with the agent's own choices, and Stop or a refused turn keeps the process", async () => {
  const p = pool();
  try {
    const r = p.get(request());
    for (const [behavior, choice] of [["allow", "yes"], ["always", "all"], ["deny", "no"]] as const) {
      const done = await r.run("ask", e => { if (e.permission) { assert.equal(e.permission.input.command, "echo ok"); r.answer(e.permission.id, { behavior }); } });
      assert.equal(done.reply, choice);
    }
    const waiting = r.run("ask", e => { if (e.permission) r.stop(); });
    assert.equal((await waiting).code, 130);
    const events: RuntimeEvent[] = [];
    assert.equal((await r.run("fail", e => events.push(e))).code, 1);
    assert.match(events.map(e => e.stderr ?? "").join(""), /Authentication required \(sign in/);
    assert.equal(r.alive, true);
    assert.match((await r.run("again", () => {})).reply, /^again:/);
  } finally { await p.close(); }
});

test("plan mode is required, never assumed: an ACP agent without one cannot run read-only", async () => {
  assert.equal(acpMode({ modes: { availableModes: [{ id: "read-only" }] } }, "plan"), "read-only");
  assert.equal(acpMode({}, "default"), undefined);
  const p = pool(), old = pool("acp-old");
  try {
    const plan = p.get(request({ mode: "plan" }));
    assert.equal((await plan.run("settings", () => {})).reply, "m1/low/plan");
    await plan.run("drift", () => {});
    assert.equal((await plan.run("settings", () => {})).reply, "m1/low/plan", "an agent that left plan mode goes back to it for the next turn");
    const events: RuntimeEvent[] = [];
    const refused = await old.get(request({ mode: "plan" })).run("settings", e => events.push(e));
    assert.equal(refused.code, 1); assert.match(events.map(e => e.stderr ?? "").join(""), /no plan or read-only mode/);
  } finally { await p.close(); await old.close(); }
});

test("a reopened ACP conversation does not replay into the new turn; one that cannot reopen gets the history as text", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-acp-"));
  const run = async (kind: string, threadId: string) => {
    const engine = new DesktopEngine({ root: path.join(root, kind), pool: pool(kind), envFor: () => process.env, instructions: () => "Be brief", executable: process.execPath, mcpPath: path.join(__dirname, "mcp.js") });
    const past = { turnId: "past", tool: "fixture-agent", prompt: "Earlier question", meta: "", items: [{ text: "Earlier answer" }], ms: 1, exitCode: 0, stopped: false, at: 1 };
    engine.tasks.saveThread(root, threadId, { title: "t", updated: 1, sessions: {}, turns: [past] });
    try {
      return await new Promise<string>(resolve => { let text = "";
        engine.run({ tool: "fixture-agent", cwd: root, threadId, turnId: "now", prompt: "hello", sessionId: "saved" }, e => { text += e.text ?? ""; if (e.exitCode !== undefined) resolve(text); }); });
    } finally { await engine.close(); }
  };
  try {
    const [resumed, forgot] = await Promise.all([run("acp", "one"), run("acp-old", "two")]);
    assert.doesNotMatch(resumed, /REPLAYED|Earlier answer|Be brief/); assert.match(resumed, /hello:1$/);
    assert.match(forgot, /Earlier answer/); assert.match(forgot, /Be brief/); assert.match(forgot, /hello:1$/);
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("a follow-up to a worker whose agent forgot the conversation carries its role again and says so", async () => {
  const old = pool("acp-old");
  const w: any = { id: "w", lead: {}, agent: "fixture-agent", cwd: process.cwd(), prompt: "again", role: "implementer", read_only: false, mode: "default", timeout_minutes: 1, session: "expired", currentInput: { id: "m", prompt: "again" } };
  try {
    const lost = await executeManagedWorker(old, w, process.env, new AbortController().signal);
    assert.match(lost.reply, /Worker role: implementer/); assert.match(lost.reply, /could not reopen its earlier conversation/);
    const next = await executeManagedWorker(old, { ...w, session: lost.sessionId }, process.env, new AbortController().signal);
    assert.equal(next.reply, "again:2");
  } finally { await old.close(); }
});

test("a worker that ends without an answer, or is cut off at its limit, failed", async () => {
  const p = pool(), errors: string[] = [];
  const run = (prompt: string) => executeManagedWorker(p, { id: prompt, lead: {}, agent: "fixture-agent", cwd: process.cwd(), prompt, role: "implementer", read_only: false, mode: "default", timeout_minutes: 1 } as any,
    process.env, new AbortController().signal, undefined, e => { if (e.stderr) errors.push(e.stderr); });
  try {
    const silent = await run("silent"), cut = await run("cut");
    assert.equal(silent.code, 1); assert.match(silent.reply, /ended without an answer/);
    assert.equal(cut.code, 1); assert.equal(cut.reply, "half"); assert.match(errors.join(""), /hit its limit \(max_tokens\)/);
  } finally { await p.close(); }
});

test("connected agents are validated, saved for the window and the MCP server, and reload", () => {
  for (const bad of [{ label: "", command: "x" }, { label: "Claude", command: "" }, { label: "Codex", command: "x" }, { label: "A", command: "goose acp & calc" },
    { label: "A", command: "./goose acp" }, { label: "A", command: "goose", keys: ["PATH"] }, { label: "A", command: "C:\\x\\goose.cmd acp" }]) assert.throws(() => addAgent(bad), Error, JSON.stringify(bad));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-agents-")), before = [process.env.USERPROFILE, process.env.HOME];
  process.env.USERPROFILE = process.env.HOME = home;
  try {
    assert.equal(addAgent({ label: "My Goose", command: 'goose acp --profile "two words"', keys: ["GROQ_API_KEY"] }).id, "my-goose");
    assert.deepEqual(adapters["my-goose"].args({ mode: "default" }), ["acp", "--profile", '"two words"']);
    saveAgents(); delete adapters["my-goose"]; loadAgents();
    assert.equal(isToolId("my-goose"), true); assert.deepEqual(adapters["my-goose"].keys, ["GROQ_API_KEY"]);
  } finally {
    delete adapters["my-goose"];
    [process.env.USERPROFILE, process.env.HOME] = before.map(x => x ?? ""); if (before[1] === undefined) delete process.env.HOME;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("ACP settings become the picker's models, in the newer and the older shape", () => {
  const modern = acpCaps({ configOptions: [{ id: "m", category: "model", type: "select", currentValue: "a", options: [{ value: "a", name: "A" }, { value: "b", name: "B" }] },
    { id: "e", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low", name: "Low" }] }] });
  assert.deepEqual(modern.models.map(m => [m.value, m.label, m.efforts]), [["", "Default · A", ["low"]], ["a", "A", ["low"]], ["b", "B", []]]);
  assert.deepEqual(acpCaps({ models: { currentModelId: "x", availableModels: [{ modelId: "x", name: "X" }] } }).models.map(m => m.value), ["", "x"]);
  assert.deepEqual(acpCaps({}).models.map(m => m.value), [""]);
  assert.equal(acpUsage({}), undefined);
});
