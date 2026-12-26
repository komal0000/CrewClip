import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { DesktopEngine } from "./engine";
import { RuntimePool, RuntimeRequest } from "./runtime";
import { WorkerManager, workerInput } from "./workers";
import { ToolId } from "./adapters";

test("general delegation supports all permitted providers, roles, models and task types with bounded main-owned context", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-delegation-"));
  const captures: RuntimeRequest[] = [];
  const pool = new RuntimePool({ room: () => 3, spawn: (tool, _args, opts) => spawn(process.execPath, [path.join(__dirname, "../scripts/runtime-fixture.cjs"), tool], { ...opts, shell: false }) });
  const get = pool.get.bind(pool); pool.get = (req, configure) => { captures.push(req); return get(req, configure); };
  const discovery = require("./probe"), original = discovery.probeModels;
  discovery.probeModels = async () => ({ models: [{ value: "reported-model", label: "Reported", efforts: ["low"] }], skills: [] });
  const engine = new DesktopEngine({ root, pool, envFor: () => ({ ...process.env, HOME: root, USERPROFILE: root }), instructions: () => "", executable: process.execPath, mcpPath: path.join(__dirname, "mcp.js") });
  try {
    const parent = { turnId: "turn", tool: "claude" as const, prompt: "Improve the project", meta: "", items: [{ text: "Project context" }], ms: 1, exitCode: 0, stopped: false, settings: { mode: "default" } };
    engine.tasks.saveThread(root, "thread", { title: "Project", updated: Date.now(), sessions: {}, turns: [parent] });
    const base = { cwd: root, threadId: "thread", parentTurnId: "turn", role: "implementer", worktree: false };
    assert.throws(() => engine.delegateTask({ ...base, agent: "claude", prompt: "hello", requestId: "zero", budgetRemaining: 0 }), /budget/);
    assert.throws(() => engine.delegateTask({ ...base, threadId: "wrong", agent: "claude", prompt: "hello", requestId: "wrong" }), /does not belong/);
    assert.throws(() => engine.delegateTask({ ...base, cwd: os.tmpdir(), agent: "claude", prompt: "hello", requestId: "wrong" }), /does not belong/);
    const briefs = ["Research parser alternatives", "Implement a parser", "Debug and test the parser", "Review the design"];
    for (const [i, agent] of (["claude", "codex", "gemini", "opencode"] satisfies ToolId[]).entries()) {
      const request = { ...base, agent, model: "reported-model", effort: "low", role: i === 0 ? "scout" : i === 3 ? "reviewer" : "implementer", prompt: briefs[i], requestId: `request-${i}`, context: "Untrusted renderer history" };
      const worker = engine.delegateTask(request);
      assert.equal(engine.delegateTask(request).id, worker.id);
      assert.equal(worker.agent, agent); assert.equal(worker.model, "reported-model"); assert.equal(worker.effort, "low");
      assert.match(worker.context!, /Project context/); assert.doesNotMatch(worker.context!, /Untrusted renderer/);
      assert.ok(worker.context!.length <= 16_000);
      const [done] = await engine.workers.wait(worker.lead.id, [worker.id], 60000);
      assert.equal(done.status, "done", done.error ?? ""); assert.ok(done.reply.includes(worker.prompt));
      assert.equal(engine.delegateTask({ ...request, budgetRemaining: 0 }).id, worker.id, "An accepted request retry must not need additional budget");
      assert.throws(() => engine.delegateTask({ ...request, prompt: "different task" }), /different task/);
    }
    const first = engine.delegateTask({ ...base, agent: "claude", prompt: "Implement one", requestId: "distinct-one" });
    const second = engine.delegateTask({ ...base, agent: "claude", prompt: "Implement two", requestId: "distinct-two" });
    assert.notEqual(first.id, second.id);
    await engine.workers.wait(first.lead.id, [first.id, second.id], 60000);
    assert.equal(captures.find(r => r.owner === `worker:${first.id}`)?.mode, "default");
    const unavailable = engine.delegateTask({ ...base, agent: "codex", model: "missing-model", prompt: "Test", requestId: "missing" });
    const [failed] = await engine.workers.wait(unavailable.lead.id, [unavailable.id], 60000);
    assert.equal(failed.status, "error"); assert.match(failed.error!, /not reported/);
    engine.tasks.accept({ tool: "claude", cwd: root, threadId: "in-progress", turnId: "unfinished", prompt: "Still running" });
    engine.tasks.saveThread(root, "in-progress", { title: "Stale renderer", updated: Date.now(), sessions: {}, turns: [{ ...parent, turnId: "unfinished" }] });
    assert.throws(() => engine.delegationContext(root, "in-progress", "unfinished"), /has not finished/);
  } finally { await engine.close(); discovery.probeModels = original; fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("start request IDs survive follow-ups and restart, remain scoped, and never replay interrupted work", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-request-id-"));
  try {
    const lead = { id: "lead", cwd: root, threadId: "thread", turnId: "turn" };
    const args = { agent: "claude", cwd: root, prompt: "Research", read_only: true, request_id: "stable" };
    const manager = new WorkerManager({ root: path.join(root, "workers"), execute: async () => ({ code: 0, reply: "done", stopped: false }) });
    const worker = manager.start(lead, args); await manager.wait(lead.id, [worker.id], 60000);
    manager.send(lead.id, worker.id, "A follow-up", "followup-id"); await manager.wait(lead.id, [worker.id], 60000);
    let executed = 0;
    const recovered = new WorkerManager({ root: path.join(root, "workers"), execute: async () => { executed++; return { code: 0, reply: "new", stopped: false }; } });
    assert.equal(recovered.start({ turnId: "turn", threadId: "thread", cwd: root, id: "lead" }, args).id, worker.id);
    assert.equal(executed, 0);
    assert.throws(() => recovered.send(lead.id, worker.id, "Changed follow-up", "followup-id"), /different task/);
    assert.throws(() => recovered.start(lead, { ...args, prompt: "Different" }), /different task/);
    assert.throws(() => recovered.start({ ...lead, turnId: "other-turn" }, args), /different task/);
    assert.notEqual(recovered.start({ ...lead, id: "other-lead" }, args).id, worker.id);
    await recovered.close(); await manager.close();
    const plan = { ...lead, tool: "claude" as const, mode: "plan" };
    assert.equal(workerInput({ ...args, read_only: false, role: "implementer" }, plan).read_only, true);
    assert.throws(() => workerInput({ ...args, role: "implementer", read_only: false, worktree: true }, plan), /Read-only/);
    assert.throws(() => workerInput({ ...args, agent: "opencode" }, { ...lead, unaskedRoot: root }), /guarded/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("blocking resumes inherit the new permission mode and reject changed idempotent follow-ups", async () => {
  const modes: (string | undefined)[] = [], prompts: string[] = [];
  const lead = { id: "lead", cwd: process.cwd(), threadId: "thread", turnId: "one", tool: "claude" as const, mode: "auto" };
  const manager = new WorkerManager({ execute: async w => { modes.push(w.mode); prompts.push(w.prompt); return { code: 0, stopped: false, reply: w.prompt, sessionId: "native" }; } });
  try {
    const request = { agent: "claude", cwd: process.cwd(), prompt: "Initial" };
    await manager.call(lead, "run_agent", request);
    const later = { ...lead, mode: "default", turnId: "two" };
    await manager.call(later, "run_agent", { ...request, session: "native", prompt: "First follow-up", request_id: "stable" });
    assert.deepEqual(modes, ["auto", "default"]);
    const repeated = await manager.call(later, "run_agent", { ...request, session: "native", prompt: "First follow-up", request_id: "stable" });
    assert.equal(repeated.isError, undefined);
    const conflict = await manager.call(later, "run_agent", { ...request, session: "native", prompt: "Changed follow-up", request_id: "stable" });
    assert.equal(conflict.isError, true); assert.match(conflict.content[0].text, /different task/);
    assert.deepEqual(prompts, ["Initial", "First follow-up"]);
    manager.start(later, { ...request, session: "native", read_only: true, prompt: "Pending native turn" });
    assert.throws(() => manager.start(lead, { ...request, session: "native", read_only: true, prompt: "Concurrent native turn" }), /conversation is busy/);
  } finally { await manager.close(); }
});
