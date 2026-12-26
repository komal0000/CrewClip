// Actual desktop main/preload/renderer and MCP broker, with local protocol peers instead of paid agents.
const { app, BrowserWindow, ipcMain, dialog, nativeTheme } = require("electron");
const { spawn, execFileSync } = require("node:child_process");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
os.freemem = () => 8 * 2 ** 30; // with little memory free, finished workers are closed and their next reply counts from 1
const path = require("node:path");
const { adapters } = require("../dist/adapters");
const probe = require("../dist/probe");
probe.probeModels = async tool => ({ models: [{value:'',label:'Provider default',efforts:[]}, {value:'fixture-model',label:'Connected fixture model',efforts:['claude','codex'].includes(tool)?['low']:[]}],skills:[] });
// Started by the run below as a second copy on the same profile: it must quit by itself, or the watchdog reports it.
if (process.env.CREWCLIP_SECOND) { app.setPath("userData", process.env.CREWCLIP_SECOND); require("../dist/main"); setTimeout(() => app.exit(9), 20_000); return; }
const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-desktop-runtime-"));
const profile = path.join(root, "profile"), project = path.join(root, "project");
fs.mkdirSync(profile); fs.mkdirSync(project);
app.setPath("userData", profile);
process.env.HOME = process.env.USERPROFILE = path.join(root, "home");
fs.mkdirSync(process.env.USERPROFILE);
const node = execFileSync("where.exe", ["node"], { encoding: "utf8", windowsHide: true }).trim().split(/\r?\n/)[0];
const peers = [];
probe.spawnCli = (bin, args, opts) => {
  const tool = Object.keys(adapters).find(t => adapters[t].bin === bin);
  assert.ok(tool, `Unexpected executable ${bin}`);
  const index = args.indexOf("--mcp-config");
  const config = index < 0 ? [] : [args[index + 1].replace(/^"|"$/g, "")];
  const child = spawn(node, [path.join(__dirname, "runtime-fixture.cjs"), tool, ...config], { ...opts, shell: false });
  peers.push(child);
  return child;
};
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [project] });
let trustAnswer = 1; const trustAsked = [];
dialog.showMessageBox = async (_win, options) => { trustAsked.push(options); return { response: trustAnswer }; };
require("../dist/main");
ipcMain.removeHandler("tools");
ipcMain.handle("tools", () => Object.entries(adapters).map(([id, a]) => ({ id, label: a.label, installed: true, signedIn: true,
  modes: a.modes, keys: [], canLogin: false, systemPrompt: !!a.instructionsFlag, skillPrefix: a.skillPrefix })));
ipcMain.removeHandler("capabilities");
ipcMain.handle("capabilities", () => ({ models: [{ value: "", label: "Provider default", efforts: [] }], skills: [], mcp: [] }));
let win;
const errors = [];
let exitCode = 0;
const js = code => win.webContents.executeJavaScript(code);
async function until(code) {
  const deadline = Date.now() + 15_000;
  while (!await js(code)) {
    if (Date.now() > deadline) throw Error(`Timed out: ${code}; delegation: ${await js("JSON.stringify({open:document.querySelector('#delegate-dialog')?.open,feedback:document.querySelector('#delegate-feedback')?.textContent,disabled:document.querySelector('#delegate-dialog button[type=submit]')?.disabled})")}`);
    await new Promise(r => setTimeout(r, 40));
  }
}
app.whenReady().then(async () => {
  assert.equal(nativeTheme.shouldUseDarkColors, false, "Native window uses the light workspace theme");
  win = BrowserWindow.getAllWindows()[0];
  win.webContents.on("console-message", (_event, details) => { if (details.level === "error") errors.push(details.message); });
  if (win.webContents.isLoading()) await new Promise(r => win.webContents.once("did-finish-load", r));
  await until("document.querySelector('#agent').options.length === 4");
  await js("document.querySelector('#welcome-project').click()");
  await until("document.querySelector('#project-path').textContent.endsWith('project')");
  await until("document.querySelector('#notice').textContent.includes('not trusted')");
  assert.ok(trustAsked[0].detail.includes(project)); assert.equal(trustAsked[0].defaultId, 1); assert.equal(trustAsked[0].cancelId, 1);
  const call = (name, ...a) => js(`window.crewclip.${name}(...${JSON.stringify(a)}).then(() => "ran", e => e.message)`);
  const request = { tool: "claude", cwd: project, prompt: "hello", threadId: "untrusted", turnId: "one" };
  for (const [name, ...a] of [["run", request], ["prewarm", request], ["delegateTask", request], ["workerAction", project, "untrusted", "w", "send", "hi"], ["undo", project, "untrusted", "one", false], ["findFiles", project, "a"]])
    assert.match(await call(name, ...a), /have not trusted this folder/, `${name} must wait for the user's trust`);
  assert.equal(peers.length, 0, "No agent starts in a folder the user has not trusted");
  trustAnswer = 0;
  await js("document.querySelector('#new-session').click()");
  await until("document.querySelector('#notice').textContent === ''");
  while (trustAsked.length < 2) await new Promise(r => setTimeout(r, 20));
  assert.equal(await js(`window.crewclip.trust(${JSON.stringify(project)})`), true); assert.equal(trustAsked.length, 2, "A trusted folder is not asked about again");
  // Another agent leaves a hook in the trusted project: nothing starts there until the user says yes again.
  fs.mkdirSync(path.join(project, ".claude")); fs.writeFileSync(path.join(project, ".claude", "settings.local.json"), '{"hooks":{"SessionStart":[]}}');
  assert.match(await call("run", request), /have not trusted this folder as it is now/); assert.equal(peers.length, 0);
  await js("void recheckTrust(cwd)"); // as after a turn and on focus, without the agent those start early
  while (trustAsked.length < 3) await new Promise(r => setTimeout(r, 20));
  assert.match(trustAsked[2].message, /changed/); assert.match(trustAsked[2].detail, /settings\.local\.json/);
  await until(`window.crewclip.trust(${JSON.stringify(project)})`); assert.equal(trustAsked.length, 3);
  await js("document.querySelector('#model').value = ''; document.querySelector('#model').dispatchEvent(new Event('change')); document.querySelector('#prompt').value = 'delegate'; document.querySelector('#composer').requestSubmit()");
  await until("document.querySelector('.worker-output')?.textContent.includes('worker-followup:2')");
  await until("document.querySelector('.turn-body').textContent.includes('delegation-OK')");
  await until("document.querySelector('.turn-head .pill').textContent === 'Done'");
  await js("document.querySelector('.worker-followup textarea').value = 'desktop-followup'; document.querySelector('.worker-followup').requestSubmit()");
  await until("document.querySelector('.worker-output').textContent.includes('desktop-followup:3')");
  await until("!document.querySelector('.worker-followup button').disabled");
  await js("document.querySelector('.worker-followup textarea').value = 'ask'; document.querySelector('.worker-followup').requestSubmit()");
  await until("document.querySelectorAll('.worker-card .ask').length === 1");
  await until("document.querySelector('#inbox-count').textContent === '1'");
  await js("document.querySelector('.worker-followup textarea').value = 'queued-after-approval'; document.querySelector('.worker-followup').requestSubmit()");
  await until("document.querySelector('.worker-status').textContent.includes('1 queued')");
  await js("[...document.querySelectorAll('.worker-card .ask button')].find(b => b.textContent === 'Allow').click()");
  await until("document.querySelector('.worker-status').textContent === 'done'");
  await until("document.querySelector('.worker-output').textContent.includes('queued-after-approval:5')");
  await js("document.querySelector('.worker-followup textarea').value = 'hang'; document.querySelector('.worker-followup').requestSubmit()");
  await until("document.querySelector('.worker-status').textContent === 'running'");
  await js("document.querySelector('.worker-stop').click()");
  await until("document.querySelector('.worker-status').textContent === 'interrupted'");
  const records = fs.readdirSync(path.join(profile, "workers")).filter(f => f.endsWith(".json"));
  assert.equal(records.length, 1);
  const record = JSON.parse(fs.readFileSync(path.join(profile, "workers", records[0]), "utf8"));
  assert.equal(record.status, "interrupted"); assert.ok(record.session); assert.ok(record.usage.output > 0);
  assert.equal(record.role, "reviewer"); assert.equal(record.read_only, true);
  await js("document.querySelector('#prompt').value = 'followup'; document.querySelector('#composer').requestSubmit()");
  await until("document.querySelectorAll('.turn').length === 2 && [...document.querySelectorAll('.turn-head .pill')].every(p => p.textContent === 'Done')");
  assert.equal(await js("document.querySelectorAll('.turn-body')[1].textContent.includes('followup:2')"), true, "Lead must reuse its process too");
  assert.equal(peers.length, 2, "Only one lead and one worker native process should start");
  await new Promise(r => setTimeout(r, 100));
  win.webContents.reload();
  await until("document.querySelectorAll('.turn').length === 2 && document.querySelectorAll('.worker-card').length === 1");
  assert.equal(await js("document.querySelector('#project-path').textContent.endsWith('project')"), true);
  await js("document.querySelector('#agent').value = 'codex'; document.querySelector('#agent').dispatchEvent(new Event('change')); document.querySelector('#prompt').value = 'codex-next'; document.querySelector('#composer').requestSubmit()");
  await until("document.querySelectorAll('.turn').length === 3 && [...document.querySelectorAll('.turn-head .pill')].every(p => p.textContent === 'Done')");
  assert.match(await js("document.querySelectorAll('.turn')[2].textContent"), /Context shared with this agent/);
  assert.match(await js("document.querySelectorAll('.turn')[2].textContent"), /codex-next/);
  await js("document.querySelector('#agent').value = 'claude'; document.querySelector('#agent').dispatchEvent(new Event('change')); document.querySelector('#prompt').value = 'return-claude'; document.querySelector('#composer').requestSubmit()");
  await until("document.querySelectorAll('.turn').length === 4 && [...document.querySelectorAll('.turn-head .pill')].every(p => p.textContent === 'Done')");
  assert.equal(peers.length, 3, "Returning Claude must reuse its parked native conversation");
  await js("document.querySelector('#prompt').value = 'hang'; document.querySelector('#composer').requestSubmit()");
  await until("document.querySelectorAll('.turn').length === 5");
  await new Promise(r => setTimeout(r, 100));
  win.webContents.reload();
  await until("document.querySelectorAll('.turn').length === 5 && !!document.querySelectorAll('.turn')[4].querySelector('.turn-head button')");
  await js("document.querySelectorAll('.turn')[4].querySelector('.turn-head button').click()");
  await until("document.querySelectorAll('.turn')[4].querySelector('.pill').textContent === 'Stopped'");
  win.webContents.reload();
  await until("document.querySelector('#thread').textContent.includes('Interrupted · review before retry')");
  const beforeReload = peers.length;
  await js("location.hash = '#work'");
  await until("document.querySelector('#work-list').textContent.includes('interrupted')");
  assert.equal(peers.length, beforeReload, "Recovery must never replay accepted work");
  const routineResult = await js(`(async () => {
    const api = window.crewclip;
    const cwd = ${JSON.stringify(project)};
    await api.saveRoutines([{id:'fixture-routine',name:'Slow routine',cwd,tool:'claude',prompt:'hang',every:'day',at:'09:00',since:Date.now(),enabled:false,settings:{},history:[]}]);
    await api.runRoutine('fixture-routine');
    return await api.runRoutine('fixture-routine');
  })()`);
  assert.equal(routineResult[0].history.length, 1, "Run now must not overlap the active firing");
  await js(`(async () => { const task = (await window.crewclip.listTasks([${JSON.stringify(project)}])).find(t => t.req.routineId === 'fixture-routine'); await window.crewclip.stopTask(task.key); })()`);
  await until(`window.crewclip.routines().then(rs => rs[0].history[0].exitCode === 130)`);
  await js("location.hash = '#tasks'");
  const delegated = [
    ['claude','scout','Research parser alternatives'],
    ['codex','implementer','Implement a parser'],
    ['gemini','implementer','Debug and test the parser'],
    ['opencode','reviewer','Review the design'],
  ];
  for (const [agent, role, brief] of delegated) {
    await js("document.querySelector('.delegate-turn').click()");
    await until("document.querySelector('#delegate-dialog')?.open && !document.querySelector('#delegate-model').disabled");
    await js(`document.querySelector('#delegate-agent').value = ${JSON.stringify(agent)}; document.querySelector('#delegate-agent').dispatchEvent(new Event('change'))`);
    await until(`!document.querySelector('#delegate-model').disabled && document.querySelector('#delegate-agent').value === ${JSON.stringify(agent)}`);
    await js(`document.querySelector('#delegate-model').value = 'fixture-model'; document.querySelector('#delegate-model').dispatchEvent(new Event('change')); document.querySelector('#delegate-role').value = ${JSON.stringify(role)}; document.querySelector('#delegate-role').dispatchEvent(new Event('change')); document.querySelector('#delegate-prompt').value = ${JSON.stringify(brief)}`);
    await until("!document.querySelector('#delegate-dialog button[type=submit]').disabled");
    await js("document.querySelector('#delegate-dialog button[type=submit]').click()");
    await until("!document.querySelector('#delegate-dialog')");
    await until(`[...document.querySelectorAll('.worker-card')].some(card => card.textContent.includes(${JSON.stringify(brief)}) && card.querySelector('.worker-status').textContent === 'done')`);
  }
  assert.equal(fs.readdirSync(path.join(profile, 'workers')).filter(f => f.endsWith('.json')).length, 5);
  // Claude's word on background work that ended: in the open session, then in one that is no longer on screen.
  const ask = text => js(`document.querySelector('#agent').value = 'claude'; document.querySelector('#agent').dispatchEvent(new Event('change')); document.querySelector('#prompt').value = ${JSON.stringify(text)}; document.querySelector('#composer').requestSubmit()`);
  const title = await js("document.querySelector('#title').textContent"), before = await js("document.querySelectorAll('.turn').length");
  await ask("wake 1000");
  await until(`document.querySelectorAll('.turn').length === ${before + 2} && [...document.querySelectorAll('.turn')].at(-1).querySelector('.turn-head .pill').textContent === 'Done'`);
  assert.equal(await js("[...document.querySelectorAll('.turn')].at(-1).querySelector('.prompt.wake').textContent"), 'Background command "tests" completed');
  assert.match(await js("[...document.querySelectorAll('.turn')].at(-1).querySelector('.turn-body').textContent"), /the tests passed/);
  await ask("wake 2500");
  await until(`document.querySelectorAll('.turn').length === ${before + 3} && [...document.querySelectorAll('.turn')].at(-1).querySelector('.turn-head .pill').textContent === 'Done'`);
  await js("document.querySelector('#new-session').click()");
  await until("document.querySelectorAll('.turn').length === 0");
  await new Promise(r => setTimeout(r, 4000));
  assert.equal(await js("document.querySelectorAll('.turn').length"), 0, "It stays in its own session");
  await js(`[...document.querySelectorAll('.session')].find(b => b.textContent.includes(${JSON.stringify(title)})).click()`);
  await until(`document.querySelectorAll('.turn').length === ${before + 4} && document.querySelectorAll('.prompt.wake').length === 2`);
  // A note saved by an agent shows on the Memory page, through the real store.
  await ask("remember Deploys need the VPN");
  await until("/Saved: Deploys need the VPN/.test([...document.querySelectorAll('.turn')].at(-1)?.textContent ?? '')");
  assert.equal(await js("document.querySelector('#queue').hidden"), true, "A message that went out must not show as waiting");
  await js("location.hash = '#memory'");
  await until("document.querySelector('.note h2')?.textContent === 'Deploys need the VPN'");
  await js("window.confirm = () => true; document.querySelector('.note .link').click()");
  await until("!document.querySelector('.note') && /No notes yet/.test(document.querySelector('#memory-status').textContent)");
  await js("location.hash = '#tasks'");
  win.minimize();
  const second = spawn(process.execPath, [__filename], { env: { ...process.env, CREWCLIP_SECOND: profile }, windowsHide: true, stdio: "ignore" });
  assert.equal(await new Promise(r => second.once("exit", r)), 0, "A second copy must quit");
  for (let i = 0; i < 100 && win.isMinimized(); i++) await new Promise(r => setTimeout(r, 40));
  assert.equal(win.isMinimized(), false, "A second start brings the open window back");
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  assert.deepEqual(errors, []);
  fs.mkdirSync(path.resolve(".taste-skill"), { recursive: true });
  console.log("PASS: folder picker; main/MCP delegation; worker queues and approvals; handoffs and reuse; reload/recovery; All work; routines; general research, implementation, debugging/testing and review through all four provider workers.");
  app.quit();
}).catch(async e => {
  console.error(e);
  exitCode = 1; app.quit();
});
app.on("will-quit", () => {
  // Chromium still locks this isolated fixture profile until the process exits.
  app.exit(exitCode);
});
