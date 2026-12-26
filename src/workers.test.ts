import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { WorkerManager } from "./workers";
import { RuntimePool } from "./runtime";
import { executeManagedWorker } from "./mcp";

test("two workers run concurrently, shared-folder writers serialize, follow-ups keep sessions", async () => {
  const running: string[] = [], release = new Map<string, () => void>();
  const manager = new WorkerManager({ limit: 2, execute: async (w, _emit, signal) => {
    running.push(w.id);
    await new Promise<void>(resolve => { release.set(w.id, resolve); signal.addEventListener("abort", () => resolve(), { once: true }); });
    return { code: signal.aborted ? 130 : 0, reply: "ok", sessionId: w.session ?? "native-session", stopped: signal.aborted };
  } });
  const lead = { id: "lead", cwd: process.cwd(), threadId: "thread", turnId: "turn" };
  const args = { agent: "claude", cwd: process.cwd(), prompt: "inspect", read_only: true };
  const one = manager.start(lead, args), two = manager.start(lead, args), three = manager.start(lead, args);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(running, [one.id, two.id]);
  assert.throws(() => manager.get("other-lead", one.id), /another lead/);
  release.get(one.id)!(); await manager.wait(lead.id, [one.id], 1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(running[2], three.id);
  manager.cancelLead(lead.id); await manager.wait(lead.id, [two.id, three.id], 1000);
  manager.send(lead.id, one.id, "follow up");
  assert.equal(manager.get(lead.id, one.id).session, "native-session");
  manager.cancelLead(lead.id); await manager.wait(lead.id, [one.id], 1000);
  const writer1 = manager.start(lead, { ...args, read_only: false });
  const writer2 = manager.start(lead, { ...args, read_only: false });
  assert.equal(writer1.status, "running");
  assert.equal(writer2.status, "queued");
  manager.cancelLead(lead.id); await manager.wait(lead.id, [writer1.id, writer2.id], 1000);
});

test("a lead gets a worker's result without its own prompt, context or half-written reply sent back", async () => {
  let finish!: () => void;
  const manager = new WorkerManager({ execute: async (_w, emit) => {
    emit({ text: "half", delta: true }); await new Promise<void>(resolve => finish = resolve);
    return { code: 0, reply: "the result", sessionId: "s1", stopped: false };
  } });
  const lead = { id: "lead", cwd: process.cwd(), threadId: "thread", turnId: "turn" };
  const call = async (name: string, args: object) => JSON.parse((await manager.call(lead, name, args)).content[0].text);
  const started = await call("start_agent", { agent: "claude", cwd: process.cwd(), prompt: "x".repeat(2000), context: "a long context", read_only: true });
  await new Promise(resolve => setImmediate(resolve));
  const [running] = await call("wait_agents", { worker_ids: [started.id], timeout_ms: 1 });
  assert.equal(running.status, "running"); assert.doesNotMatch(JSON.stringify([started, running]), /a long|half|x{200}/);
  finish();
  const [done] = await call("wait_agents", { worker_ids: [started.id], timeout_ms: 5000 });
  assert.equal(done.reply, "the result"); assert.equal(done.session, "s1"); assert.doesNotMatch(JSON.stringify(done), /a long context/);
});

test("a waiting lead hears within five minutes what a busy worker is doing", async t => {
  const manager = new WorkerManager({ execute: async (_w, emit) => {
    emit({ activity: [{ tool: "Read", detail: "PLAN.md" }, { tool: "Bash", detail: "npm test", title: "Run the tests" }] });
    return new Promise(() => {});
  } });
  const lead = { id: "lead", cwd: process.cwd(), threadId: "thread", turnId: "turn" };
  const w = manager.start(lead, { agent: "claude", cwd: process.cwd(), prompt: "go", read_only: true });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const waiting = manager.call(lead, "wait_agents", { worker_ids: [w.id], timeout_ms: 1_800_000 });
  t.mock.timers.tick(5 * 60_000);
  const [busy] = JSON.parse((await waiting).content[0].text);
  assert.equal(busy.status, "running"); assert.equal(busy.steps, 2); assert.equal(busy.doing, "Bash: Run the tests");
});

test("a model its provider withdrew is refused at once, after a restart too; other failures may be tried again", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-gone-"));
  const lead = { id: "lead", cwd: process.cwd(), threadId: "thread", turnId: "turn" };
  const args = (model: string) => ({ agent: "opencode", model, cwd: process.cwd(), prompt: "go", read_only: true });
  try {
    const manager = new WorkerManager({ root, execute: async (w, emit) => {
      emit({ stderr: w.model === "p/old" ? "Internal error: Model 'old' was supported through 2026-12-22 (UTC) and is no longer available. Use 'new' instead.\n" : "Model p/busy is overloaded\n" });
      return { code: 1, reply: "", stopped: false };
    } });
    const ids = ["p/old", "p/busy"].map(m => manager.start(lead, args(m)).id); await manager.wait(lead.id, ids, 60000);
    for (const m of [manager, new WorkerManager({ root, execute: async () => new Promise(() => {}) })]) {
      assert.throws(() => m.start(lead, args("p/old")), /did not run last time.*Use 'new' instead/);
      assert.equal(m.goneModel("opencode", "p/busy"), undefined);
      assert.equal(m.goneModel("claude", "p/old"), undefined);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a model this account may not use is set aside for a day, in each vendor's own words", async () => {
  const lead = { id: "lead", cwd: process.cwd(), threadId: "thread", turnId: "turn" };
  const said: Record<string, string> = {
    a: "The model `x` does not exist or you do not have access to it.", b: "The 'x' model is not supported when using Codex with a ChatGPT account.",
    c: "There's an issue with the selected model (x). It may not exist or you may not have access to it.", d: "models/x is not found for API version v1beta", e: '{"code":"model_not_found"}',
    ok1: "You exceeded your current quota", ok2: "The model wrote a file that was not found by the check", ok3: "Rate limit reached for model x" };
  const manager = new WorkerManager({ execute: async (w, emit) => { emit({ stderr: said[w.model!] }); return { code: 1, reply: "", stopped: false }; } });
  const ids = Object.keys(said).map(model => manager.start(lead, { agent: "opencode", model, cwd: process.cwd(), prompt: "go", read_only: true }).id); await manager.wait(lead.id, ids, 60000);
  assert.deepEqual(Object.keys(said).filter(m => manager.goneModel("opencode", m)), ["a", "b", "c", "d", "e"]);
  const { now } = Date;
  try { Date.now = () => now() + 25 * 3600_000; assert.equal(manager.goneModel("opencode", "a"), undefined, "access may have been granted"); } finally { Date.now = now; }
});

test("persistence marks unfinished workers interrupted without replay and preserves completed sessions", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-workers-"));
  try {
    const manager = new WorkerManager({ root, execute: async () => new Promise(() => {}) });
    const lead = { id: "lead", cwd: process.cwd(), threadId: "thread", turnId: "turn" };
    const w = manager.start(lead, { agent: "codex", cwd: process.cwd(), prompt: "read", read_only: true });
    let calls = 0;
    const restarted = new WorkerManager({ root, execute: async () => { calls++; throw new Error("must not replay"); } });
    assert.equal(restarted.get("lead", w.id).status, "interrupted");
    assert.equal(calls, 0);
    assert.throws(() => restarted.send("wrong", w.id, "resume"), /another lead/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("validation rejects escape paths, recursive delegation, unsafe models and invalid timeouts", () => {
  const manager = new WorkerManager({ execute: async () => { throw new Error("not reached"); } });
  const lead = { id: "lead", cwd: process.cwd(), threadId: "thread", turnId: "turn", unaskedRoot: process.cwd() };
  const args = { agent: "claude", cwd: process.cwd(), prompt: "read" };
  assert.throws(() => manager.start(lead, { ...args, agent: "opencode" }), /guarded/);
  assert.throws(() => manager.start(lead, { ...args, model: "bad & flag" }), /model/);
  assert.throws(() => manager.start(lead, { ...args, timeout_minutes: 0 }), /timeout/);
  assert.throws(() => manager.start(lead, { ...args, cwd: os.tmpdir() }), /inside/);
  assert.throws(() => manager.start(lead, { ...args, cwd: path.join(process.cwd(), ".git", "hooks") }), /cannot be in \.git/);
});

test("worker usage survives restart and stays scoped to its project", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-worker-usage-"));
  try {
    const options = { root, execute: async () => ({ code: 0, reply: "ok", stopped: false, usage: { input: 3, output: 2 } }) };
    const manager = new WorkerManager(options);
    const lead = { id: "lead", cwd: process.cwd(), threadId: "thread", turnId: "turn" };
    const w = manager.start(lead, { agent: "codex", cwd: process.cwd(), prompt: "read", read_only: true });
    await manager.wait(lead.id, [w.id], 1000);
    manager.send(lead.id, w.id, "again"); await manager.wait(lead.id, [w.id], 1000);
    const restored = new WorkerManager(options);
    assert.deepEqual(restored.get(lead.id, w.id).usage, { input: 6, output: 4 });
    assert.equal(restored.usageRows([process.cwd()]).reduce((n, r) => n + r.input + r.output, 0), 10);
    assert.deepEqual(restored.usageRows([os.tmpdir()]), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("live worker usage reaches budget enforcement and is not counted twice at completion", async () => {
  const lead = { id: "lead", cwd: process.cwd(), threadId: "thread", turnId: "turn" };
  const manager = new WorkerManager({ execute: async (_w, emit, signal) => {
    emit({ usage: { input: 7, output: 3 } });
    await new Promise<void>(resolve => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true }); });
    return { code: 130, reply: "stopped", stopped: true, usage: { input: 7, output: 3 } };
  }, onChange: w => { if ((w.usage?.input ?? 0) + (w.usage?.output ?? 0) >= 10 && ["running", "waiting"].includes(w.status)) manager.cancelLead(lead.id); } });
  const w = manager.start(lead, { agent: "codex", cwd: process.cwd(), prompt: "work", read_only: true });
  const [done] = await manager.wait(lead.id, [w.id], 300);
  try {
    assert.equal(done.status, "interrupted");
    assert.deepEqual(done.usage, { input: 7, output: 3 });
    assert.equal(manager.usageRows([process.cwd()]).reduce((n, r) => n + r.input + r.output, 0), 10);
  } finally { await manager.close(); }
});

test("writers from different leads serialize when they target the same outside folder", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-worker-targets-"));
  for (const dir of ["one", "two", "shared"]) fs.mkdirSync(path.join(root, dir));
  const manager = new WorkerManager({ execute: async (_w, _emit, signal) => {
    await new Promise<void>(resolve => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true }); });
    return { code: 130, reply: "stopped", stopped: true };
  } });
  try {
    const first = manager.start({ id: "one", cwd: path.join(root, "one"), threadId: "thread", turnId: "turn" }, { agent: "claude", cwd: path.join(root, "shared"), prompt: "edit" });
    const second = manager.start({ id: "two", cwd: path.join(root, "two"), threadId: "thread", turnId: "turn" }, { agent: "codex", cwd: path.join(root, "shared"), prompt: "edit" });
    assert.equal(first.status, "running"); assert.equal(second.status, "queued");
  } finally { await manager.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("a cancelled writer retains its lock until native process closure", async () => {
  const pool = new RuntimePool({ room: () => 3, spawn: (tool, _args, opts) => spawn(process.execPath,
    [path.join(__dirname, "../scripts/runtime-fixture.cjs"), tool], { ...opts, shell: false }) });
  let firstClosed = 0, secondStarted = 0, began!: () => void;
  const started = new Promise<void>(resolve => began = resolve);
  let closure = Promise.resolve();
  const manager = new WorkerManager({ execute: (w, emit, signal) => {
    if (w.prompt !== "background") secondStarted = Date.now();
    return executeManagedWorker(pool, w, process.env, signal, r => {
      if (w.prompt === "background") {
        closure = r.closed.then(() => new Promise<void>(resolve => setTimeout(() => { firstClosed = Date.now(); resolve(); }, 100)));
        Object.defineProperty(r, "closed", { value: closure });
      }
    }, e => { emit(e); if (e.activity) began(); });
  } });
  const lead = { id: "lead", cwd: process.cwd(), threadId: "thread", turnId: "turn" };
  try {
    const first = manager.start(lead, { agent: "claude", cwd: process.cwd(), prompt: "background" });
    const second = manager.start(lead, { agent: "claude", cwd: process.cwd(), prompt: "second" });
    // Work Claude left in the background outlives a turn, so this Stop ends the process.
    await started; manager.stop(lead.id, first.id);
    await manager.wait(lead.id, [first.id, second.id], 60000); await closure;
    assert.ok(secondStarted >= firstClosed, "Queued writer started before the cancelled process closed");
  } finally { const workers = manager.close(); await pool.close(); await workers; }
});

test("streamed worker text is published in batches, other events at once, and the final record is exact", async () => {
  const published: string[] = [];
  const manager = new WorkerManager({ onChange: w => published.push(w.reply), execute: async (_w, emit) => {
    for (let i = 0; i < 2000; i++) emit({ text: "x", delta: true });
    emit({ activity: [{ tool: "Bash", detail: "ls" }] });
    assert.equal(published.at(-1)!.length, 2000, "a non-text event carries the text so far");
    return { code: 0, reply: "x".repeat(2000), stopped: false };
  } });
  const lead = { id: "lead", cwd: process.cwd(), threadId: "thread", turnId: "turn" };
  const w = manager.start(lead, { agent: "claude", cwd: process.cwd(), prompt: "go", read_only: true });
  const [done] = await manager.wait(lead.id, [w.id], 60000);
  assert.equal(done.status, "done");
  assert.equal(done.reply.length, 2000);
  assert.ok(published.length < 10, `published ${published.length} times`);
  assert.equal(published.at(-1)!.length, 2000);
});

test("a worker's text with undefined fields is batched as new text only, and a whole record cancels the batch", async () => {
  const seen: { reply: string; added?: string }[] = [];
  let finish!: () => void;
  const manager = new WorkerManager({ onChange: (w, e) => seen.push({ reply: w.reply, added: e?.replyAdded }), execute: async (_w, emit) => {
    emit({ text: "one", delta: true, sessionId: undefined, activity: undefined, usage: undefined, permission: undefined, cancel: undefined });
    await new Promise(resolve => setTimeout(resolve, 300));
    emit({ text: " two", delta: true });
    emit({ activity: [{ tool: "Bash", detail: "ls" }] });
    await new Promise(resolve => setTimeout(resolve, 300));
    await new Promise<void>(resolve => finish = resolve);
    return { code: 0, reply: "one two", stopped: false };
  } });
  const lead = { id: "lead", cwd: process.cwd(), threadId: "thread", turnId: "turn" };
  const w = manager.start(lead, { agent: "gemini", cwd: process.cwd(), prompt: "go", read_only: true });
  while (!finish) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(seen.filter(s => s.added), [{ reply: "", added: "one" }]);
  assert.equal(seen.at(-1)!.reply, "one two", "the activity publish covered the pending text");
  finish();
  assert.equal((await manager.wait(lead.id, [w.id], 60000))[0].reply, "one two");
});
