import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorkerManager, workerInput } from "./workers";

const lead = { id: "lead", cwd: process.cwd(), threadId: "thread", turnId: "turn" };
test("dispatch and streamed persistence failures abort cleanly and release owned slots and leases", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-dispatch-save-"));
  const rename = fs.renameSync;
  let held = false, writes = 0, calls = 0, missing = false;
  const manager = new WorkerManager({ root, acquire: () => { if (missing) throw Error("project removed"); held = true; return () => { held = false; }; },
    execute: async () => { calls++; return { code: 0, stopped: false, reply: "must not run" }; } });
  try {
    fs.renameSync = (from, to) => { if (++writes === 2) throw Error("dispatch save failed"); rename(from, to); };
    const failed = manager.start(lead, { agent: "claude", cwd: process.cwd(), prompt: "edit" });
    assert.equal(failed.status, "error"); assert.equal(calls, 0); assert.equal(held, false);
    fs.renameSync = rename;
    missing = true;
    const unavailable = manager.start(lead, { agent: "claude", cwd: process.cwd(), prompt: "edit" });
    assert.equal(unavailable.status, "error"); assert.match(unavailable.error!, /project removed/);
    assert.equal(calls, 0); assert.equal(held, false);
    const stream = new WorkerManager({ root: path.join(root, "stream"), execute: async (_w, emit, signal) => {
      fs.renameSync = () => { throw Error("usage save failed"); };
      try { emit({ usage: { input: 1, output: 1 } }); } finally { fs.renameSync = rename; }
      assert.equal(signal.aborted, true);
      return { code: 130, stopped: true, reply: "stopped" };
    } });
    const w = stream.start(lead, { agent: "claude", cwd: process.cwd(), prompt: "inspect", read_only: true });
    const [stopped] = await stream.wait(lead.id, [w.id], 1000);
    assert.equal(stopped.status, "interrupted"); assert.match(stopped.error!, /persist worker progress/);
    await stream.close();
  } finally { fs.renameSync = rename; await manager.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
test("a failed atomic save rolls back admission and stable-id retries persist before acknowledgment", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-queue-rollback-"));
  const rename = fs.renameSync;
  const manager = new WorkerManager({ root, execute: async w => ({ code: 0, stopped: false, reply: w.prompt }) });
  try {
    fs.renameSync = () => { throw new Error("injected disk failure"); };
    assert.throws(() => manager.start(lead, { agent: "claude", cwd: process.cwd(), prompt: "initial", read_only: true }), /disk failure/);
    assert.equal(manager.all().length, 0);
    fs.renameSync = rename;
    const w = manager.start(lead, { agent: "claude", cwd: process.cwd(), prompt: "initial", read_only: true });
    await manager.wait(lead.id, [w.id], 1000);
    fs.renameSync = () => { throw new Error("injected disk failure"); };
    assert.throws(() => manager.send(lead.id, w.id, "important correction", "stable-id"), /disk failure/);
    assert.equal(manager.get(lead.id, w.id).currentInput, undefined);
    fs.renameSync = rename;
    manager.send(lead.id, w.id, "important correction", "stable-id");
    await manager.wait(lead.id, [w.id], 1000);
    const recovered = new WorkerManager({ root, execute: async () => { throw Error("no replay"); } });
    assert.equal(recovered.get(lead.id, w.id).currentInput?.id, "stable-id");
    assert.equal(recovered.get(lead.id, w.id).reply, "important correction");
  } finally { fs.renameSync = rename; await manager.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
test("busy follow-ups persist, deduplicate and run in order in the same native conversation", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-followups-"));
  const seen: string[] = [], sessions: (string | undefined)[] = [];
  let release!: () => void;
  const manager = new WorkerManager({ root, execute: async w => {
    seen.push(w.prompt); sessions.push(w.session);
    if (w.prompt === "initial") await new Promise<void>(resolve => release = resolve);
    return { code: 0, stopped: false, reply: w.prompt, sessionId: "same-native-session" };
  } });
  try {
    const w = manager.start(lead, { agent: "claude", cwd: process.cwd(), prompt: "initial", read_only: true });
    await new Promise(resolve => setImmediate(resolve));
    manager.send(lead.id, w.id, "one", "message-one");
    manager.send(lead.id, w.id, "one", "message-one");
    manager.send(lead.id, w.id, "two", "message-two");
    assert.deepEqual(manager.get(lead.id, w.id).pendingInputs?.map(m => m.prompt), ["one", "two"]);
    let replayed = 0;
    const recovered = new WorkerManager({ root, execute: async () => { replayed++; throw Error("no replay"); } });
    assert.equal(recovered.get(lead.id, w.id).status, "interrupted");
    assert.equal(recovered.get(lead.id, w.id).pendingInputs?.length, 2); assert.equal(replayed, 0);
    release();
    await manager.wait(lead.id, [w.id], 1000);
    assert.deepEqual(seen, ["initial", "one", "two"]);
    assert.deepEqual(sessions, [undefined, "same-native-session", "same-native-session"]);
    manager.send(lead.id, w.id, "two", "message-two");
    await new Promise(resolve => setImmediate(resolve)); assert.equal(seen.length, 3);
    assert.throws(() => manager.send("another-lead", w.id, "steal", "x"), /another lead/);
  } finally { release?.(); await manager.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
test("stopping cancels queued inputs and scout/reviewer roles force provider plan modes", async () => {
  const seen: string[] = [];
  const manager = new WorkerManager({ execute: async (w, _emit, signal) => {
    seen.push(w.prompt);
    await new Promise<void>(resolve => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true }); });
    return { code: 130, stopped: true, reply: "stopped" };
  } });
  try {
    const args = { agent: "codex", cwd: process.cwd(), prompt: "inspect", role: "reviewer", read_only: false };
    assert.equal(workerInput(args, lead).read_only, true);
    assert.throws(() => workerInput({ ...args, worktree: true }, lead), /Read-only/);
    assert.throws(() => workerInput({ ...args, context: "x".repeat(16001) }, lead), /context/);
    assert.throws(() => workerInput({ ...args, role: "administrator" }, lead), /role/);
    const w = manager.start(lead, args);
    await new Promise(resolve => setImmediate(resolve));
    manager.send(lead.id, w.id, "never execute", "cancel-me"); manager.stop(lead.id, w.id);
    const [stopped] = await manager.wait(lead.id, [w.id], 1000);
    assert.equal(stopped.status, "interrupted"); assert.deepEqual(stopped.pendingInputs, []);
    assert.deepEqual(seen, ["inspect"]);
  } finally { await manager.close(); }
});
