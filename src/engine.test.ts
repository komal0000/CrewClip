import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { DesktopEngine } from "./engine";
import { RuntimePool } from "./runtime";
test("session is reserved before async preparation, including another runtime", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-admission-"));
  const pool = new RuntimePool({ room: () => 3, spawn: (tool, _args, opts) => spawn(process.execPath, [path.join(__dirname, "../scripts/runtime-fixture.cjs"), tool], { ...opts, shell: false }) });
  const engine = new DesktopEngine({ root, pool, envFor: () => process.env, instructions: () => "", executable: process.execPath, mcpPath: path.join(__dirname, "mcp.js") });
  let release!: (images: []) => void;
  const images = new Promise<[]>(resolve => release = resolve);
  let finished!: () => void;
  const done = new Promise<void>(resolve => finished = resolve);
  const req = { tool: "claude", cwd: root, threadId: "thread", turnId: "one", prompt: "hello" };
  try {
    engine.run(req, e => { if (e.exitCode !== undefined) finished(); }, images);
    assert.throws(() => engine.run({ ...req, tool: "codex", turnId: "two" }, () => {}), /already running/);
    assert.equal(engine.tasks.list([root]).length, 1);
    release([]); await done;
    assert.equal(engine.tasks.load(root, "thread")!.turns[0].exitCode, 0);
  } finally { release([]); await done; await engine.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});
test("a resumed session is reminded of delegation once, on its first turn in a new runtime", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-reminder-"));
  const pool = new RuntimePool({ room: () => 3, spawn: (tool, _args, opts) => spawn(process.execPath, [path.join(__dirname, "../scripts/runtime-fixture.cjs"), tool], { ...opts, shell: false }) });
  const engine = new DesktopEngine({ root, pool, envFor: () => process.env, instructions: () => "", executable: process.execPath, mcpPath: path.join(__dirname, "mcp.js") });
  const turn = (turnId: string, sessionId: string) => new Promise<string>(resolve => {
    let text = "";
    engine.run({ tool: "claude", cwd: root, threadId: "thread", turnId, prompt: "hello", sessionId }, e => { text += e.text ?? ""; if (e.exitCode !== undefined) resolve(text); });
  });
  try {
    const first = await turn("one", "native-session");
    assert.match(first, /choose the agent and the model that suit the job yourself/);
    assert.match(first, /Respect explicit instructions not to delegate/);
    assert.match(first, /Use the agent and model the user names/);
    assert.match(first, /Current user task:\nhello:1$/);
    assert.equal(await turn("two", "native-session"), "hello:2");
  } finally { await engine.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});
test("desktop engine shares runtimes, completes turns, persists worker follow-ups, and stops descendants", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-engine-"));
  const pool = new RuntimePool({ room: () => 3, spawn: (tool, _args, opts) => spawn(process.execPath, [path.join(__dirname, "../scripts/runtime-fixture.cjs"), tool], { ...opts, shell: false }) });
  const engine = new DesktopEngine({ root, pool, envFor: () => process.env, instructions: () => "", executable: process.execPath, mcpPath: path.join(__dirname, "mcp.js") });
  try {
    const req = { tool: "claude", cwd: root, threadId: "thread", turnId: "turn", mode: "default", prompt: "hello" };
    let complete!: () => void;
    const done = new Promise<void>(r => complete = r);
    const events: any[] = [];
    engine.run(req, e => { events.push(e); if (e.exitCode !== undefined) complete(); }); await done;
    assert.equal(events.filter(e => e.exitCode !== undefined).length, 1);
    assert.equal(events.find(e => e.text).text, "hello:1", "a new session has the capabilities in its system prompt");
    const lead = engine.leadFor(req);
    const started = await engine.workerTool(lead.id, "start_agent", { agent: "claude", cwd: root, prompt: "worker", read_only: true });
    const w = JSON.parse(started.content[0].text);
    assert.ok(w.id);
    const [first] = await engine.workers.wait(lead.id, [w.id], 60000);
    assert.equal(first.reply, "worker:1");
    engine.workers.send(lead.id, w.id, "again");
    const [second] = await engine.workers.wait(lead.id, [w.id], 60000);
    assert.equal(second.reply, "again:2");
    const active = engine.workers.start(lead, { agent: "claude", cwd: root, prompt: "hang", read_only: true });
    engine.stopLead(lead.id);
    const [stopped] = await engine.workers.wait(lead.id, [active.id], 60000);
    assert.equal(stopped.status, "interrupted");
  } finally { await engine.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});
