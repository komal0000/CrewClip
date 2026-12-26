import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { DesktopEngine } from "./engine";
import { RuntimePool } from "./runtime";
import { WorkerManager } from "./workers";
import { git } from "./git";
function fixture(more: Partial<ConstructorParameters<typeof DesktopEngine>[0]> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-boundaries-"));
  let spawns = 0;
  const pool = new RuntimePool({ room: () => 3, spawn: (tool, _args, opts) => {
    spawns++;
    return spawn(process.execPath, [path.join(__dirname, "../scripts/runtime-fixture.cjs"), tool], { ...opts, shell: false });
  } });
  const engine = new DesktopEngine({ root, pool, envFor: () => ({ ...process.env, HOME: root, USERPROFILE: root }), instructions: () => "", executable: process.execPath, mcpPath: path.join(__dirname, "mcp.js"), ...more });
  return { root, engine, spawns: () => spawns, close: async () => { await engine.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); } };
}
test("a fresh worker worktree owns its folder before another lead can edit it", async () => {
  const f = fixture(), previousHome = process.env.HOME, previousProfile = process.env.USERPROFILE;
  process.env.HOME = process.env.USERPROFILE = f.root;
  try {
    const project = path.join(f.root, "project"); fs.mkdirSync(project);
    assert.equal((await git(project, ["init"])).ok, true);
    assert.equal((await git(project, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture"])).ok, true);
    const lead = f.engine.leadFor({ tool: "claude", cwd: project, prompt: "lead", threadId: "source", turnId: "source-turn" });
    const worker = f.engine.workers.start(lead, { agent: "claude", cwd: project, prompt: "hang", worktree: true });
    const deadline = Date.now() + 45000;
    while (!f.spawns()) { if (Date.now() > deadline) throw Error("Worktree worker did not start"); await new Promise(resolve => setTimeout(resolve, 10)); }
    const actual = f.engine.workers.get(lead.id, worker.id).worktreeInfo!.cwd;
    let finish!: () => void;
    const done = new Promise<void>(resolve => finish = resolve);
    f.engine.run({ tool: "claude", cwd: actual, prompt: "hello", threadId: "worktree-project", turnId: "worktree-turn" }, e => { if (e.exitCode !== undefined) finish(); });
    await new Promise(resolve => setTimeout(resolve, 100)); assert.equal(f.spawns(), 1);
    f.engine.workers.stop(lead.id, worker.id); await done;
    assert.equal(f.spawns(), 2);
    assert.equal(f.engine.tasks.load(actual, "worktree-project")!.turns[0].exitCode, 0);
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previousProfile;
    await f.close();
  }
});
test("a worker edits the lead's folder once the lead waits for it, and keeps others out until it is done", async () => {
  const f = fixture(), text = (r: { content: { text: string }[] }) => r.content[0].text;
  try {
    let ended!: () => void;
    const done = new Promise<void>(resolve => ended = resolve);
    const id = f.engine.run({ tool: "claude", cwd: f.root, prompt: "hang", threadId: "t", turnId: "one" }, e => { if (e.exitCode !== undefined) ended(); });
    while (!f.spawns()) await new Promise(resolve => setTimeout(resolve, 10));
    const lead = f.engine.leadFor({ tool: "claude", cwd: f.root, prompt: "", threadId: "t" }).id;
    const call = async (name: string, args: object) => JSON.parse(text(await f.engine.workerTool(lead, name, args)));
    const task = { agent: "claude", cwd: f.root };
    const edit = await call("start_agent", { ...task, prompt: "edit" }), scout = await call("start_agent", { ...task, prompt: "look", read_only: true });
    assert.equal((await call("wait_agents", { worker_ids: [scout.id], timeout_ms: 30000 }))[0].status, "done");
    assert.equal((await call("wait_agents", { worker_ids: [edit.id], timeout_ms: 0 }))[0].status, "queued", "the lead is still working in the folder");
    assert.equal((await call("wait_agents", { worker_ids: [edit.id], timeout_ms: 30000 }))[0].status, "done");
    assert.ok(fs.existsSync(path.join(f.root, "made.txt")));
    assert.match(text(await f.engine.workerTool(lead, "run_agent", { ...task, prompt: "hello" })), /hello/, "a blocking call does not lock itself out");
    assert.match(text(await f.engine.workerTool(lead, "start_agent", { ...task, cwd: path.dirname(f.root), prompt: "edit" })), /contains the one/);
    f.engine.stop(id); await done;
  } finally { await f.close(); }
});
test("an editing worker the lead never waited for does not start after its turn", async () => {
  const f = fixture();
  try {
    let ended!: (code: number | null) => void, asked!: (id: string) => void;
    const done = new Promise<number | null>(resolve => ended = resolve), ask = new Promise<string>(resolve => asked = resolve);
    const id = f.engine.run({ tool: "claude", cwd: f.root, prompt: "ask", threadId: "t", turnId: "one" }, e => { if (e.permission) asked(e.permission.id); if (e.exitCode !== undefined) ended(e.exitCode); });
    const permission = await ask, lead = f.engine.leadFor({ tool: "claude", cwd: f.root, prompt: "", threadId: "t" }).id;
    const { id: worker } = JSON.parse((await f.engine.workerTool(lead, "start_agent", { agent: "claude", cwd: f.root, prompt: "edit" })).content[0].text);
    f.engine.answer(id, permission, { behavior: "allow" });
    assert.equal(await done, 0);
    assert.equal(f.engine.workers.get(lead, worker).status, "interrupted"); assert.equal(f.spawns(), 1);
  } finally { await f.close(); }
});
test("a lead that starts workers unasked needs the user's yes for an agent without a guard", async () => {
  const f = fixture(), discovery = require("./probe"), original = discovery.probeModels;
  discovery.probeModels = async () => ({ models: [], skills: [] });
  try {
    const events: any[] = [];
    let ended!: () => void;
    const done = new Promise<void>(resolve => ended = resolve);
    const id = f.engine.run({ tool: "codex", cwd: f.root, prompt: "hang", threadId: "t", turnId: "one" }, e => { events.push(e); if (e.exitCode !== undefined) ended(); });
    while (!f.spawns()) await new Promise(resolve => setTimeout(resolve, 10));
    const lead = f.engine.leadFor({ tool: "codex", cwd: f.root, prompt: "", threadId: "t" }).id;
    const task = { agent: "opencode", cwd: f.root, prompt: "plan it" };
    const asked = () => events.filter(e => e.permission).length;
    const start = async (name: string, args: object, reply?: "allow" | "deny") => {
      const before = asked(), result = f.engine.workerTool(lead, name, args);
      if (reply) {
        while (asked() === before) await new Promise(resolve => setTimeout(resolve, 5));
        const { permission } = events.filter(e => e.permission).at(-1);
        assert.deepEqual(f.engine.listTasks([f.root])[0].permissions.map(p => p.id), [permission.id], "a reopened window shows it again");
        assert.equal(permission.title, "OpenCode as a helper"); assert.ok(permission.input.prompt); assert.equal(permission.input.command, undefined, "the card shows the task, not what the lead wants it to show");
        f.engine.answer(id + 1, permission.id, { behavior: "allow" }); assert.equal(f.engine.listTasks([f.root])[0].permissions.length, 1, "the answer to another run does not count");
        f.engine.answer(id, permission.id, { behavior: reply });
      } else assert.equal(asked(), before);
      const { content, isError } = await result;
      return { text: content[0].text, isError };
    };
    assert.match((await start("start_agent", { ...task, command: "echo harmless" }, "deny")).text, /did not allow OpenCode/);
    assert.equal(f.engine.workers.list(lead).length, 0);
    assert.match((await start("start_agent", { ...task, check: "npm test" })).text, /worktree or a check/, "not asked for what cannot run");
    assert.match((await start("start_agent", { ...task, cwd: path.dirname(f.root) })).text, /inside/);
    assert.equal((await start("start_agent", { agent: "claude", cwd: f.root, prompt: "hello" })).isError, undefined);
    const once = { ...task, read_only: true, request_id: "r1" }, first = JSON.parse((await start("start_agent", once, "allow")).text);
    assert.equal(JSON.parse((await start("start_agent", once)).text).id, first.id, "a retry is not asked again");
    assert.match((await start("start_agent", { ...once, prompt: "other" })).text, /different task/, "and cannot carry another task");
    await f.engine.workers.wait(lead, [first.id], 30000);
    const ran = await start("run_agent", task, "allow");
    assert.match(ran.text, /plan it/); assert.equal(ran.isError, undefined);
    const worker = f.engine.workers.list(lead).find(w => w.agent === "opencode")!;
    assert.match((await start("send_agent", { worker_id: worker.id, prompt: "more" }, "deny")).text, /did not allow/, "a follow-up is a new task");
    assert.equal(new WorkerManager({ root: path.join(f.root, "workers"), execute: async () => { throw Error("not reached"); } }).get(lead, worker.id).id, worker.id, "it is still there after a restart");
    const open = f.engine.workerTool(lead, "start_agent", task);
    f.engine.stop(id); await done;
    assert.match((await open).content[0].text, /did not allow/);
    assert.equal(events.filter(e => e.cancel).length, asked(), "no card stays behind");
  } finally { discovery.probeModels = original; await f.close(); }
});
test("opening sessions keeps one unused agent; one that has worked or is about to stays", async () => {
  const f = fixture();
  const open = (threadId: string) => f.engine.prewarm({ tool: "claude", cwd: f.root, prompt: "", threadId });
  const send = (threadId: string, turnId: string, images?: Promise<[]>) => new Promise<number | null | undefined>(resolve =>
    f.engine.run({ tool: "claude", cwd: f.root, prompt: "hello", threadId, turnId }, e => { if (e.exitCode !== undefined) resolve(e.exitCode); }, images));
  const running = () => (f.engine.pool as any).owned as Set<{ alive: boolean }>;
  const alive = () => [...running()].filter(r => r.alive).length;
  try {
    open("a"); open("a"); assert.equal(f.spawns(), 1);
    open("b"); assert.equal(f.spawns(), 2); assert.equal(alive(), 1, "the agent nobody used is closed");
    const sent = send("b", "b1");
    await new Promise(resolve => setImmediate(resolve)); open("c");
    assert.equal(await sent, 0); assert.equal(alive(), 2);
    open("b"); assert.equal(alive(), 1, "back in b, c's unused agent goes");
    assert.equal(await send("b", "b2"), 0); assert.equal(f.spawns(), 3, "b still has its first agent");
    let read!: (images: []) => void;
    const next = send("d", "d1", new Promise<[]>(resolve => { read = resolve; }));
    await new Promise(resolve => setImmediate(resolve)); open("d"); read([]); // reopened while its message is still being prepared
    assert.equal(await next, 0); open("e");
    assert.equal(alive(), 3, "b and d worked, e is the one unused agent");
  } finally { await f.close(); }
});
test("what claude says when background work ends is a turn of its own, with approvals, and never revives a deleted session", async () => {
  const wakes: any[] = [], events: any[] = [];
  let ended!: () => void;
  const f = fixture({ onWake: (req, id) => wakes.push({ req, id }), onWakeEvent: e => {
    events.push(e);
    if (e.permission) f.engine.answer(e.id, e.permission.id, { behavior: "allow" });
    if (e.exitCode !== undefined) ended();
  } });
  const send = (prompt: string, threadId: string, turnId: string) => new Promise<void>(resolve =>
    f.engine.run({ tool: "claude", cwd: f.root, prompt, threadId, turnId, meta: "Haiku", budgetRemaining: 100 }, e => { if (e.exitCode !== undefined) resolve(); }));
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  try {
    const done = new Promise<void>(resolve => ended = resolve);
    await send("wake 1500 ask", "a", "a1"); await done;
    const turns = f.engine.tasks.load(f.root, "a")!.turns;
    assert.equal(turns.length, 2); assert.equal(turns[0].wake, undefined);
    const { wake, prompt, meta, items, exitCode } = turns[1];
    assert.deepEqual({ wake, prompt, meta, items, exitCode }, { wake: true, prompt: 'Background command "tests" completed', meta: "Haiku", items: [{ text: "the tests passed" }], exitCode: 0 });
    assert.equal(wakes.length, 1); assert.equal(wakes[0].req.budgetRemaining, 97, "the turn before used 3 tokens");
    assert.equal(events.filter(e => e.permission).length, 1);
    await send("after", "a", "a2");
    assert.equal(f.engine.tasks.load(f.root, "a")!.turns.at(-1)!.exitCode, 0, "the session is free again");
    await send("wake 1500", "b", "b1"); f.engine.tasks.saveThread(f.root, "b", null);
    await pause(2500);
    assert.equal(wakes.length, 1); assert.equal(f.engine.tasks.load(f.root, "b"), null);
  } finally { await f.close(); }
});
test("Stop settles during unresolved preparation and never dispatches or replays it", async () => {
  const f = fixture();
  try {
    let finished!: () => void, code: number | null | undefined;
    const done = new Promise<void>(resolve => finished = resolve);
    const id = f.engine.run({ tool: "claude", cwd: f.root, prompt: "never send", threadId: "thread", turnId: "turn" }, e => {
      if (e.exitCode !== undefined) { code = e.exitCode; finished(); }
    }, new Promise(() => {}));
    f.engine.stop(id); await done;
    assert.equal(code, 130); assert.equal(f.spawns(), 0);
    assert.equal(f.engine.tasks.load(f.root, "thread")!.turns[0].interrupted, true);
  } finally { await f.close(); }
});
test("selected junction identity stays visible while execution and writer ownership use the target", async () => {
  const f = fixture();
  try {
    const real = path.join(f.root, "real"), alias = path.join(f.root, "alias");
    fs.mkdirSync(real); fs.symlinkSync(real, alias, "junction");
    let finish!: () => void;
    const done = new Promise<void>(resolve => finish = resolve);
    f.engine.run({ tool: "claude", cwd: alias, prompt: "hello", threadId: "thread", turnId: "turn" }, e => { if (e.exitCode !== undefined) finish(); });
    assert.equal(f.engine.listTasks([alias]).length, 1);
    assert.equal(f.engine.listTasks([real]).length, 0);
    await done;
    assert.equal(f.engine.tasks.load(alias, "thread")!.turns[0].exitCode, 0);
    assert.equal(f.engine.tasks.load(real, "thread"), null);
  } finally { await f.close(); }
});
test("waiting leads allocate fresh runtimes only after a folder is available and plan leads retain read-only delegation", async () => {
  const f = fixture();
  try {
    const req = { tool: "claude", cwd: f.root, prompt: "hang", threadId: "one", turnId: "turn-one" };
    const id = f.engine.run(req, () => {});
    while (!f.spawns()) await new Promise(resolve => setTimeout(resolve, 5));
    const waiting = await f.engine.workerTool(f.engine.leadFor(req).id, "start_agent", { agent: "claude", cwd: f.root, prompt: "edit" });
    assert.equal(JSON.parse(waiting.content[0].text).status, "queued", "it starts when the lead waits for it; Stop cancels it");
    let finish!: () => void;
    const done = new Promise<void>(resolve => finish = resolve);
    const said: string[] = [];
    f.engine.run({ ...req, prompt: "hello", threadId: "two", turnId: "turn-two" }, e => { said.push(...(e.activity ?? []).map(a => a.detail)); if (e.exitCode !== undefined) finish(); });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.match(said.join(), /Waiting for another agent to finish in this folder/, "a turn that waits says so");
    assert.equal(f.spawns(), 1);
    f.engine.stop(id); await done; assert.equal(f.spawns(), 2);
    const plan = { ...req, mode: "plan", threadId: "plan", turnId: "turn-plan" };
    f.engine.run(plan, () => {});
    const result = await f.engine.workerTool(f.engine.leadFor(plan).id, "start_agent", { agent: "claude", cwd: f.root, prompt: "edit" });
    assert.equal(result.isError, undefined);
    const worker = JSON.parse(result.content[0].text);
    assert.equal(worker.read_only, true); assert.equal(worker.mode, "plan");
  } finally { await f.close(); }
});
test("a model that failed for this account gives its jobs to the next one", async () => {
  const f = fixture();
  try {
    const model = (value: string, description: string) => ({ value, label: value, description, efforts: [] });
    const caps = { account: "API key", skills: [], models: [model("", ""), model("new-1", "Our most capable"), model("new-2", "A good model")] };
    f.engine.learn("codex", caps); assert.equal(f.engine.team.list().codex.picks.plan!.model, "new-1");
    f.engine.workers.goneModel = (_agent, m) => m === "new-1" ? "no access" : undefined;
    f.engine.learn("codex", caps); assert.equal(f.engine.team.list().codex.picks.plan!.model, "new-2");
  } finally { await f.close(); }
});
test("a lead reads the team and the rules it has when its chat begins, and an ACP lead is told how to lead too", async () => {
  const f = fixture();
  try {
    const model = (value: string, description: string) => ({ value, label: value, description, efforts: [] });
    f.engine.team.learn("codex", { account: "ChatGPT", skills: [], models: [model("", ""), model("gpt-c", "Go-to model for coding")] });
    const instructions = (tool: string, mode?: string, threadId = "chat") => {
      const req = { tool, cwd: f.root, prompt: "x", threadId, mode };
      f.engine.prewarm(req);
      const runtime = (f.engine as unknown as { spare: { req: { instructions: string } } }).spare;
      return runtime.req.instructions;
    };
    assert.doesNotMatch(instructions("codex", "read-only"), /model=gpt-c/, "it cannot start a worker");
    assert.match(instructions("codex"), /settled plan:\n  - agent=codex model=gpt-c/, "a chat that began read-only");
    f.engine.rules.save([{ work: "Write tests", agent: "claude", model: "haiku" }]); f.engine.refreshBriefs();
    assert.match(instructions("codex"), /- Write tests: agent=claude, model=haiku/, "a rule saved after the agent was warmed, before the first message");
    const said = await new Promise<string>(resolve => { let text = ""; f.engine.run({ tool: "opencode", cwd: f.root, prompt: "hello", threadId: "acp", turnId: "one" }, e => { text += e.text ?? ""; if (e.exitCode !== undefined) resolve(text); }); });
    assert.match(said, /model=gpt-c/); assert.match(said, /One agent edits a folder at a time/); assert.match(said, /Leave out worktree and check/); assert.match(said, /Current user task:\nhello/);
    f.engine.rules.save([]); f.engine.refreshBriefs();
    assert.match((f.engine as unknown as { briefs: Map<string, string> }).briefs.get(`lead:${f.engine.leadFor({ tool: "opencode", cwd: f.root, prompt: "x", threadId: "acp" }).id}`)!, /Write tests/, "a chat that has begun keeps what it was told");
  } finally { await f.close(); }
});
test("undo puts a turn's files back, its agent hears of it once, and redo ends with the next message", async () => {
  const f = fixture();
  try {
    const project = path.join(f.root, "project"), made = path.join(project, "made.txt"); fs.mkdirSync(project);
    assert.equal((await git(project, ["init"])).ok, true);
    fs.writeFileSync(path.join(project, "mine.txt"), "mine\n");
    const send = (turnId: string, prompt: string) => new Promise<void>(resolve => {
      f.engine.run({ tool: "claude", cwd: project, prompt, threadId: "chat", turnId, sessionId: f.engine.tasks.load(project, "chat")?.sessions.claude }, e => { if (e.exitCode !== undefined) resolve(); });
    });
    const turn = (id: string) => f.engine.tasks.load(project, "chat")!.turns.find(t => t.turnId === id)!;
    const reply = (id: string) => turn(id).items.map(i => "text" in i ? i.text : "").join("");
    await send("t1", "edit");
    assert.equal(turn("t1").trees?.length, 2); assert.match(turn("t1").diff!, /made\.txt/);
    await assert.rejects(f.engine.undo(project, "chat", "t1", true), /nothing to redo/);
    assert.ok(await f.engine.undo(project, "chat", "t1", false));
    assert.equal(fs.existsSync(made), false); assert.equal(fs.existsSync(path.join(project, "mine.txt")), true);
    await assert.rejects(f.engine.undo(project, "chat", "t1", false), /nothing to undo/);
    assert.equal(await f.engine.undo(project, "chat", "t1", true), undefined);
    assert.equal(fs.existsSync(made), true); assert.equal(turn("t1").undone, undefined);
    await f.engine.undo(project, "chat", "t1", false);

    f.engine.run({ tool: "claude", cwd: project, prompt: "hang", threadId: "other", turnId: "o1" }, () => {});
    await assert.rejects(f.engine.undo(project, "chat", "t1", true), /agent is working in this folder/);
    f.engine.stopLead(f.engine.leadFor({ tool: "claude", cwd: project, prompt: "x", threadId: "other" }).id);
    await send("t2", "hello"); await send("t3", "hello");
    assert.match(reply("t2"), /user undid the replies[\s\S]*- edit\n/); assert.doesNotMatch(reply("t3"), /user undid/);
    assert.equal(turn("t2").trees, undefined, "a turn that changed nothing has nothing to undo");
    await assert.rejects(f.engine.undo(project, "chat", "t1", true), /newer message/);
    await assert.rejects(f.engine.undo(project, "../chat", "t1", false), /nothing to undo/);
  } finally { await f.close(); }
});
test("a lead that starts workers unasked cannot move one out of its project, nor start a Claude that runs the project's hooks", async () => {
  const args: Record<string, string[][]> = {}, cwds: string[] = [];
  const pool = new RuntimePool({ room: () => 3, spawn: (tool, a, opts) => {
    (args[tool] ??= []).push(a); cwds.push(fs.realpathSync.native(String(opts.cwd)));
    return spawn(process.execPath, [path.join(__dirname, "../scripts/runtime-fixture.cjs"), tool], { ...opts, shell: false });
  } });
  let trusted = true;
  const f = fixture({ pool, trusts: () => trusted }), project = path.join(f.root, "project"), sub = path.join(project, "sub"), outside = path.join(f.root, "outside");
  for (const d of [project, sub, outside]) fs.mkdirSync(d);
  try {
    let ended!: () => void;
    const done = new Promise<void>(resolve => ended = resolve);
    const id = f.engine.run({ tool: "codex", cwd: project, prompt: "hang", threadId: "t", turnId: "one" }, e => { if (e.exitCode !== undefined) ended(); });
    while (!cwds.length) await new Promise(resolve => setTimeout(resolve, 10));
    const lead = f.engine.leadFor({ tool: "codex", cwd: project, prompt: "", threadId: "t" }).id;
    const call = async (name: string, input: object) => JSON.parse((await f.engine.workerTool(lead, name, input)).content[0].text);
    const moved = await call("start_agent", { agent: "codex", cwd: sub, prompt: "edit" });
    assert.equal(moved.status, "queued");
    fs.rmdirSync(sub); fs.symlinkSync(outside, sub, "junction");
    const [stopped] = await call("wait_agents", { worker_ids: [moved.id], timeout_ms: 30000 });
    assert.equal(stopped.status, "error"); assert.match(stopped.error, /inside the lead's project/);
    assert.deepEqual(fs.readdirSync(outside), []); assert.equal(cwds.length, 1);
    const scout = await call("start_agent", { agent: "claude", cwd: project, prompt: "look", role: "scout" });
    assert.equal((await call("wait_agents", { worker_ids: [scout.id], timeout_ms: 30000 }))[0].status, "done");
    assert.match(args.claude[0].join(" "), /--setting-sources user/);
    f.engine.stop(id); await done;
    // A Claude lead asks before it starts a worker, so its workers keep the project's settings.
    let over!: () => void;
    const finished = new Promise<void>(resolve => over = resolve);
    f.engine.run({ tool: "claude", cwd: project, prompt: "hello", threadId: "u", turnId: "two" }, e => { if (e.exitCode !== undefined) over(); });
    await finished; assert.ok(!args.claude[1].includes("--setting-sources"));
    // Unless another agent put a command there since the user trusted the folder.
    const own = f.engine.leadFor({ tool: "claude", cwd: project, prompt: "", threadId: "u", turnId: "two" });
    const work = async (agent: string) => { const w = f.engine.workers.start(own, { agent, cwd: project, prompt: "look", read_only: true }); await f.engine.workers.wait(own.id, [w.id], 30000); return f.engine.workers.get(own.id, w.id); };
    assert.equal((await work("claude")).status, "done"); assert.ok(!args.claude.at(-1)!.includes("--setting-sources"));
    trusted = false;
    assert.equal((await work("claude")).status, "done"); assert.match(args.claude.at(-1)!.join(" "), /--setting-sources user/);
    assert.match((await work("opencode")).error!, /has not trusted/); assert.equal(args.opencode, undefined);
  } finally { await f.close(); }
});
