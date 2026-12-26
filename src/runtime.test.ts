import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { AgentRuntime, RuntimePool, RuntimeEvent } from "./runtime";

const pool = (idleMs: number | undefined = 60_000, room = () => 3) => new RuntimePool({ idleMs, room, spawn: (tool, _args, opts) =>
  spawn(process.execPath, [path.join(__dirname, "../scripts/runtime-fixture.cjs"), tool], { ...opts, shell: false }) });
const request = (tool: "claude" | "codex", owner = "a") => ({ tool, owner, cwd: process.cwd(), mode: tool === "claude" ? "default" : "workspace-write", env: process.env });
for (const tool of ["claude", "codex"] as const) {
  test(`${tool}: follow-ups reuse a process, finish per turn, and reject stale events`, async () => {
    const p = pool();
    try {
      const r = p.get(request(tool));
      const first = await r.run("one", () => {});
      assert.equal(first.reply, "one:1");
      assert.deepEqual(first.usage, { input: 2, output: 1 });
      assert.equal(p.get({ ...request(tool), sessionId: first.sessionId }), r);
      const second = await Promise.race([r.run("two", () => {}), new Promise<null>(resolve => setTimeout(() => resolve(null), 1000))]);
      assert.equal(second?.reply, "two:2");
      assert.equal(r.alive, true);
    } finally { p.close(); }
  });
  test(`${tool}: approvals belong to the active turn`, async () => {
    const p = pool();
    try {
      const r = p.get(request(tool));
      const events: RuntimeEvent[] = [];
      const result = await r.run("ask", e => { events.push(e); if (e.permission) r.answer(e.permission.id, { behavior: "allow" }); });
      assert.equal(result.code, 0);
      assert.equal(events.filter(e => e.permission).length, 1);
      assert.equal(r.answer("ask", { behavior: "allow" }), false);
    } finally { p.close(); }
  });
  test(`${tool}: crash fails once without replay, settings and owners do not share`, async () => {
    const p = pool();
    try {
      const r = p.get(request(tool));
      assert.notEqual(p.get(request(tool, "b")), r);
      assert.notEqual(p.get({ ...request(tool), instructions: "other" }), r);
      const current = p.get(request(tool));
      const failed = await current.run("crash", () => {});
      assert.equal(failed.code, 2);
      assert.equal(current.alive, false);
      assert.notEqual(p.get(request(tool)), current);
    } finally { p.close(); }
  });
}
test("codex: a turn counts all its model calls, not the last one or the thread's earlier ones", async () => {
  const p = pool();
  try {
    const r = p.get({ ...request("codex"), sessionId: "old-thread" });
    assert.deepEqual((await r.run("three calls", () => {})).usage, { input: 6, output: 3 });
    assert.deepEqual((await r.run("one", () => {})).usage, { input: 2, output: 1 });
  } finally { p.close(); }
});
test("codex: a saved API key signs in, in memory only, and a refused one says so", async () => {
  const seen: string[][] = [], errors: string[] = [];
  const p = new RuntimePool({ spawn: (tool, args, opts) => { seen.push(args); return spawn(process.execPath, [path.join(__dirname, "../scripts/runtime-fixture.cjs"), tool], { ...opts, shell: false }); } });
  const run = (key: string, owner: string) => p.get({ ...request("codex", owner), env: { ...process.env, OPENAI_API_KEY: key } }).run("one", e => { if (e.stderr) errors.push(e.stderr); });
  try {
    assert.equal((await run("good", "a")).reply, "one:1");
    assert.ok(seen[0].includes("cli_auth_credentials_store=ephemeral"));
    assert.notEqual((await run("bad", "b")).code, 0); assert.match(errors.join(""), /login refused/);
  } finally { p.close(); }
});
test("idle runtimes expire; active runtimes do not; stop completes the turn", async () => {
  const p = pool(30);
  try {
    const r = p.get(request("codex"));
    const turn = r.run("hang", () => {});
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(r.alive, true);
    r.stop();
    assert.notEqual((await turn).code, 0);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(r.alive, false);
  } finally { p.close(); }
});

test("only so many idle agents stay open: finished workers go first, then the one unused longest, never a busy one", async () => {
  let room = 3;
  const p = pool(undefined, () => room);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  try {
    const turn = async (owner: string) => { const r = p.get(request("claude", owner)); await r.run("one", () => {}); await settle(); return r; };
    const a = await turn("a"), b = await turn("b"), w = await turn("worker:1");
    assert.deepEqual([a, b, w].map(r => r.alive), [true, true, true]);
    const c = await turn("c");
    assert.deepEqual([a, b, w, c].map(r => r.alive), [true, true, false, true], "the finished worker goes before an older chat");
    assert.equal(p.get(request("claude", "a")), a);
    const hang = b.run("hang", () => {});
    room = 1; // memory ran short
    const d = await turn("d");
    assert.deepEqual([a, b, c, d].map(r => r.alive), [false, true, false, true], "the busy agent and the latest stay");
    b.stop(); await hang; await settle();
    assert.deepEqual([b, d].map(r => r.alive), [true, false]);
  } finally { await p.close(); }
});

test("idle time does not close claude while its background work runs, up to a limit; then it counts from the end of the work", async () => {
  const make = (backgroundMs: number) => new RuntimePool({ idleMs: 150, backgroundMs, room: () => 3, spawn: (tool, _args, opts) =>
    spawn(process.execPath, [path.join(__dirname, "../scripts/runtime-fixture.cjs"), tool], { ...opts, shell: false }) });
  const p = make(60_000), short = make(300), after = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  try {
    const r = p.get(request("claude")), endless = short.get(request("claude"));
    await Promise.all([r.run("job 1000", () => {}), endless.run("job 60000", () => {})]);
    await after(700);
    assert.equal(r.alive, true, "still working in the background");
    assert.equal(endless.alive, false, "work that never ends does not hold the process for ever");
    await after(1200);
    assert.equal(r.alive, false, "closed once the work was over and the idle time passed");
  } finally { await Promise.all([p.close(), short.close()]); }
});

test("claude: Stop during a subagent the turn waits for keeps the process", async () => {
  const p = pool();
  try {
    const r = p.get(request("claude"));
    const turn = r.run("subagent", () => {});
    await new Promise(resolve => setTimeout(resolve, 500)); r.stop();
    assert.equal((await turn).code, 130); assert.equal(r.alive, true);
  } finally { await p.close(); }
});

test("claude: a turn it begins by itself never ends the user's turn in place of the answer, and is not lost when nobody takes it", async () => {
  const p = pool(), wait = AgentRuntime.behindMs;
  AgentRuntime.behindMs = 1000;
  try {
    const r = p.get(request("claude")), other = p.get(request("claude", "b"));
    const [raced, absorbed] = await Promise.all([r.run("race", () => {}), other.run("absorbed", () => {})]);
    assert.equal(raced.reply, "the tests passed\n\nrace:1", "the user's own answer arrives");
    assert.equal(absorbed.code, 0); assert.equal(absorbed.reply, "both answered", "one turn that answered both does not hang");
    await r.run("wake 50", () => {});
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal((await r.run("next", () => {})).reply, "the tests passed\n\nnext:3", "nobody took it, so the next turn has it");
    let own: Promise<unknown> | undefined, note = "";
    r.onWake = n => { note = n; own = r.adopt(() => {}); };
    await r.run("wake 50", () => {});
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(note, 'Background command "tests" completed');
    assert.equal((await own as any).reply, "the tests passed"); assert.equal(r.busy, false);
    assert.equal((await r.run("last", () => {})).reply, "last:5");
  } finally { AgentRuntime.behindMs = wait; await p.close(); }
});

test("claude does not wait for the delegation server, unless the user set a wait", async () => {
  const seen: (string | undefined)[] = [];
  const p = new RuntimePool({ room: () => 3, spawn: (tool, _args, opts) => { seen.push(opts.env?.CLAUDE_CODE_MCP_STARTUP_WAIT_MS);
    return spawn(process.execPath, [path.join(__dirname, "../scripts/runtime-fixture.cjs"), tool], { ...opts, shell: false }); } });
  const { CLAUDE_CODE_MCP_STARTUP_WAIT_MS: _, ...env } = process.env;
  const configure = () => ({ mcp: { file: "x.json", server: { command: "x", args: [], env: {} } }, close() {} });
  try {
    p.get({ ...request("claude", "lead"), env }, configure);
    p.get({ ...request("claude", "worker:1"), env });
    p.get({ ...request("claude", "own"), env: { ...env, CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "9" } }, configure);
    assert.deepEqual(seen, ["0", undefined, "9"]);
  } finally { await p.close(); }
});

test("claude: a new model and a Stop keep the warm process; background work or a refused model does not pass silently", async () => {
  const p = pool();
  try {
    const r = p.get(request("claude"));
    assert.equal((await r.run("one", () => {})).reply, "one:1");
    assert.equal(p.get({ ...request("claude"), model: "haiku" }), r);
    assert.equal((await r.run("settings", () => {})).reply, "model haiku:2");
    const stopped = r.run("hang", () => {});
    await new Promise(resolve => setTimeout(resolve, 100)); r.stop();
    assert.equal((await stopped).code, 130);
    assert.equal(r.alive, true);
    assert.equal((await r.run("after", () => {})).reply, "after:4", "the conversation goes on in the same process");
    assert.equal(p.get({ ...request("claude"), model: "refused-model" }), r);
    const events: RuntimeEvent[] = [];
    const refused = await r.run("never sent", e => events.push(e));
    assert.equal(refused.code, 1); assert.equal(refused.reply, ""); assert.match(events.map(e => e.stderr ?? "").join(""), /No such model/);
    assert.notEqual(p.get(request("claude")), r, "back to the default model needs a new process");
  } finally { await p.close(); }
});

test("a delayed interrupt failure cannot close a later Codex turn", async () => {
  const p = pool();
  try {
    const r = p.get(request("codex"));
    const hang = () => {
      let ready!: () => void; const started = new Promise<void>(resolve => ready = resolve);
      const result = r.run("hang", e => { if (e.activity) ready(); });
      return { started, result };
    };
    const first = hang(); await first.started; r.stop(); await first.result;
    const second = hang(); await second.started;
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(r.alive, true);
    r.stop(); assert.equal((await second.result).code, 130);
  } finally { await p.close(); }
});
