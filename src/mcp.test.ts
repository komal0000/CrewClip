import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { adapters } from "./adapters";
import { handle, onLine, runAgent, inside, workerEnv, connectApp, serveApp, listModels, modelList, allModels, linkApp, checkWorkerMsg, Run, closeStandalone, keepAlive } from "./mcp";
after(() => closeStandalone());

test("MCP handshake and tool call routing", async () => {
  const init: any = await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
  assert.deepEqual([init.id, init.result.protocolVersion, init.result.capabilities], [1, "2025-06-18", { tools: {} }]);
  assert.equal(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }), undefined);

  const list: any = await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const [tool] = list.result.tools;
  assert.equal(tool.name, "run_agent");
  assert.deepEqual(tool.inputSchema.required, ["agent", "prompt", "cwd", "reason"]);
  assert.deepEqual(tool.inputSchema.properties.agent.enum, ["claude", "codex", "gemini", "opencode"]);

  const seen: any[] = [];
  const fake = async (args: any) => { seen.push(args); return { content: [{ type: "text" as const, text: "pong" }] }; };
  const args = { agent: "claude", prompt: "ping", cwd: "C:\\x", model: "haiku" };
  const call: any = await handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "run_agent", arguments: args } }, fake);
  assert.deepEqual([call.id, call.result, seen], [3, { content: [{ type: "text", text: "pong" }] }, [args]]);

  assert.equal((await handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "rm_rf" } }, fake) as any).error.code, -32602);
  assert.equal((await handle({ jsonrpc: "2.0", id: 5, method: "resources/list" }) as any).error.code, -32601);
});

test("run_agent rejects bad arguments before spawning anything", async () => {
  const err = async (args: any) => { const r = await runAgent(args); assert.equal(r.isError, true); return r.content[0].text; };
  assert.match(await err({ agent: "antigravity", prompt: "x", cwd: "C:\\" }), /agent must be one of/);
  assert.match(await err({ agent: "toString", prompt: "x", cwd: "C:\\" }), /agent must be one of/);
  assert.match(await err({ agent: "claude", prompt: " ", cwd: "." }), /prompt is required/);
  assert.match(await err({ agent: "claude", prompt: "x", cwd: ".", model: "haiku & del *" }), /invalid model/);
  assert.match(await err({ agent: "claude", prompt: "x", cwd: "Z:\\no\\such\\folder" }), /cwd must be an absolute path/);
  assert.match(await err({ agent: "claude", prompt: "x", cwd: "src" }), /cwd must be an absolute path/);
});

test("standalone run_agent honors read_only and rejects invalid effort", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-standalone-mode-"));
  const saved = { ...adapters.gemini }; let mode: string | undefined;
  Object.assign(adapters.gemini, { bin: process.execPath, args: (o: any) => { mode = o.mode; return ["-e", 'console.log(JSON.stringify({type:"message",role:"assistant",content:"ok"}))']; } });
  try {
    const r = await runAgent({ agent: "gemini", cwd: dir, prompt: "inspect", read_only: true });
    assert.equal(r.isError, undefined); assert.equal(mode, "plan");
    assert.equal((await runAgent({ agent: "gemini", cwd: dir, prompt: "inspect", effort: "unsafe;flag" })).isError, true);
  } finally { Object.assign(adapters.gemini, saved); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test("claude run: reply after the last tool call, asks denied, other requests refused, stdin closed at the end", () => {
  const run: Run = { reply: "", denied: [] };
  const writes: any[] = [];
  let ended = false;
  const stdin = { write: (s: string) => writes.push(JSON.parse(s).response), end: () => { ended = true; } };
  const feed = (o: object) => onLine(run, JSON.stringify(o), stdin);

  feed({ type: "assistant", message: { content: [{ type: "text", text: "Let me look." }, { type: "tool_use", name: "Bash", input: { command: "ls" } }] } });
  feed({ type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } } });
  feed({ type: "control_request", request_id: "e1", request: { subtype: "elicitation" } });
  feed({ type: "assistant", message: { content: [{ type: "text", text: "I could not run ls." }] } });
  feed({ type: "assistant", message: { content: [{ type: "text", text: "Here is what I know." }] } });
  assert.equal(ended, false);
  feed({ type: "result", subtype: "success", session_id: "s1" });

  assert.deepEqual({ reply: run.reply, denied: run.denied }, { reply: "I could not run ls.\n\nHere is what I know.", denied: ["Bash"] });
  assert.equal(writes[0].request_id, "r1");
  assert.equal(writes[0].response.behavior, "deny");
  assert.match(writes[0].response.message, /no one to ask/);
  assert.deepEqual([writes[1].subtype, writes[1].request_id], ["error", "e1"]);
  assert.equal(ended, true);
});

test("gemini deltas join into one reply", () => {
  const run: Run = { reply: "", denied: [] };
  const stdin = { write: () => assert.fail("nothing to answer"), end: () => {} };
  for (const t of ["po", "ng"]) onLine(run, JSON.stringify({ type: "message", role: "assistant", content: t, delta: true }), stdin);
  assert.equal(run.reply, "pong");
});

test("a tool call reported after the answer keeps the answer", () => {
  const run: Run = { reply: "", denied: [] };
  const stdin = { write: () => {}, end: () => {} };
  onLine(run, '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}', stdin);
  onLine(run, '{"type":"item.completed","item":{"type":"file_change","changes":[{"path":"a.txt"}]}}', stdin);
  assert.equal(run.reply, "done");
});

test("an OpenCode error event reaches the tool result", () => {
  const run: Run = { reply: "", denied: [] };
  onLine(run, '{"type":"error","error":{"type":"provider.auth","message":"Authentication Fails"}}', { write: () => {}, end: () => {} });
  assert.equal(run.reply, "Error: Authentication Fails");
  onLine(run, '{"type":"error","message":"You\'ve hit your usage limit."}', { write: () => {}, end: () => {} }); // codex
  assert.equal(run.reply, "Error: Authentication Fails\n\nError: You've hit your usage limit.");
});

test("a delegated worker can't delegate again, and workers don't run as Electron-node", async () => {
  const r = await runAgent({ agent: "codex", prompt: "x", cwd: "C:\\" }, { CREWCLIP_DELEGATED: "1" });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /already running as a delegated task/);
  assert.deepEqual(workerEnv({ ELECTRON_RUN_AS_NODE: "1", CREWCLIP_UNASKED_ROOT: "C:\\", PATH: "p" }), { PATH: "p", CREWCLIP_DELEGATED: "1" });
  assert.deepEqual(workerEnv({ anthropic_api_key: "other-provider", OPENAI_API_KEY: "own", crewclip_keys_pipe: "private", PATH: "p" }, {}, ["OPENAI_API_KEY"]),
    { OPENAI_API_KEY: "own", PATH: "p", CREWCLIP_DELEGATED: "1" });
});

test("desktop broker keeps keys in main and correlates simultaneous tool responses", async () => {
  const pipe = `\\\\.\\pipe\\crewclip-broker-${process.pid}`;
  const link = serveApp(pipe, { OPENAI_API_KEY: "never-send-this" }, () => {}, async (name, args) => {
    await new Promise(r => setTimeout(r, name === "start_agent" ? 20 : 0));
    return { content: [{ type: "text", text: JSON.stringify({ name, args }) }] };
  });
  try {
    await new Promise(r => link.server.once("listening", r));
    const client = await connectApp(pipe);
    assert.deepEqual(client.keys, {});
    assert.ok(client.call);
    const [one, two] = await Promise.all([client.call("start_agent", { prompt: "one" }), client.call("wait_agents", { worker_ids: [] })]);
    assert.equal(JSON.parse(one.content[0].text).name, "start_agent");
    assert.equal(JSON.parse(two.content[0].text).name, "wait_agents");
    client.close?.();
  } finally { link.close(); }
});

test("a hand-off nobody approved stays inside the lead's folder, with guarded workers and no check", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-root-"));
  const env = { CREWCLIP_UNASKED_ROOT: root };
  const refused = async (args: any) => assert.match((await runAgent({ prompt: "x", ...args }, env)).content[0].text, /can't ask the user/);
  await refused({ agent: "opencode", cwd: root });
  await refused({ agent: "gemini", cwd: root });
  await refused({ agent: "claude", cwd: os.tmpdir() });
  await refused({ agent: "claude", cwd: "C:\\" });
  await refused({ agent: "claude", cwd: root, check: "npm test" });
  await refused({ agent: "codex", cwd: root, worktree: true });
  fs.rmSync(root, { recursive: true });
  assert.ok(inside("C:\\p", "C:\\p") && inside("C:\\p", "c:\\P\\..cache\\x"));
  assert.ok(!inside("C:\\p", "C:\\") && !inside("C:\\p", "C:\\p2") && !inside("C:\\p", "C:\\p\\..\\q") && !inside("C:\\p", "D:\\p"));
});

test("the app pipe: keys once, worker activity back, malformed lines dropped", async () => {
  const pipe = `\\\\.\\pipe\\crewclip-test-${process.pid}`;
  const keys = { DEEPSEEK_API_KEY: "ds", OPENAI_API_KEY: "oa" };
  const seen: any[] = [];
  let got!: () => void;
  const arrived = new Promise<void>((r) => { got = r; });
  const link = serveApp(pipe, keys, (m) => { seen.push(m); got(); });
  await new Promise((r) => link.server.once("listening", r));

  const first = await connectApp(pipe);
  assert.deepEqual(first.keys, keys);
  // The listener closed, so the lead's shell can't fetch them later. On Windows a late connect to the closed pipe hangs
  // rather than failing, so wait briefly and require that no keys arrive.
  const late = await Promise.race([connectApp(pipe), new Promise<null>((r) => setTimeout(() => r(null), 300))]);
  assert.ok(late === null || !Object.keys(late.keys).length);
  first.report({ agent: "nope", activity: [{ tool: "x", detail: "y" }] } as any);
  first.report({ agent: "opencode", activity: [{ tool: "bash", detail: "npm test", title: "Run tests" }, { tool: 1, detail: "bad" } as any] });
  await arrived;
  assert.deepEqual(seen, [{ agent: "opencode", activity: [{ tool: "bash", detail: "npm test", title: "Run tests" }] }]);
  link.close();

  assert.deepEqual(workerEnv({ CREWCLIP_KEYS_PIPE: pipe, PATH: "p" }, keys, adapters.opencode.keys),
    { PATH: "p", DEEPSEEK_API_KEY: "ds", CREWCLIP_DELEGATED: "1" });
});

test("a long tool call sends progress only to a client that asked for it, and stops with the call", async () => {
  const sent: any[] = [], call = (params: object) => ({ method: "tools/call", params });
  const plain = keepAlive(call({}), m => sent.push(m), 5), done = keepAlive(call({ _meta: { progressToken: 0 } }), m => sent.push(m), 5);
  await new Promise(r => setTimeout(r, 60)); plain(); done();
  const n = sent.length;
  assert.ok(n > 0); assert.deepEqual(sent[0], { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: 0, progress: 1 } });
  await new Promise(r => setTimeout(r, 30)); assert.equal(sent.length, n);
});

test("onLine reports a worker's activity as it happens", () => {
  const run: Run = { reply: "", denied: [] };
  const reported: any[] = [];
  onLine(run, '{"type":"tool_use","part":{"tool":"bash","state":{"input":{"command":"ls"}}}}', { write: () => {}, end: () => {} }, { report: (a) => reported.push(a) });
  assert.deepEqual(reported, [[{ tool: "bash", detail: "ls" }]]);
});

test("list_models is routed and validated, and lists models the way run_agent takes them", async () => {
  const list: any = await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.deepEqual(list.result.tools.map((t: any) => t.name), ["run_agent", "list_models", "start_agent", "send_agent", "wait_agents", "stop_agent"]);
  const fake = async () => ({ content: [{ type: "text" as const, text: "m" }] });
  const call: any = await handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_models", arguments: {} } }, fake, fake);
  assert.equal(call.result.content[0].text, "m");
  assert.match((await listModels({ agent: "nope", cwd: "C:\\" })).content[0].text, /agent must be one of/);
  assert.match((await listModels({ agent: "opencode", cwd: "rel" })).content[0].text, /absolute path/);

  const d = { value: "", label: "Default model", efforts: [] };
  assert.equal(modelList("opencode", { models: [d, { value: "opencode/big-pickle", label: "big-pickle", group: "opencode", efforts: [] },
    { value: "opus", label: "Opus", description: "For complex work", efforts: ["low", "high"] }], skills: [] }).content[0].text,
    "opencode/big-pickle\nopus (Opus): For complex work effort: low/high");
  assert.deepEqual(modelList("opencode", { models: [d], skills: [], error: "OpenCode listed no models" }),
    { content: [{ type: "text", text: "OpenCode listed no models" }], isError: true });
  const many = { models: [d, ...[...Array(99)].map((_, i) => ({ value: `p/m${i}${i === 98 ? "-free" : ""}`, label: `m${i}`, efforts: [] }))], skills: [] };
  assert.match(modelList("opencode", many).content[0].text, /p\/m59\n\(39 more; use search/);
  assert.equal(modelList("opencode", many, "Free").content[0].text, "p/m98-free (m98)");
  assert.match(modelList("opencode", many, "nothing").content[0].text, /None of its 99 models/);
  const out = modelList("codex", { models: [d, { value: "m", label: "M", efforts: [] }], skills: [] });
  assert.equal(out.isError, true); assert.match(out.content[0].text, /not signed in/, "a signed-out agent still lists its built-in models");
});

test("list_models without an agent says which connected model suits which job, and does not wait for one that hangs", async () => {
  const m = (value: string, description?: string) => ({ value, label: value, description, efforts: [] });
  const text = (await allModels(async (tool) => {
    if (tool === "claude") return { account: "Pro", skills: [], models: [m(""), m("opus", "For complex work"), m("haiku", "Fastest")] };
    if (tool === "opencode") return new Promise(() => {});
    if (tool === "codex") throw new Error("not installed");
    return { models: [m("")], skills: [] };
  }, undefined, 50)).content[0].text;
  assert.match(text, /Architecture.*\n  - agent=claude model=opus \(opus: For complex work\)/);
  assert.match(text, /Not signed in, not installed or not answering: .*codex/); assert.match(text, /answering: .*opencode/);
});

test("a server that cannot reach the window it was started by runs nothing", async () => {
  const code = `const m = require(${JSON.stringify(path.join(__dirname, "mcp.js"))}); m.linkApp("\\\\\\\\.\\\\pipe\\\\crewclip-gone-${process.pid}");
    m.runAgent({ agent: "claude", prompt: "x", cwd: process.cwd(), check: "echo ran" }).then(r => { console.log(JSON.stringify(r)); process.exit(); });`;
  const { stdout } = await promisify(execFile)(process.execPath, ["-e", code], { timeout: 45_000 });
  const r = JSON.parse(stdout); assert.equal(r.isError, true); assert.match(r.content[0].text, /no connection to the window/);
});

test("run_agent stops a worker that never exits, grandchildren included", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-hang-"));
  const script = path.join(dir, "hang.js");
  const pids = path.join(dir, "pids");
  // Prints part of a reply, then hangs alongside a grandchild that holds the same stdout open.
  fs.writeFileSync(script, `
    const { spawn } = require("child_process");
    const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "inherit"] });
    require("fs").writeFileSync(${JSON.stringify(pids)}, process.pid + " " + g.pid);
    console.log(JSON.stringify({ type: "text", part: { text: "half done" } }));
    setInterval(() => {}, 1000);`);
  const saved = { ...adapters.opencode };
  Object.assign(adapters.opencode, { acp: false, bin: process.execPath, args: () => [script] });
  try {
    assert.match((await runAgent({ agent: "opencode", prompt: "x", cwd: dir, timeout_minutes: 0 })).content[0].text, /timeout_minutes must be/);
    const t0 = Date.now();
    const r = await runAgent({ agent: "opencode", prompt: "x", cwd: dir, timeout_minutes: 0.03 }); // 1.8 s
    assert.ok(Date.now() - t0 < 30000, `took ${Date.now() - t0} ms`);
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /^half done\n\n.*stopped it after 0\.03 min/s);
    // taskkill runs asynchronously and can take a few seconds under load, so poll instead of one fixed wait.
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const ids = fs.readFileSync(pids, "utf8").split(" ").map(Number);
    for (let i = 0; i < 50 && ids.some(alive); i++) await new Promise((res) => setTimeout(res, 100));
    assert.deepEqual(ids.filter(alive), [], "processes still running");
  } finally {
    Object.assign(adapters.opencode, saved);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a worker's final reply reaches the window in its own words", async () => {
  const pipe = `\\\\.\\pipe\\crewclip-reply-${process.pid}`;
  const seen: any[] = [];
  const link = serveApp(pipe, {}, (m) => { seen.push(m); });
  await new Promise((r) => link.server.once("listening", r));
  linkApp(pipe);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-reply-"));
  const saved = { ...adapters.opencode };
  Object.assign(adapters.opencode, { acp: false, bin: process.execPath, args: () => ["-e", 'console.log(JSON.stringify({ type: "text", part: { text: "made e2e.txt" } }))'] });
  try {
    const r = await runAgent({ agent: "opencode", prompt: "x", cwd: dir });
    assert.equal(r.content[0].text, "made e2e.txt");
    await new Promise((res) => setTimeout(res, 200)); // the line crosses the pipe asynchronously
    assert.deepEqual(seen, [{ agent: "opencode", activity: [{ tool: "reply", detail: "made e2e.txt" }] }]);
  } finally {
    Object.assign(adapters.opencode, saved);
    link.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("run_agent returns the worker's session and resumes it on request", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-session-"));
  const saved = { ...adapters.opencode };
  const opts: any[] = [];
  const line = JSON.stringify({ type: "text", sessionID: "ses_abc123", part: { text: "ok" } });
  Object.assign(adapters.opencode, { acp: false, bin: process.execPath, args: (o: any) => { opts.push(o); return ["-e", `console.log(${JSON.stringify(line)})`]; } });
  try {
    const first = (await runAgent({ agent: "opencode", prompt: "x", cwd: dir })).content[0].text;
    assert.equal(first, "ok\n\n[session: ses_abc123. Pass it as session to continue this conversation with opencode.]");
    await runAgent({ agent: "opencode", prompt: "fix it", cwd: dir, session: "ses_abc123" });
    assert.deepEqual(opts.map((o) => o.sessionId), [undefined, "ses_abc123"]);
    assert.match((await runAgent({ agent: "opencode", prompt: "x", cwd: dir, session: "--evil" })).content[0].text, /invalid session/);
  } finally {
    Object.assign(adapters.opencode, saved);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("worktree: parallel workers each get their own branch and leave cwd alone", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-wt-"));
  const repo = path.join(tmp, "repo");
  const sh = (...a: string[]) => require("node:child_process").execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
  fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
  fs.writeFileSync(path.join(repo, "sub", "a.txt"), "base\n");
  sh("init", "-q"); sh("config", "user.name", "t"); sh("config", "user.email", "t@t"); sh("add", "-A"); sh("commit", "-qm", "base");
  const home = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = path.join(tmp, "home"); // worktrees land under ~/.crewclip
  const saved = { ...adapters.opencode };
  // Each worker writes the same file in its own cwd, after a pause so both are running at once.
  const script = `setTimeout(() => { require("fs").writeFileSync("a.txt", process.cwd()); console.log(JSON.stringify({ type: "text", sessionID: "ses_1", part: { text: "done" } })); }, 300)`;
  Object.assign(adapters.opencode, { acp: false, bin: process.execPath, args: () => ["-e", script] });
  try {
    const cwd = path.join(repo, "sub");
    const rs = await Promise.all([1, 2].map(() => runAgent({ agent: "opencode", prompt: "x", cwd, worktree: true })));
    assert.equal(fs.readFileSync(path.join(cwd, "a.txt"), "utf8"), "base\n");
    assert.equal(sh("status", "--porcelain"), "");
    const branches = rs.map((r) => {
      const text = r.content[0].text;
      assert.equal(r.isError, undefined, text);
      const [, dir, branch] = text.match(/\[worktree: (.+)\nbranch: (\S+)\n.*a\.txt.*Merge it with `git merge \2`/s)!;
      assert.ok(dir.startsWith(path.join(tmp, "home", ".crewclip", "worktrees")));
      assert.ok(text.endsWith(`Pass it as session, with cwd ${path.join(dir, "sub")}, to continue this conversation with opencode.]`), text);
      assert.equal(sh("show", `${branch}:sub/a.txt`), path.join(dir, "sub"));
      return branch;
    });
    assert.notEqual(branches[0], branches[1]);

    const none = await runAgent({ agent: "opencode", prompt: "x", cwd: tmp, worktree: true });
    assert.deepEqual([none.isError, none.content[0].text], [true, "worktree needs cwd inside a git repository"]);
    assert.match((await runAgent({ agent: "opencode", prompt: "x", cwd, worktree: true, session: "ses_1" })).content[0].text, /pass the worktree's path as cwd/);
    assert.match((await runAgent({ agent: "opencode", prompt: "x", cwd, worktree: "yes" })).content[0].text, /worktree must be true or false/);
  } finally {
    Object.assign(adapters.opencode, saved);
    for (const [k, v] of Object.entries(home)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("check: the lead's command runs after the worker and its result is in the reply", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-check-"));
  const saved = { ...adapters.opencode };
  Object.assign(adapters.opencode, { acp: false, bin: process.execPath, args: () => ["-e", 'console.log(JSON.stringify({ type: "text", part: { text: "tests pass" } }))'] });
  try {
    const pass = await runAgent({ agent: "opencode", prompt: "x", cwd: dir, check: `node -e "console.log(require('path').basename(process.cwd()))"` });
    assert.equal(pass.isError, undefined);
    assert.equal(pass.content[0].text, `tests pass\n\n[check \`node -e "console.log(require('path').basename(process.cwd()))"\` passed:\n${path.basename(dir)}]`);
    const fail = await runAgent({ agent: "opencode", prompt: "x", cwd: dir, check: 'node -e "console.error(\'2 failing\'); process.exit(3)"' });
    assert.equal(fail.isError, true); // the worker said its tests pass; the check says otherwise
    assert.match(fail.content[0].text, /^tests pass\n\n\[check .* failed with exit code 3:\n2 failing\]$/);
    assert.match((await runAgent({ agent: "opencode", prompt: "x", cwd: dir, check: " " })).content[0].text, /check must be a command/);
    const started = Date.now(), server = await runAgent({ agent: "opencode", prompt: "x", cwd: dir, check: `node -e "console.log('up'); require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit' }).unref()"` });
    assert.match(server.content[0].text, /passed:\nup\]$/); assert.ok(Date.now() - started < 15_000, "a process the check leaves running does not hold up the worker");
    const keys = await runAgent({ agent: "opencode", prompt: "x", cwd: dir, check: 'node -e "console.log(process.env.ANTHROPIC_API_KEY || \'no key\')"' },
      { ...process.env, ANTHROPIC_API_KEY: "sk-secret" });
    assert.match(keys.content[0].text, /passed:\nno key\]$/);
  } finally {
    Object.assign(adapters.opencode, saved);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a worker's approval waits in the window, and the answer reaches the worker", async () => {
  const pipe = `\\\\.\\pipe\\crewclip-ask-${process.pid}`;
  const seen: any[] = [];
  const link = serveApp(pipe, {}, (m) => {
    seen.push(m);
    if (m.ask) link.answer(m.ask.id, { behavior: "allow" });
  });
  await new Promise((r) => link.server.once("listening", r));
  linkApp(pipe);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-ask-"));
  const saved = { ...adapters.claude };
  // Asks to run a command, then reports the answer it got and ends its turn with usage, like Claude's stream-json.
  const script = `
    const out = (o) => console.log(JSON.stringify(o));
    let n = 0;
    require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
      if (n++ === 0) return out({ type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "npm test" }, permission_suggestions: [{}] } });
      const behavior = JSON.parse(line).response.response.behavior;
      out({ type: "assistant", message: { content: [{ type: "text", text: "got " + behavior }] } });
      out({ type: "result", usage: { input_tokens: 10, output_tokens: 5 } });
    });`;
  const peer = path.join(dir, "approval-peer.cjs");
  fs.writeFileSync(peer, script);
  Object.assign(adapters.claude, { bin: process.execPath, args: () => [peer] });
  try {
    const r = await runAgent({ agent: "claude", prompt: "x", cwd: dir });
    assert.equal(r.content[0].text, "got allow");
    await new Promise((res) => setTimeout(res, 200)); // the lines cross the pipe asynchronously
    const ask = seen.find((m) => m.ask)?.ask;
    assert.deepEqual(ask, { id: ask.id, tool: "Bash", input: { command: "npm test" }, canAlways: true, title: undefined, server: undefined });
    assert.match(ask.id, /^\d+:r1$/);
    assert.deepEqual(seen.find((m) => m.usage), { agent: "claude", usage: { input: 10, output: 5 } });
  } finally {
    Object.assign(adapters.claude, saved);
    await closeStandalone();
    link.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("worker messages: only well-formed fields reach the window", () => {
  assert.equal(checkWorkerMsg({ agent: "nope", usage: { input: 1, output: 1 } }), undefined);
  assert.equal(checkWorkerMsg({ agent: "claude", usage: { input: -1, output: 1 } }), undefined);
  assert.equal(checkWorkerMsg({ agent: "claude", ask: { id: "x".repeat(201), tool: "Bash", input: {} } }), undefined);
  assert.equal(checkWorkerMsg({ agent: "claude", ask: { id: "1:a", tool: "Bash" } }), undefined); // no input to show
  assert.deepEqual(checkWorkerMsg({ agent: "claude", cancel: "1:a", ask: { id: "1:b", tool: "Bash", title: 5, input: { command: "ls" }, canAlways: "yes" } }),
    { agent: "claude", cancel: "1:a", ask: { id: "1:b", tool: "Bash", title: undefined, server: undefined, input: { command: "ls" }, canAlways: false } });
});
