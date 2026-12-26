// Offline scorecard: runs the real compiled code against local fixtures. No accounts, no user data, no model calls.
//   npm run scorecard                               one tree, prints its numbers
//   node scripts/scorecard.js --compare <base> [--runs 5]   runs <base> and this tree in turn and prints base / new
// A tree is any folder with dist/, ui/ and node_modules/ (for a baseline: git archive <commit>, then tsc).
const { spawnSync, spawn, execFileSync } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TREE = path.resolve(process.env.CREWCLIP_TREE || path.join(__dirname, ".."));
const OUT = process.env.CREWCLIP_SC_OUT;
const peer = path.join(__dirname, "scorecard-peer.cjs");
const fixture = path.join(__dirname, "runtime-fixture.cjs");
const { reply, deltas } = require(peer);
const dist = name => require(path.join(TREE, "dist", name));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const median = xs => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const round = x => Math.round(x * 10) / 10;
const tmp = name => fs.mkdtempSync(path.join(os.tmpdir(), `crewclip-sc-${name}-`));
const clean = dir => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
const sha = x => createHash("sha256").update(x).digest("hex");

// Longest time the event loop was held; on Windows the timer floor is about 16 ms.
function stall() {
  let last = performance.now(), max = 0;
  const t = setInterval(() => { const n = performance.now(); max = Math.max(max, n - last); last = n; }, 2);
  return async () => { await sleep(40); clearInterval(t); return round(max); };
}
const io = { fsync: 0 };
const fsyncSync = fs.fsyncSync;
fs.fsyncSync = fd => { io.fsync++; return fsyncSync(fd); };
const dirBytes = dir => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).reduce((n, e) => n + fs.statSync(path.join(e.parentPath, e.name)).size, 0);

function seedHistory(root, cwd) {
  const threads = path.join(root, "threads", sha(cwd)), tasks = path.join(root, "tasks"), workers = path.join(root, "workers");
  for (const d of [threads, tasks, workers]) fs.mkdirSync(d, { recursive: true });
  for (let t = 0; t < 30; t++) {
    const threadId = `thread-${t}`, turns = [];
    for (let n = 0; n < 20; n++) {
      const turnId = `turn-${t}-${n}`, at = 1_700_000_000_000 + t * 1000 + n;
      const turn = { turnId, tool: "claude", prompt: "Fix it", meta: "", items: [{ text: "r".repeat(4000) }], diff: "d".repeat(8000), usage: { input: 5, output: 5 }, at, ms: 9, exitCode: 0, stopped: false, settings: {} };
      turns.push(turn);
      const req = { tool: "claude", cwd, prompt: "Fix it", threadId, turnId, mode: "default" };
      const key = sha(JSON.stringify([cwd, threadId, turnId]));
      fs.writeFileSync(path.join(tasks, `${key}.json`), JSON.stringify({ key, req, status: "done", updated: at, timing: { accepted: at }, sequence: 3, turn }));
    }
    fs.writeFileSync(path.join(threads, `${threadId}.json`), JSON.stringify({ title: threadId, updated: 1_700_000_000_000 + t, sessions: {}, turns }));
  }
  for (let w = 0; w < 100; w++) {
    const id = randomUUID();
    fs.writeFileSync(path.join(workers, `${id}.json`), JSON.stringify({ id, lead: { id: "lead", cwd, threadId: "thread-0", turnId: "x" }, agent: "claude", cwd, prompt: "p", purpose: "p", status: "done", reply: "r".repeat(2000), read_only: true, role: "scout", timeout_minutes: 30, worktree: false }));
  }
}

async function engineCard() {
  const { DesktopEngine } = dist("engine.js"), { RuntimePool } = dist("runtime.js"), { searchSessions } = dist("thread.js");
  const m = {};
  const spawnFor = (tool, _args, opts) => spawn(process.execPath, tool === "codex" ? [peer, tool] : [fixture, tool], { ...opts, shell: false });
  const make = (root, onWorker) => new DesktopEngine({ root, pool: new RuntimePool({ spawn: spawnFor }), envFor: () => process.env, instructions: () => "", executable: process.execPath, mcpPath: path.join(TREE, "dist/mcp.js"), onWorker });

  // Launch with history: 600 finished turns in 30 sessions, 100 workers.
  const hist = tmp("hist"), histCwd = tmp("cwd");
  try {
    seedHistory(hist, histCwd);
    m.diskBeforeKB = Math.round(dirBytes(hist) / 1024);
    for (const name of ["launch1", "launch2"]) {
      io.fsync = 0;
      const t = performance.now(), e = make(hist);
      m[`${name}Ms`] = round(performance.now() - t); m[`${name}Fsync`] = io.fsync;
      await e.close();
    }
    m.diskAfterKB = Math.round(dirBytes(hist) / 1024);
    const e = make(hist);
    m.historyKept = e.tasks.load(histCwd, "thread-7").turns.length;
    await e.close();
  } finally { clean(hist); clean(histCwd); }

  // A real git repository, so the before-run snapshot is part of the path.
  const root = tmp("root"), cwd = tmp("repo");
  const g = (...a) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@a", ...a], { cwd, stdio: "ignore" });
  g("init", "-q");
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(cwd, `f${i}.txt`), `file ${i}\n`);
  g("add", "-A"); g("commit", "-qm", "x");
  let workerBytes = 0, workerCalls = 0, worker;
  const engine = make(root, w => { workerCalls++; workerBytes += JSON.stringify(w).length; worker = w; });
  let session;
  const turn = (req) => new Promise(resolve => {
    const t0 = performance.now(); let first, bytes = 0, text = "";
    engine.run({ cwd, sessionId: session, turnId: randomUUID(), ...req }, e => {
      bytes += JSON.stringify(e).length;
      if (e.sessionId) session = e.sessionId;
      if (e.text) { first ??= performance.now() - t0; text += e.text; }
      if (e.exitCode !== undefined) resolve({ first, ms: performance.now() - t0, bytes, text, exit: e.exitCode });
    });
  });
  try {
    // Time CrewClip adds on a warm runtime before the prompt reaches the agent.
    const base = { tool: "codex", threadId: "warm", mode: "workspace-write" };
    await turn({ ...base, prompt: "prime" });
    const firsts = [];
    for (let i = 0; i < 10; i++) firsts.push((await turn({ ...base, prompt: "go" })).first);
    m.warmOverheadMs = round(median(firsts));

    // One long streamed reply: 256 KB in 2000 deltas.
    io.fsync = 0;
    let cpu = process.cpuUsage(), stop = stall();
    const stream = await turn({ ...base, prompt: "STREAM" });
    m.leadStreamStallMs = await stop(); cpu = process.cpuUsage(cpu);
    m.leadStreamCpuMs = Math.round((cpu.user + cpu.system) / 1000);
    m.leadStreamFsync = io.fsync;
    m.leadStreamKB = Math.round(stream.bytes / 1024);
    m.leadStreamOk = stream.exit === 0 && stream.text === reply() ? 1 : 0;

    // The same stream from a delegated worker.
    const lead = engine.leadFor({ ...base, cwd, prompt: "x" });
    workerBytes = workerCalls = 0; io.fsync = 0;
    cpu = process.cpuUsage(); stop = stall();
    const started = JSON.parse((await engine.workerTool(lead.id, "start_agent", { agent: "codex", cwd, prompt: "STREAM", read_only: true })).content[0].text);
    while (["queued", "running", "waiting"].includes((await engine.workers.wait(lead.id, [started.id], 30000))[0].status));
    m.workerStreamStallMs = await stop(); cpu = process.cpuUsage(cpu);
    m.workerStreamCpuMs = Math.round((cpu.user + cpu.system) / 1000);
    m.workerStreamKB = Math.round(workerBytes / 1024); m.workerStreamCalls = workerCalls;
    await sleep(150);
    const final = engine.workers.get(lead.id, started.id);
    m.workerStreamOk = final.status === "done" && final.reply === reply().slice(-64 * 1024) && worker?.reply === final.reply ? 1 : 0;

    // What the agent is sent over a 20-turn conversation.
    session = undefined;
    const sent = [];
    for (let i = 0; i < 20; i++) {
      const r = await turn({ tool: "claude", threadId: "tokens", prompt: "Fix the next small thing" });
      sent.push(r.text.length);
    }
    m.promptBytes20 = sent.reduce((a, b) => a + b, 0);
    m.contextBytes20 = sent.reduce((a, b, i) => a + b * (sent.length - i), 0); // each message is re-read on every later turn

    // Stop: from the click to the agent's process gone and the turn closed.
    const stops = [];
    for (let i = 0; i < 3; i++) stops.push(await new Promise(resolve => {
      let t0;
      const id = engine.run({ tool: "claude", cwd, threadId: `stop-${i}`, turnId: randomUUID(), mode: "plan", prompt: "hang" }, e => {
        if (e.exitCode !== undefined) resolve(performance.now() - t0);
      });
      setTimeout(() => { t0 = performance.now(); engine.stop(id); }, 700);
    }));
    m.stopMs = round(median(stops));

    // A project with 200 sessions of 100 KB.
    const project = "C:\\scorecard\\project", dir = path.join(root, "threads", sha(project));
    fs.mkdirSync(dir, { recursive: true });
    const threadText = i => JSON.stringify({ title: `s${i}`, updated: i, sessions: {}, turns: Array.from({ length: 10 }, () => ({ turnId: "x", tool: "claude", prompt: "p", meta: "", items: [{ text: (i === 42 ? "needle " : "") + "r".repeat(10_000) }], exitCode: 0, stopped: false, ms: 1 })) });
    for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(dir, `s${i}.json`), threadText(i));
    let t = performance.now(), list = await engine.tasks.listSessions(project);
    m.listFirstMs = round(performance.now() - t);
    const again = [];
    stop = stall();
    for (let i = 0; i < 5; i++) {
      engine.tasks.saveThread(project, "s1", { ...JSON.parse(threadText(1)), updated: Date.now() });
      await sleep(30);
      t = performance.now(); list = await engine.tasks.listSessions(project); again.push(performance.now() - t);
    }
    m.listAfterSaveMs = round(median(again));
    m.listStallMs = await stop();
    m.listOk = list.length === 200 && list[0].id === "s1" ? 1 : 0;
    stop = stall(); t = performance.now();
    const hits = await searchSessions(path.join(root, "threads"), [project], "needle");
    m.searchMs = round(performance.now() - t); m.searchStallMs = await stop();
    m.searchOk = hits.length === 1 && hits[0].id === "s42" ? 1 : 0;
  } finally { await engine.close(); clean(root); clean(cwd); }
  return m;
}

async function uiCard() {
  const { app, BrowserWindow, ipcMain } = require("electron");
  const { adapters, keyNames } = dist("adapters.js"), { route } = dist("route.js");
  app.setPath("userData", tmp("ui"));
  const project = "C:\\Projects\\orbit", m = {};
  const md = reply(6000);
  const big = { title: "big", updated: 2, sessions: {}, turns: Array.from({ length: 150 }, (_, i) => ({ turnId: `t${i}`, tool: "claude", prompt: "Do it", meta: "", items: [{ text: md }], exitCode: 0, stopped: false, ms: 9, at: i })) };
  const sessions = Array.from({ length: 200 }, (_, i) => ({ id: i ? `s${i}` : "big", title: i ? `s${i}` : "big", updated: 200 - i }));
  let prewarms = 0, flips = 0, lastRoute, saves = 0, saveBytes = 0, lists = 0, runId = 6;
  const tools = Object.entries(adapters).map(([id, a]) => ({ id, label: a.label, modes: a.modes, keys: a.keys.map(env => ({ env, label: keyNames[env], saved: false })), canLogin: !!a.loginCmd, systemPrompt: !!a.instructionsFlag, skillPrefix: a.skillPrefix, installed: true, signedIn: true, hasKey: false }));
  const handlers = {
    tools: () => tools, pickFolder: () => project, trust: () => true, pickFiles: () => [], instructions: () => ({}),
    capabilities: () => ({ models: [{ value: "default", label: "Default model", efforts: [] }], skills: [], mcp: [] }),
    listSessions: () => { lists++; return sessions; },
    loadThread: (_e, _c, id) => id === "big" ? big : { title: id, updated: 1, sessions: {}, turns: [] },
    saveThread: (_e, _c, _id, data) => { saves++; saveBytes += JSON.stringify(data ?? "").length; },
    search: () => [], usage: () => [], listWorkers: () => [], listTasks: () => [], workList: () => ({ tasks: [], workers: [] }),
    routines: (_e, x) => x ?? [], saveRoutines: (_e, x) => x, runRoutine: () => [], routinePolicy: () => {}, notify: () => {}, stop: () => {},
    prewarm: (_e, req) => { prewarms++; const r = route(req.prompt).model; if (r !== lastRoute) flips++; lastRoute = r; },
    run: () => ++runId,
  };
  for (const [name, fn] of Object.entries(handlers)) ipcMain.handle(name, fn);
  await app.whenReady();
  const win = new BrowserWindow({ width: 1180, height: 820, show: false, webPreferences: { preload: path.join(TREE, "dist/preload.js"), contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  const js = body => win.webContents.executeJavaScript(body);
  const until = async body => { const end = Date.now() + 180_000; while (!await js(body)) { if (Date.now() > end) throw new Error(`Timed out: ${body}`); await sleep(20); } };
  await win.loadFile(path.join(TREE, "ui/index.html"));
  await js(`localStorage.setItem("projects", ${JSON.stringify(JSON.stringify([project]))}); localStorage.setItem("prefs", '{"claude":{"model":"auto"}}'); localStorage.setItem("target","claude"); localStorage.setItem("open", ${JSON.stringify(JSON.stringify({ cwd: project, id: "s1" }))}); 1`);
  await win.webContents.reloadIgnoringCache?.();
  await sleep(50);
  await until(`document.querySelectorAll(".session").length >= 200 && !!current`);
  await js(`window.sc = { calls: 0, ms: 0, long: 0, longMs: 0 };
    marked.use({ hooks: { preprocess(s) { sc.at = performance.now(); return s; }, postprocess(h) { sc.ms += performance.now() - sc.at; sc.calls++; return h; } } });
    new PerformanceObserver(l => { for (const e of l.getEntries()) { sc.long++; sc.longMs += e.duration; } }).observe({ entryTypes: ["longtask"] }); 1`);
  const zero = () => js(`sc.calls = sc.ms = sc.long = sc.longMs = 0; 1`);

  // Open a session with 150 turns.
  await zero();
  const open = await js(`(async () => { const t = performance.now(); await openSession(${JSON.stringify(project)}, "big"); await new Promise(r => setTimeout(r, 0)); const ms = performance.now() - t; return { ms, calls: sc.calls }; })()`);
  m.openBigMs = round(open.ms); m.openBigParses = open.calls;
  await sleep(300);

  // Type a prompt that crosses the Auto router's limits.
  await js(`openSession(${JSON.stringify(project)}, "s2")`);
  await until(`current?.id === "s2"`);
  prewarms = flips = 0; lastRoute = undefined;
  const text = "what is this function doing and can you explain it " + "with more words than before so the note grows long enough to move past the small limit, then please refactor the module";
  await js(`(async () => { const ta = document.getElementById("prompt"); for (const ch of ${JSON.stringify(text)}) { ta.value += ch; ta.dispatchEvent(new Event("input")); await new Promise(r => setTimeout(r, 30)); } })()`);
  await sleep(1500);
  m.typingKeys = text.length; m.typingPrewarmCalls = prewarms; m.typingRouteFlips = flips;
  await js(`document.getElementById("prompt").value = ""; 1`);

  // A 256 KB stream into the long session, with 200 sessions in the sidebar.
  await js(`openSession(${JSON.stringify(project)}, "big")`);
  await until(`current?.id === "big" && document.querySelectorAll(".turn").length >= 150`);
  await sleep(300);
  saves = saveBytes = lists = 0;
  await js(`const p = document.getElementById("prompt"); p.value = "STREAM"; document.getElementById("composer").requestSubmit(); 1`);
  await until(`runs.size > 0`);
  const id = await js(`[...runs.keys()].at(-1)`);
  await zero();
  const started = performance.now();
  const parts = deltas();
  for (let i = 0; i < parts.length; i += 20) {
    for (const part of parts.slice(i, i + 20)) win.webContents.send("run-event", { id, text: part, delta: true });
    await sleep(10);
  }
  win.webContents.send("run-event", { id, exitCode: 0 });
  await until(`runs.get(${id}).ended`);
  const res = await js(`({ calls: sc.calls, ms: sc.ms, long: sc.long, longMs: sc.longMs, ok: (() => { const r = [...document.querySelectorAll(".reply")].at(-1); return r.item.text.length === ${reply().length} && r.innerHTML === marked.parse(r.item.text); })() })`);
  m.streamUiMs = round(performance.now() - started);
  m.streamParseMs = round(res.ms); m.streamParses = res.calls;
  m.streamLongTaskMs = round(res.longMs); m.streamLongTasks = res.long;
  m.streamUiOk = res.ok ? 1 : 0;
  await sleep(300);
  m.turnSaves = saves; m.turnSaveKB = Math.round(saveBytes / 1024); m.turnSidebarReads = lists;
  m.appMemoryMB = Math.round(app.getAppMetrics().reduce((n, p) => n + p.memory.workingSetSize, 0) / 1024);
  return m;
}

async function mainCard() {
  const { app, ipcMain, BrowserWindow } = require("electron");
  app.setPath("userData", tmp("main"));
  const handlers = new Map(), handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (ch, fn) => { handlers.set(ch, fn); return handle(ch, fn); };
  app.on("browser-window-created", (_e, w) => w.hide());
  dist("main.js");
  await app.whenReady();
  while (!BrowserWindow.getAllWindows().length) await sleep(5);
  const win = BrowserWindow.getAllWindows()[0];
  await new Promise(r => win.webContents.isLoading() ? win.webContents.once("did-finish-load", r) : r());
  const m = { windowLoadMs: Date.now() - process.getCreationTime() };
  const stalls = [], times = [];
  for (let i = 0; i < 5; i++) {
    const stop = stall(), t = performance.now();
    await handlers.get("tools")({});
    times.push(performance.now() - t); stalls.push(await stop());
  }
  m.toolsCheckMs = round(median(times)); m.toolsStallMs = median(stalls);
  return m;
}

function card(tree, kind) {
  const out = path.join(os.tmpdir(), `crewclip-sc-${randomUUID()}.json`);
  const env = { ...process.env, CREWCLIP_TREE: tree, CREWCLIP_SC_OUT: out };
  delete env.ELECTRON_RUN_AS_NODE;
  const r = kind === "engine" ? spawnSync(process.execPath, [__filename, "--engine"], { env, stdio: "inherit" })
    : spawnSync(require(path.join(__dirname, "../node_modules/electron")), [__filename, `--${kind}`], { env, stdio: "inherit", windowsHide: true });
  if (r.status !== 0) throw new Error(`${kind} card failed in ${tree} (exit ${r.status})`);
  const data = JSON.parse(fs.readFileSync(out, "utf8")); fs.rmSync(out, { force: true });
  return data;
}
const fullCard = tree => Object.assign({}, card(tree, "engine"), card(tree, "ui"), card(tree, "main"));

function medians(rows) { return Object.fromEntries(Object.keys(rows[0]).map(k => [k, median(rows.map(r => r[k]))])); }

function runMain() {
  const args = process.argv.slice(2), at = args.indexOf("--compare");
  const runs = Number(args[args.indexOf("--runs") + 1]) || (args.includes("--runs") ? 5 : 3);
  const here = path.join(__dirname, "..");
  if (at < 0) { console.log(JSON.stringify(medians(Array.from({ length: runs }, () => fullCard(here))), null, 2)); return; }
  const baseTree = path.resolve(args[at + 1]), base = [], next = [];
  for (let i = 0; i < runs; i++) { // alternate, so a busy moment on the machine does not favour one side
    for (const side of i % 2 ? [next, base] : [base, next]) side.push(fullCard(side === base ? baseTree : here));
    console.error(`run ${i + 1}/${runs} done`);
  }
  const a = medians(base), b = medians(next);
  const report = Object.keys(a).map(k => ({ metric: k, base: a[k], new: b[k], gain: b[k] ? round(a[k] / b[k]) : a[k] ? "∞" : 1 }));
  console.table(report);
  const outFile = args.includes("--out") ? args[args.indexOf("--out") + 1] : undefined;
  if (outFile) fs.writeFileSync(outFile, JSON.stringify({ runs, measuredAt: new Date().toISOString(), base, new: next, medians: report }, null, 2));
}

const mode = ["--engine", "--ui", "--main"].find(x => process.argv.includes(x));
if (!mode) runMain();
else {
  const done = data => { fs.writeFileSync(OUT, JSON.stringify(data)); if (process.versions.electron) require("electron").app.exit(0); else process.exit(0); };
  const fail = e => { console.error(e); if (process.versions.electron) require("electron").app.exit(1); else process.exit(1); };
  ({ "--engine": engineCard, "--ui": uiCard, "--main": mainCard })[mode]().then(done, fail);
}
