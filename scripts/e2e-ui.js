// Exercises the real renderer and preload with fixture IPC; never launches an agent or reads user data.
const { app, BrowserWindow, ipcMain } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { adapters, keyNames, addAgent } = require("../dist/adapters.js");

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-ui-"));
const screenshots = process.env.CREWCLIP_SCREENSHOTS || path.join(os.tmpdir(), "crewclip-ui-screenshots");
app.setPath("userData", profile);
app.commandLine.appendSwitch("force-device-scale-factor", "1");
const project = "C:\\Projects\\orbit";
const saved = new Map();
const errors = [];
let runs = 0, probes = 0, capsReply;
const prewarmed = [], undos = [];
let undoError = "";
let picked = project, trustAnswer = false, trustAsks = 0;
const workerRecords = [];
const workerActions = [];
let setupCommand = "npm ci";
let rules = [{ work: "Write and run tests", agent: "codex", model: "gone-model" }];
const notes = [{ id: "a", title: "Tests need the port 5433 database", text: "Port 5432 is the live copy.\nRun npm run db first.", proof: "docker-compose.yml:12", by: "Claude Code", updated: Date.now() },
  { id: "b", title: "The client wants amounts in Nepali digits", text: "", proof: "the user said so", by: "Codex", updated: Date.now() }];
const describeTool = ([id, a]) => ({
  id, label: a.label, modes: a.modes, keys: a.keys.map((env) => ({ env, label: keyNames[env], saved: false })), canLogin: !!a.loginCmd,
  systemPrompt: !!a.instructionsFlag,
  skillPrefix: a.skillPrefix, command: a.command, installed: true, signedIn: id !== "gemini", hasKey: false,
});
const tools = Object.entries(adapters).map(describeTool);
const handlers = {
  tools: () => tools,
  saveAgent: (_e, raw) => { const { id } = addAgent(raw); tools.push(describeTool([id, adapters[id]])); return id; },
  removeAgent: (_e, id) => { delete adapters[id]; tools.splice(tools.findIndex(t => t.id === id), 1); },
  pickFolder: () => picked,
  trust: async () => { trustAsks++; await new Promise(r => setTimeout(r, 50)); return trustAnswer; },
  pickFiles: () => ["C:\\Projects\\orbit\\README.md"],
  instructions: () => ({}),
  capabilities: () => ++probes && (capsReply ?? { models: [{ value: "default", label: "Default model", efforts: ["low", "high"] }], skills: [], mcp: [] }),
  listSessions: () => [...saved].map(([id, s]) => ({ id, title: s.title, updated: s.updated, pinned: s.pinned })),
  loadThread: (_e, _cwd, id) => saved.get(id),
  saveThread: (_e, _cwd, id, data) => data ? saved.set(id, data) && undefined : saved.delete(id),
  undo: (_e, cwd, threadId, turnId, redo) => { undos.push([cwd, threadId, turnId, redo]); if (undoError) throw new Error(undoError); return redo ? undefined : Date.now(); },
  findFiles: async (_e, _cwd, query) => { if (query === "slow") await new Promise(r => setTimeout(r, 200)); return ["src/read me.md", "README.md"].filter(f => query === "slow" || f.toLowerCase().includes(query)); },
  helperRules: () => rules,
  team: () => ({ jobs: require("../dist/team.js").jobs, team: { claude: { models: 4, picks: { plan: { model: "opus", label: "Opus 5.6", about: "For complex work" }, code: { model: "sonnet", label: "Sonnet 5.6" }, fast: { model: "haiku", label: "Haiku 5.5" } } },
    codex: { models: 3, picks: { code: { model: "gpt-6.2-sol", label: "GPT-6.2-Sol", about: "Go-to model for coding" } } }, opencode: { models: 403, picks: {} } } }),
  saveHelperRules: (_e, next) => { if (new Set(next.map(r => r.work)).size < next.length) throw new Error("There is already a rule for that work"); return rules = next; },
  workerSetup: () => setupCommand,
  saveWorkerSetup: (_e, _cwd, command) => setupCommand = command.trim(),
  listNotes: () => notes,
  saveNote: (_e, _cwd, note) => { if (note.text === "refuse") throw new Error("This looks like it holds a key"); Object.assign(notes.find(n => n.title === note.replaces), note); },
  removeNote: (_e, _cwd, id) => { notes.splice(notes.findIndex(n => n.id === id), 1); },
  search: () => [],
  usage: () => [],
  prewarm: (_e, req) => { prewarmed.push(req); },
  listWorkers: (_e, cwd, id) => workerRecords.filter(w => w.lead.cwd === cwd && w.lead.threadId === id),
  listTasks: () => [],
  delegationContext: (_e, cwd, threadId, turnId) => ({ lead: { id: "lead", cwd, threadId, turnId, tool: "claude", mode: "default" }, context: "Trusted parent context for the delegated task." }),
  workerModels: (_e, tool) => [{ value: "default", label: `${tool} model`, efforts: ["low", "high"] }],
  workList: () => ({ tasks: [], workers: workerRecords }),
  routines: (_e, initial) => initial ?? [],
  saveRoutines: (_e, value) => value,
  runRoutine: () => [],
  routinePolicy: () => {},
  workerAction: (_e, cwd, threadId, id, action, prompt) => {
    workerActions.push({ cwd, threadId, id, action, prompt });
    const worker = workerRecords.find(w => w.id === id);
    worker.status = action === "send" ? "queued" : "interrupted";
    win.webContents.send("worker-event", { worker });
    return worker;
  },
  answerWorker: (_e, id, askId, answer) => workerActions.push({ id, askId, answer }),
  notify: () => {},
  run: () => { runs++; throw new Error("UI checks must not launch agents"); },
};
for (const [name, fn] of Object.entries(handlers)) ipcMain.handle(name, fn);

let win;
const js = (body) => win.webContents.executeJavaScript(body);
async function until(body) {
  const deadline = Date.now() + 5000;
  while (!await js(body)) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${body}`);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}
async function capture(name) {
  await js("document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))");
  await js("Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {})))");
  await new Promise((resolve) => setTimeout(resolve, 250));
  fs.mkdirSync(screenshots, { recursive: true });
  fs.writeFileSync(path.join(screenshots, `${name}.png`), (await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG());
}
async function checkBounds() {
  const geometry = await js(`Object.fromEntries(['composer','thread','view-tasks'].map(id => { const r=document.getElementById(id).getBoundingClientRect(); return [id,{x:r.x,y:r.y,width:r.width,height:r.height,bottom:r.bottom,window:innerHeight}]; }))`);
  assert.deepEqual(await js(`(() => {
    const ids = ['new-session', 'add-project', 'composer', 'prompt', 'agent', 'model', 'mode', 'attach', 'send'];
    return ids.filter(id => {
      const r = document.getElementById(id).getBoundingClientRect();
      return !r.width || !r.height || r.x < 0 || r.y < 0 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1;
    });
  })()`), [], `Primary controls must stay in the window: ${JSON.stringify(geometry)}`);
  assert.equal(await js("document.documentElement.scrollWidth <= innerWidth"), true);
}
const luminance = color => color.match(/[\d.]+/g).slice(0, 3).map(Number).map(v => {
  const n = v / 255; return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
}).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
async function checkContrast(selectors) {
  const samples = await js(`(${JSON.stringify(selectors)}).map(selector => {
    const element = document.querySelector(selector);
    let surface = element;
    while (surface.parentElement && ['transparent', 'rgba(0, 0, 0, 0)'].includes(getComputedStyle(surface).backgroundColor)) surface = surface.parentElement;
    return { selector, color: getComputedStyle(element).color, background: getComputedStyle(surface).backgroundColor };
  })`);
  for (const sample of samples) {
    const values = [luminance(sample.color), luminance(sample.background)].sort((a, b) => a - b);
    assert.ok((values[1] + 0.05) / (values[0] + 0.05) >= 4.5, `Readable light-theme text: ${JSON.stringify(sample)}`);
  }
}

app.whenReady().then(async () => {
  win = new BrowserWindow({
    width: 1440, height: 960, useContentSize: true, show: false,
    webPreferences: { preload: path.join(__dirname, "../dist/preload.js"), contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  win.webContents.on("console-message", (_event, details) => {
    if (details.level === "error") errors.push(details.message);
  });
  await win.loadFile(path.join(__dirname, "../ui/index.html"));
  await until("document.querySelector('#agent').options.length === 4");
  assert.equal(await js("getComputedStyle(document.documentElement).colorScheme"), "light");
  assert.equal(await js("getComputedStyle(document.querySelector('#view-tasks')).backgroundColor"), "rgb(255, 255, 255)");
  await checkContrast([".brand", ".side-item[data-view='work']", "#project-path", "#usage", ".welcome-description", "#welcome-project"]);
  await capture("01-welcome");
  assert.equal(await js("!!document.querySelector('#welcome-project')"), true, "Welcome must offer an explicit project action");
  picked = undefined;
  await js("document.querySelector('#welcome-project').click()");
  assert.equal(await js("document.querySelector('#welcome-setup').hidden"), false, "Cancelling the picker must preserve onboarding");
  await js("location.hash = '#connections'; 0");
  await until("document.querySelector('#setup-status').textContent === 'Add a project first.' && document.querySelector('#setup-save').disabled");
  await js("location.hash = '#tasks'; 0");
  await until("!document.querySelector('#view-tasks').hidden");
  picked = project;
  await js("document.querySelector('#welcome-project').click()");
  await until("document.querySelector('#project-path').textContent.includes('orbit')");
  await until("document.querySelector('#notice').textContent.includes('not trusted')");
  await js("document.querySelector('#prompt').value = 'hello'; document.querySelector('#composer').requestSubmit()");
  assert.equal(await js("document.querySelectorAll('.turn').length"), 0, "A send waits for the user's trust");
  trustAnswer = true;
  await js("document.querySelector('#prompt').value = ''; document.querySelector('#new-session').click()");
  await until("!untrusted.size && !document.querySelector('#notice').textContent");
  trustAsks = 0; trustAnswer = false;
  await js("Promise.all([recheckTrust(cwd), recheckTrust(cwd)])"); assert.equal(trustAsks, 1);
  assert.match(await js("refusal(current, target)"), /not trusted/);
  await js("recheckTrust(cwd)"); assert.equal(trustAsks, 1, "A refused folder is asked about again only when it is opened");
  trustAnswer = true; await js("askTrust(cwd)"); assert.equal(await js("untrusted.size"), 0);
  const card = p => js(`askCard({ tool: "claude", asks: new Map() }, ${JSON.stringify({ id: "x", ...p })}).querySelector("pre").textContent`);
  const hidden = await card({ tool: "mcp__crewclip__run_agent", input: { command: "npm test", agent: "claude", check: "calc.exe" } });
  assert.match(hidden, /command: npm test/); assert.match(hidden, /check: calc\.exe/, "A field named command hides nothing");
  assert.equal(await card({ tool: "Bash", input: { command: "npm test", description: "Run tests" } }), "npm test");
  assert.equal(await js("document.querySelectorAll('[data-prompt]').length"), 3);
  await js("document.querySelector('[data-prompt]').click()");
  assert.match(await js("document.querySelector('#prompt').value"), /project/i);
  assert.equal(await js("document.activeElement.id"), "prompt");
  assert.equal(runs, 0, "Starter prompts must never submit a task");
  assert.equal(await js("document.querySelector('#agent-status').textContent"), "", "The set-up hint goes away once an agent is ready");
  const settled = "Object.keys(caps).length === 4 && Object.values(caps).every(c => !c.loading)";
  await until(settled);
  const asked = probes;
  await js("refresh()");
  assert.equal(probes, asked, "Focus must not restart agents whose answer is fresh");
  await js("Object.values(caps).forEach(c => { c.askAgain = 0; }); refresh()");
  await until(settled);
  assert.equal(probes, asked + 4, "Focus must ask every agent again once its answer is old");
  const ask = async (reply) => { capsReply = reply; await js("Object.values(caps).forEach(c => { c.askAgain = 0; }); refresh()"); await until(settled); };
  await ask({ models: [{ value: "", label: "Default model", efforts: [] }, { value: "new", label: "New", efforts: [] }], skills: [], mcp: [] });
  await ask({ models: [{ value: "", label: "Default model", efforts: [] }], skills: [], mcp: [], error: "offline" });
  assert.deepEqual(await js("[caps.claude.models.length, caps.claude.error]"), [2, "offline"], "A failed ask must keep the known models");
  await ask(undefined);
  await js("document.querySelector('[data-prompt]').click()");
  assert.equal(await js("document.querySelector('#prompt').value.split('\\n\\n').length"), 2, "Starters must preserve an existing draft");
  await js("location.hash = '#search'");
  await until("!document.querySelector('#view-search').hidden");
  await js("location.hash = '#tasks'");
  await until("!document.querySelector('#view-tasks').hidden");
  assert.equal(await js("document.querySelector('#prompt').value.split('\\n\\n').length"), 2, "Navigation must preserve the draft");
  const draft = "    const answer = 42;\n\n  ";
  await js(`document.querySelector('#prompt').value = ${JSON.stringify(draft)}; document.querySelector('[data-prompt]').click()`);
  assert.equal(await js("document.querySelector('#prompt').value.startsWith('    const answer = 42;\\n\\n  \\n\\n')"), true, "Starters must preserve draft indentation and whitespace exactly");
  assert.equal(await js("(() => { const first = document.querySelector('#model').options[0]; renderPickers(); return first === document.querySelector('#model').options[0]; })()"), true, "An unchanged list must keep its options, or an open drop-down loses its place");
  prewarmed.length = 0;
  await js("document.querySelector('#new-session').click(); document.querySelector('#new-session').click()");
  await new Promise(resolve => setTimeout(resolve, 2000));
  assert.deepEqual(prewarmed.map(r => r.prompt), [""], "An open session starts its agent before anything is typed; one clicked past does not");
  prewarmed.length = 0;
  await js("window.dispatchEvent(new Event('focus'))");
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.ok(prewarmed.length, "Coming back to the window starts the open session's agent again");
  await capture("02-new-session");
  await checkBounds();
  await js("document.querySelector('#attach').click()");
  await until("!document.querySelector('#files').hidden");
  assert.match(await js("document.querySelector('#files').textContent"), /README.md/);
  await js("document.querySelector('#files button').click()");
  assert.equal(await js("document.querySelector('#files').hidden"), true);
  await js("document.querySelector('#open-palette').click()");
  assert.equal(await js("document.querySelector('#palette').open"), true);
  await capture("03-palette");
  win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
  await until("!document.querySelector('#palette').open");

  saved.set("fixture", {
    title: "Give the dashboard a fresh start", updated: Date.now(), sessions: {},
    turns: [{ turnId: "fixture-turn", tool: "claude", prompt: "Give the dashboard a fresh start. Keep it fast, clear, and accessible.",
      meta: "Default model · Accept edits", at: Date.now(), ms: 42000, exitCode: 0, usage: { input: 1200, output: 300 }, trees: ["before", "after"],
      items: [{ tool: "Read", detail: "src/components/dashboard.tsx" }, { tool: "Edit", detail: "src/styles/workspace.css" },
        { tool: "Bash", detail: "cd \"/c/Projects/orbit\" && npm test -- --grep dashboard && npm run lint && npm run build -- --mode production --report", title: "Test and build the dashboard" }, { tool: "Bash", detail: "git diff --stat" },
        { text: "### A clearer workspace\nThe dashboard now puts your active projects first, with a quieter navigation and room for the work that matters.\n\n- Refined the typography and spacing\n- Added visible keyboard focus states\n- Kept the existing project flow intact\n\n```css\n.workspace {\n  display: grid;\n  gap: 24px;\n}\n```" }], usage: { input: 2400, output: 1100 },
      diff: "diff --git a/src/styles/workspace.css b/src/styles/workspace.css\n--- a/src/styles/workspace.css\n+++ b/src/styles/workspace.css\n@@ -1 +1,2 @@\n-.workspace { gap: 12px; }\n+.workspace { gap: 24px; }\n+.workspace:focus-visible { outline: 2px solid lime; }" }],
  });
  workerRecords.push({ id: "fixture-worker", lead: { id: "lead", cwd: project, threadId: "fixture", turnId: "fixture-turn" },
    agent: "codex", model: "fixture-model", purpose: "Review keyboard navigation", prompt: "Review keyboard navigation", status: "done", reply: "Keyboard review complete.",
    usage: { input: 20, output: 10 }, updated: Date.now() });
  await win.webContents.reload();
  await until("document.querySelectorAll('.turn').length === 1");
  assert.equal(await js("document.querySelector('#empty').hidden"), true);
  await until("document.querySelectorAll('.worker-card').length === 1");
  assert.equal(await js("document.querySelector('.turn-time').textContent"), "0:42 · 26.2 tok/s");
  assert.equal(await js("document.querySelector('.turn-body > .activity summary').innerText.trim()"), "Read a file, edited a file, ran 2 commands");
  assert.equal(await js("document.querySelector('.turn-body > .activity').open"), false, "Commands stay folded until asked for");
  await capture("04-commands-folded");
  await js("document.querySelector('.turn-body > .activity summary').click()");
  assert.match(await js("document.querySelector('.turn-body > .activity .command').innerText"), /^Test and build the dashboard\s+cd [\s\S]*--report$/);
  await capture("04-commands-open");
  assert.deepEqual(await js(`(() => { const run = addTurn("claude", "Live", ""), now = () => getComputedStyle(run.body.querySelector(".now")).display;
    addActivity(run, { tool: "Bash", detail: "npm test", title: "Run tests" });
    const seen = [run.body.querySelector("summary").innerText.replace(/\\s+/g, " ").trim(), now()];
    showStatus(Object.assign(run, { exitCode: 0 })); seen.push(now()); addActivity(run, { tool: "Log", detail: "it broke" }); seen.push(run.body.querySelector(".activity").open); run.node.remove(); return seen; })()`),
    ["Ran a command Run tests", "block", "none", true], "The call in progress shows only while the turn runs, and a saved error is never folded away");
  await js("document.querySelector('.turn-body > .activity summary').click()");
  assert.match(await js("document.querySelector('.worker-card').textContent"), /fixture-model/);
  await js("document.querySelector('.delegate-turn').click()");
  await until("document.querySelector('#delegate-dialog')?.open && !document.querySelector('#delegate-model').disabled");
  assert.equal(await js("document.querySelector('#delegate-prompt') === document.activeElement"), true);
  assert.match(await js("document.querySelector('#delegate-context').textContent"), /Trusted parent context/);
  assert.equal(await js("document.querySelector('#delegate-role').value"), "implementer");
  assert.match(await js("document.querySelector('#delegate-access').textContent"), /Ask first/);
  await js("document.querySelector('#delegate-role').value = 'scout'; document.querySelector('#delegate-role').dispatchEvent(new Event('change'))");
  assert.equal(await js("document.querySelector('#delegate-worktree').disabled"), true);
  assert.match(await js("document.querySelector('#delegate-access').textContent"), /Read-only/);
  await capture("04-delegate-task");
  win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
  await until("!document.querySelector('#delegate-dialog')");
  await checkContrast([".turn-agent", ".turn-meta", ".worker-card", ".worker-status"]);
  await js("document.querySelector('.worker-card textarea').value = 'Check focus order'; document.querySelector('.worker-followup').requestSubmit()");
  await until("document.querySelector('.worker-status').textContent === 'queued'");
  assert.equal(workerActions[0].prompt, "Check focus order");
  await js("document.querySelector('.worker-stop').click()");
  await until("document.querySelector('.worker-status').textContent === 'interrupted'");
  assert.equal(workerActions[1].action, "stop");
  const second = { ...workerRecords[0], id: "second-worker", purpose: `Second worker. ${"A long brief for the helper. ".repeat(20)}`, reason: "Go-to model for coding", status: "done", error: "noise on stderr", reply: "## Result\n\n**Bold** and `code`", permissions: [] };
  workerRecords.push(second);
  win.webContents.send("worker-event", { worker: second });
  await until("document.querySelectorAll('.worker-card').length === 2");
  assert.ok(await js("(() => { const [a, b] = document.querySelectorAll('.worker-card'); return b.querySelector('h5, h4, h6') && b.querySelector('strong + .pos') && /Why: Go-to/.test(b.textContent) && !/noise on stderr|\\*\\*/.test(b.textContent) && b.nextElementSibling?.classList.contains('reply'); })()"), "a finished worker's reply is formatted, its reason stands above it and the lead's answer comes last");
  await js("(() => { const f = document.querySelector('.worker-card .worker-followup'); f.parentElement.open = true; f.querySelector('textarea').focus(); })()");
  win.webContents.send("worker-event", { worker: workerRecords[0] });
  await new Promise(r => setTimeout(r, 100));
  assert.ok(await js("document.activeElement === document.querySelector('.worker-card textarea')"), "an event of a worker neither moves its card nor takes the focus");
  assert.ok(await js("[...document.querySelectorAll('.worker-card')].every(c => c.scrollWidth <= c.clientWidth)"), "a long brief stays inside its card");
  await capture("02-workers");
  assert.ok(await js(`(() => {
    const run = Object.assign(addTurn("claude", "Split", "", false), { turnId: "split", session: current }); turnViews.set("split", run);
    addText(run, "you ne", true);
    const lead = workerRecords.get("second-worker").lead;
    receiveWorker({ ...workerRecords.get("second-worker"), id: "split-worker", lead: { ...lead, turnId: "split" } });
    addText(run, "ed", true);
    const whole = run.items.length === 1 && run.items[0].text === "you need" && run.body.firstElementChild.matches(".worker-card");
    clearTimeout(run.body.lastElementChild.paintTimer); turnViews.delete("split"); workerViews.delete("split-worker"); workerRecords.delete("split-worker"); run.node.remove();
    return whole; })()`), "a worker that starts while its lead writes does not cut the lead's reply in two");
  workerRecords.splice(workerRecords.indexOf(second), 1);
  await js("(() => { const v = workerViews.get('second-worker'); v.node.remove(); workerViews.delete('second-worker'); workerRecords.delete('second-worker'); })()");
  const orphan = { ...workerRecords[0], id: "orphan-worker", lead: { ...workerRecords[0].lead, turnId: "unsaved-lead" }, purpose: "Worker whose lead was interrupted", reply: "Preserved orphan result" };
  workerRecords.push(orphan);
  win.webContents.send("worker-event", { worker: orphan });
  await until("document.querySelectorAll('.worker-card').length === 2");
  assert.match(await js("document.querySelector('#thread').textContent"), /Preserved orphan result/);
  await capture("04-conversation");
  // Up and Down with real keys: older messages, then back to the draft, with its files and any edits.
  await js(`(() => { const [turn] = current.turns, list = "\\n\\nAttached files:\\n- C:\\\\a.txt";
    current.turns = [turn, { ...turn, turnId: "h2", prompt: "Second line one\\nline two" + list, files: ["C:\\\\a.txt"] }, { ...turn, turnId: "h3", prompt: "Third" }, { ...turn, turnId: "h4", prompt: "Third" }];
    const p = document.querySelector("#prompt"); p.value = "my draft"; p.focus(); p.setSelectionRange(3, 3); saveDraft(); })()`);
  win.webContents.focus();
  const press = async (keyCode) => { win.webContents.sendInputEvent({ type: "keyDown", keyCode }); win.webContents.sendInputEvent({ type: "keyUp", keyCode }); await new Promise(r => setTimeout(r, 60));
    return js("[document.querySelector('#history').textContent, document.querySelector('#prompt').value, document.querySelector('#files').textContent]"); };
  assert.deepEqual(await press("Down"), ["", "my draft", ""]);
  assert.deepEqual(await press("Up"), ["", "my draft", ""], "In a draft, Up goes to the start of the text first");
  assert.deepEqual(await press("Up"), ["History 3/3", "Third", ""], "A repeated message is one step");
  assert.deepEqual(await press("Up"), ["History 2/3", "Second line one\nline two", "a.txt×"], "Attached files come back as files");
  await capture("04-history");
  await press("Left"); await press("Up");
  assert.equal(await js("document.querySelector('#history').textContent"), "History 2/3", "Up moves the caret inside a message first");
  await press("Up"); // to the start of the first line
  assert.equal((await press("Up"))[0], "History 1/3");
  assert.equal((await press("Up"))[0], "History 1/3", "The oldest message is the end");
  await press("Down"); await press("Down");
  assert.equal(await js("drafts[current.id].text"), "my draft", "Browsing must not replace the saved draft");
  assert.deepEqual(await press("Down"), ["", "my draft", ""]);
  await press("Up");
  await js(`document.querySelector('#prompt').value = ""; document.querySelector('#prompt').dispatchEvent(new Event("input")); endRecall(); current.turns = current.turns.slice(0, 1); 0`);
  // Undo: the reply is marked, its message comes back to an empty box, and Redo takes the link's place.
  const foot = () => js("[...document.querySelectorAll('.turn-foot > button')].map(b => b.textContent)");
  const clickLink = (text) => js(`[...document.querySelectorAll('.turn-foot > button')].find(b => b.textContent === ${JSON.stringify(text)}).click()`);
  assert.deepEqual(await foot(), ["Undo", "Branch chat", "Delegate task…"]);
  undoError = "Nothing was changed, because these files were edited since: a.txt";
  await clickLink("Undo");
  await until("document.querySelector('#notice').textContent.includes('edited since: a.txt')");
  assert.equal(await js("current.turns[0].undone"), undefined);
  undoError = "";
  await clickLink("Undo");
  await until("document.querySelector('.turn .pill').textContent === 'Undone'");
  assert.deepEqual(undos.at(-1), [project, "fixture", "fixture-turn", false]);
  assert.equal(await js("document.querySelector('#prompt').value === current.turns[0].prompt && !document.querySelector('#notice').textContent"), true);
  await js("document.querySelector('.turn').classList.add('shot'); document.querySelector('.turn-foot button').focus()");
  await capture("04-undone");
  await clickLink("Redo");
  await until("document.querySelector('.turn .pill').textContent === 'Done'");
  assert.equal((await foot())[0], "Undo");
  // Another chat was opened, and this one again, while the undo ran: the copy on screen gets the mark too.
  await js("[...document.querySelectorAll('.turn-foot > button')].find(b => b.textContent === 'Undo').click(); current = structuredClone(current); 0");
  await until("current.turns[0].undone > 0 && document.querySelector('.turn .pill').textContent === 'Undone'");
  await clickLink("Redo");
  await until("document.querySelector('.turn .pill').textContent === 'Done'");
  // Branch: a new chat with the text of this one, without its agents' memory, tokens or undo.
  await clickLink("Branch chat");
  await until("document.querySelector('#title').textContent.endsWith('(branch)')");
  await until("document.querySelectorAll('.session').length === 2");
  const [branch] = [...saved].find(([id]) => id !== "fixture"), copy = saved.get(branch);
  assert.deepEqual([copy.sessions, copy.turns.length, copy.turns[0].prompt === saved.get("fixture").turns[0].prompt, "usage" in copy.turns[0], "trees" in copy.turns[0]], [{}, 1, true, false, false]);
  assert.ok(saved.get("fixture").turns[0].usage, "The first chat keeps its own");
  assert.deepEqual(await foot(), ["Branch chat", "Delegate task…"]);
  // Pin and rename, on a chat that is not open.
  const option = async (id, text) => {
    await js(`document.querySelector('.session[data-id="${id}"]').parentElement.querySelector('.icon').click()`);
    await until("document.querySelector('#session-menu').matches(':popover-open')");
    if (text === "Pin") await capture("04-session-menu");
    await js(`[...document.querySelectorAll('#session-menu button')].find(b => b.textContent === ${JSON.stringify(text)}).click()`);
  };
  const before = saved.get("fixture").updated;
  await option("fixture", "Pin");
  await until("document.querySelector('.session').dataset.id === 'fixture' && !!document.querySelector('.session .pin')");
  await option("fixture", "Rename");
  await until("document.activeElement.className === 'rename'");
  await js("renderSidebar(); document.activeElement.value = 'Orbit spacing'");
  await press("Enter");
  await until("document.querySelector('.session-title').textContent === 'Orbit spacing'");
  assert.deepEqual([saved.get("fixture").title, saved.get("fixture").pinned, saved.get("fixture").updated, saved.get("fixture").turns.length], ["Orbit spacing", true, before, 1]);
  await option("fixture", "Rename");
  await js("document.activeElement.value = 'No'");
  await press("Escape");
  assert.equal(await js("document.querySelector('.session-title').textContent"), "Orbit spacing", "Escape keeps the name");
  await option(branch, "Rename");
  await js("document.activeElement.value = 'Second try'; document.activeElement.blur()");
  await until("document.querySelector('#title').textContent === 'Second try'");
  // The composer's menu: "@" files, a slow answer that comes too late, and "/" saved prompts with every agent.
  const type = (text) => js(`(() => { const p = document.querySelector('#prompt'); p.focus(); p.value = ${JSON.stringify(text)}; p.setSelectionRange(p.value.length, p.value.length); p.dispatchEvent(new Event('input')); })()`);
  const options = "[...document.querySelectorAll('#skill-menu .menu-name')].map(e => e.textContent).join()";
  const value = () => js("document.querySelector('#prompt').value");
  await type("look at @read");
  await until(`${options} === 'read me.md,README.md'`);
  await capture("04-files-menu");
  await press("Enter");
  assert.equal(await value(), 'look at @"src/read me.md" ', "A path with a space is quoted");
  await type("@slow"); await type("@readme");
  await until(`${options} === 'README.md'`);
  await new Promise(r => setTimeout(r, 300));
  assert.equal(await js(options), "README.md", "An older answer must not replace a newer one");
  await press("Tab");
  assert.equal(await value(), "@README.md ");
  await type("me@read"); await type("a/b");
  await new Promise(r => setTimeout(r, 60));
  assert.equal(await js("document.querySelector('#skill-menu').hidden"), true, "Addresses and paths open no menu");
  await js("setTarget('codex')");
  await type("please /");
  assert.equal(await js(options), "Saved prompts…");
  await press("Enter");
  assert.equal(await js("document.querySelector('#prompts').open && document.activeElement.id"), "prompt-name");
  const savePrompt = (name, text) => js(`document.querySelector('#prompt-name').value = ${JSON.stringify(name)}; document.querySelector('#prompt-text').value = ${JSON.stringify(text)}; document.querySelector('#prompts-form').requestSubmit(); document.querySelector('#prompts-feedback').textContent`);
  assert.match(await savePrompt("", "x"), /name and a text/);
  assert.match(await savePrompt("/my review", "Find bugs in $x.\nWorst first."), /use \/my-review/);
  assert.match(await savePrompt("My-Review", "x"), /already have/);
  assert.match(await savePrompt("जाँच", "Check the Nepali text."), /Saved/);
  await js("[...document.querySelectorAll('#prompts-list button')].find(b => b.textContent === '/my-review').click()");
  await capture("04-saved-prompts");
  await js("document.querySelector('#prompts-close').click()");
  await until("document.activeElement.id === 'prompt'");
  assert.equal(await value(), "please ");
  await type("please /rev");
  assert.equal(await js(options), "/my-review");
  await press("Enter");
  assert.equal(await value(), "please Find bugs in $x.\nWorst first.");
  await type("/जाँ");
  assert.equal(await js(options), "/जाँच");
  assert.equal(await js("JSON.parse(localStorage.getItem('prompts')).length"), 2);
  await type(""); await js("setTarget('claude')");
  await js("document.querySelector('.session[data-id=\"fixture\"]').click()");
  await until("current.id === 'fixture' && document.querySelectorAll('.worker-card').length === 2");
  saved.delete(branch);
  await js("refreshList(cwd)");
  await js("document.querySelector('.diff').open = true");
  await until("!!document.querySelector('.diff .line-no')");
  assert.equal(await js("new Set([...document.querySelectorAll('.diff tr:not(.hunk) .code')].map(c => { const s = getComputedStyle(c); return [s.fontSize, s.lineHeight, s.textAlign].join(); })).size"), 1, "Added, removed and unchanged lines must share one text style");
  await js("document.querySelector('.diff .line-no').click()");
  assert.equal(await js("!!document.querySelector('.comment-row textarea')"), true);
  for (const view of ["connections", "inbox", "work", "search", "routines", "memory", "usage"]) {
    await js(`location.hash = '#${view}'`);
    await until(`!document.querySelector('#view-${view}').hidden`);
    assert.equal(await js(`document.querySelector('.side-item[aria-current="page"]').dataset.view`), view);
    await capture(`05-${view}`);
  }
  await js("location.hash = '#tasks'; document.querySelector('#new-session').click()");
  await until("!document.querySelector('#view-tasks').hidden");
  for (const [width, height] of [[1440, 960], [1180, 780], [900, 640], [760, 520]]) {
    win.setContentSize(width, height);
    await until(`innerWidth === ${width} && innerHeight === ${height}`);
    await checkBounds();
    await capture(`06-window-${width}`);
    const layout = await js(`(() => {
      const thread = document.querySelector('#thread');
      return { width: innerWidth, available: thread.clientHeight, content: thread.scrollHeight,
        children: [...document.querySelector('#empty').children].map(e => [e.className, Math.round(e.getBoundingClientRect().height)]) };
    })()`);
    assert.ok(layout.content <= layout.available + 1, `A blank session must fit without scrolling: ${JSON.stringify(layout)}`);
  }
  for (const view of ["connections", "inbox", "work", "search", "routines", "memory", "usage"]) {
    await js(`location.hash = '#${view}'`);
    await until(`!document.querySelector('#view-${view}').hidden`);
    assert.equal(await js(`document.querySelector('#view-${view}').scrollWidth <= document.querySelector('#view-${view}').clientWidth`), true, `${view} must fit the minimum desktop window`);
  }
  const connect = (label, command) => js(`(() => { document.querySelector('#agent-label').value = ${JSON.stringify(label)}; document.querySelector('#agent-command').value = ${JSON.stringify(command)};
    document.querySelector('#agent-form').requestSubmit(); })()`);
  await js("location.hash = '#memory'; window.confirm = () => true; 0");
  await until("document.querySelectorAll('.note').length === 2");
  await js("document.querySelector('.note .btn').click()");
  assert.equal(await js("document.activeElement.value"), "Tests need the port 5433 database");
  await capture("05-memory-edit");
  await js("document.querySelector('#memory-list textarea').value = 'refuse'; document.querySelector('#memory-list form').requestSubmit()");
  await until("/holds a key/.test(document.querySelector('#memory-list [role=status]').textContent)");
  await js("document.querySelector('#memory-list input').value = 'Tests need port 5434'; document.querySelector('#memory-list textarea').value = ''; document.querySelector('#memory-list form').requestSubmit()");
  await until("document.querySelector('.note h2')?.textContent === 'Tests need port 5434'");
  await js("document.querySelector('.note .link').click()");
  await until("document.querySelectorAll('.note').length === 1");
  await js("location.hash = '#connections'; 0");
  // Who does what: a rule is added, edited (a model the agent no longer reports stays picked) and deleted.
  const row = () => js("[...document.querySelectorAll('#rule-list li')].map(li => [...li.querySelectorAll('span')].map(s => s.textContent).join(' | '))");
  const save = work => js(`document.querySelector('#rule-work').value = ${JSON.stringify(work)}; document.querySelector('#rule-form').requestSubmit()`);
  await until("document.querySelector('#rule-model').options.length === 2");
  assert.deepEqual(await row(), ["Write and run tests | Codex (ChatGPT) · gone-model"]);
  await js("document.querySelector('#rule-list .link').click()");
  await until("document.querySelector('#rule-model').options.length === 3 && document.querySelector('#rule-status').textContent === ''");
  assert.deepEqual(await js("[document.querySelector('#rule-agent').value, document.querySelector('#rule-model').value, document.querySelector('#rule-save').textContent]"), ["codex", "gone-model", "Save rule"]);
  await js("document.querySelector('#rule-model').value = 'default'; document.querySelector('#rule-model').onchange(); document.querySelector('#rule-effort').value = 'low'");
  await save("Write tests");
  await until("document.querySelector('#rule-save').textContent === 'Add rule'");
  assert.deepEqual(await row(), ["Write tests | Codex (ChatGPT) · default · Low"]);
  await save("Write tests");
  await until("/already a rule/.test(document.querySelector('#rule-status').textContent)");
  await save("Research on the web");
  await until("document.querySelectorAll('#rule-list li').length === 2");
  await until("document.querySelectorAll('#team-list li').length === 3");
  assert.match(await js("document.querySelector('#team-list').textContent"), /final review.*Opus 5\.6.*settled plan.*Sonnet 5\.6 or GPT-6\.2-Sol/s);
  await js("document.querySelector('#team-list li:nth-child(2) button').click()");
  assert.equal(await js("document.querySelector('#rule-work').value"), "Write code and tests from a settled plan");
  await js("document.querySelector('#rule-cancel').click(); document.querySelector('#rule-work').value = ''");
  await js("document.querySelector('.helper-rules').scrollIntoView()");
  assert.ok(await js(`(() => {
    const s = document.querySelector("#rule-model");
    fillOptions(s, [["long", "A model name that is much too long for this field ".repeat(4)]]); s.value = "long";
    const name = s.querySelector("selectedcontent"), ok = name.scrollWidth > name.clientWidth && name.getBoundingClientRect().right <= s.getBoundingClientRect().right - 20;
    return ok; })()`), "a long name ends before the arrow");
  await capture("05-helper-rules");
  await js("document.querySelector('#rule-model').filled = undefined; void fillRuleModels()");
  await js("[...document.querySelectorAll('#rule-list .link')].at(-1).click()");
  await until("document.querySelectorAll('#rule-list li').length === 1");
  // Worker setup: the saved command is shown, changed and cleared.
  await until("document.querySelector('#setup-command').value === 'npm ci' && !document.querySelector('#setup-save').disabled");
  const setup = command => js(`document.querySelector('#setup-command').value = ${JSON.stringify(command)}; document.querySelector('#setup-form').requestSubmit()`);
  await setup("composer install");
  await until("/New workers use it/.test(document.querySelector('#setup-status').textContent)");
  assert.equal(setupCommand, "composer install");
  await js("document.querySelector('#setup-form').scrollIntoView()");
  await capture("05-worker-setup");
  await setup("");
  await until("/No setup runs/.test(document.querySelector('#setup-status').textContent)");
  await js("document.querySelector('#view-connections').scrollTop = 0");
  // One quiet row per agent: only what an agent still needs shows before its row is opened.
  const seen = () => js("[...document.querySelectorAll('.connection-group :is(input, textarea, button)')].filter(e => e.checkVisibility()).map(e => e.id || e.textContent)");
  assert.deepEqual(await seen(), ["Add key"], "Only the agent without a key has something to do");
  await js("[...document.querySelectorAll('.connection > .btn')].at(-1).click()");
  assert.equal(await js("document.activeElement.id"), "key-gemini-GEMINI_API_KEY");
  assert.deepEqual(await seen(), ["key-gemini-GEMINI_API_KEY", "instr-gemini", "check-gemini"], "Save buttons wait for something to save");
  await js("document.activeElement.value = 'abc'; renderConnections()");
  assert.deepEqual(await js("[document.activeElement.id, document.activeElement.value, document.querySelector('#connection-gemini').open]"), ["key-gemini-GEMINI_API_KEY", "abc", true], "A probe's answer must not close the row or drop a typed key");
  await js("document.activeElement.value = ''; caps.codex.error = 'Codex is signed out. Sign in again.'; document.querySelector('#connection-claude > summary').click(); renderConnections()");
  assert.deepEqual(await js("[...document.querySelectorAll('.connection > details[open]')].map(d => d.id)"), ["connection-claude"], "One row is open at a time");
  assert.match(await js("document.querySelector('#connection-codex > summary').textContent"), /Signed out/);
  await capture("05-connections-open");
  await js("caps.codex.error = undefined; document.querySelector('#connection-claude > summary').click(); document.querySelector('#connect-agent').open = true; 0");
  await connect("Goose", "goose acp & calc");
  await until("document.querySelector('#agent-feedback').textContent !== ''");
  assert.equal(tools.length, 4, "A command with shell characters must be refused");
  assert.doesNotMatch(await js("document.querySelector('#agent-feedback').textContent"), /connected/);
  await connect("Goose", "goose acp");
  await until("document.querySelector('#agent-feedback').textContent.includes('Goose is connected')");
  assert.match(await js("document.querySelector('#connection-list').textContent"), /Connected by you\. CrewClip starts goose acp/);
  assert.equal(await js("[...document.querySelector('#agent').options].some(o => o.value === 'goose')"), true);
  await capture("06-connect-agent");
  await js("[...document.querySelectorAll('#connection-list button')].find(b => b.textContent === 'Disconnect').click()");
  await until("!document.querySelector('#connection-list').textContent.includes('Goose')");
  saved.get("fixture").queue = [{ id: "queued", tool: "claude", prompt: "Check the keyboard navigation next.", meta: "Default model" }];
  await js("location.hash = '#tasks'");
  win.webContents.reload();
  await until("!!document.querySelector('.queue-item')");
  await until("[...document.querySelector('#model').options].some(o => o.value === 'default')");
  await js(`document.querySelector('#model').value = 'default'; document.querySelector('#model').dispatchEvent(new Event('change'));
    document.querySelector('#prompt').value = 'A longer task with context.\\n'.repeat(24);
    document.querySelector('#prompt').dispatchEvent(new Event('input'));
    document.querySelector('#notice').textContent = 'This session reached its token budget. Raise the budget to continue working with this agent.'`);
  await checkBounds();
  await capture("07-minimum-window-long-draft");
  assert.match(await js("document.querySelector('#prompt').value"), /A longer task/);
  assert.match(await js("document.querySelector('#notice').textContent"), /token budget/);
  win.webContents.debugger.attach("1.3");
  await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  assert.equal(await js("getComputedStyle(document.querySelector('#welcome-project')).transitionDuration"), "0s");
  win.webContents.debugger.detach();
  assert.deepEqual(await js(`(() => {
    const r = Object.assign(addTurn("claude", "p", "m", false), { session: current });
    addAsk(r, { id: "plan", tool: "ExitPlanMode", input: { plan: "a plan" } }); // an unanswered plan card must not break the turn's end
    addText(r, "# One\\n\\nfirst\\n\\n", true);
    const block = [...r.body.children].at(-1);
    paintStream(block);
    const kept = block.firstChild;
    addText(r, "second\\n\\n\`\`\`\\nx\\n\\ny", true);
    paintStream(block);
    const stable = block.firstChild === kept, fenced = block.querySelectorAll("pre").length;
    addText(r, "\\n\`\`\`\\n", true);
    finish(r, 0);
    return { stable, fenced, ended: r.ended, exact: block.innerHTML === marked.parse(block.item.text) };
  })()`), { stable: true, fenced: 1, ended: true, exact: true });
  assert.deepEqual(await js(`(() => {
    const line = (at) => "\\u001b[2m2026-12-25T09:21:" + at + "Z\\u001b[0m \\u001b[31mERROR\\u001b[0m auth: Failed to refresh token: Please log out and sign in again.\\n";
    const log = tidyLog("  at a\\n  at b\\n  at a\\n" + line("20.25") + line("20.38"));
    const failed = (tool, text) => {
      const r = Object.assign(addTurn(tool, "p", "m"), { session: current });
      addLog(r, text);
      finish(r, 1);
      return [r.pill.textContent, r.log.open, ...[...r.node.querySelector(".reason").childNodes].map(n => n.textContent)];
    };
    return { log, signedOut: failed("codex", line("20.25") + line("20.38")), other: failed("claude", "starting\\nThe model is busy\\n") };
  })()`), { log: "at a\n  at b\n  at a\nERROR auth: Failed to refresh token: Please log out and sign in again.",
    signedOut: ["Failed", false, "Codex (ChatGPT) is signed out.", "Sign in again"], other: ["Failed", false, "The model is busy"] }, "A failed turn says why in one line and keeps its log folded");
  win.setContentSize(1180, 780);
  await until("innerWidth === 1180");
  await capture("08-failed-turns");
  assert.deepEqual(errors, [], "Renderer must not log errors");
  assert.equal(runs, 0);
  console.log(`PASS: light palette and text contrast, normal/reduced motion, onboarding, drafts, attachments, palette, worker controls, saved conversation, diff comments, all views, and four window sizes. Screenshots: ${screenshots}`);
}).then(() => app.exit(0)).catch((err) => { console.error(err); app.exit(1); });
