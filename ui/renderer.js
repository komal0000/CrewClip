const api = window.crewclip;
const $ = (id) => document.getElementById(id);

// Agent replies are markdown. Raw HTML in them is shown as text, and their headings
// are pushed down so the screen keeps a single h1.
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
marked.use({
  gfm: true,
  renderer: { html: ({ text }) => escapeHtml(text) },
  walkTokens: (t) => { if (t.type === "heading") t.depth = Math.min(6, t.depth + 3); },
});

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null));
  return node;
}
const code = (text) => el("code", { textContent: text });

const describe = {
  claude: "Runs use your Claude plan. With an API key, they bill the API instead.",
  codex: "Runs use your ChatGPT plan. With an API key, they bill the API instead.",
  gemini: "Google lets this agent run only with an API key, from Google AI Studio.",
  opencode: "Its free models need no key. A key adds the models of that company. It follows its own permission settings.",
};

let tools = []; // from main: id, label, canLogin, installed, signedIn, hasKey, keys
let target = localStorage.getItem("target") || "claude";
// Project folders in the sidebar. The single folder older versions remembered becomes the first project.
const projects = JSON.parse(localStorage.getItem("projects") || JSON.stringify(localStorage.getItem("cwd") ? [localStorage.getItem("cwd")] : []));
const collapsed = new Set(JSON.parse(localStorage.getItem("collapsed") || "[]"));
const sessionLists = {}; // project -> its saved sessions, newest first: { id, title, updated }
// The open session: { cwd, id, title, updated, sessions (tool -> CLI session id it resumes), turns, saved }.
// A run keeps a reference to its own session, so switching away never sends its turn to the wrong one.
let current = null;
let cwd = ""; // current.cwd, kept apart because probes and caps follow the folder, not the session
const runs = new Map(); // run id -> turn state
let caps = {}; // tool -> what its CLI reports for this account and folder: models, skills, MCP servers
const prefs = JSON.parse(localStorage.getItem("prefs") || "{}"); // tool -> chosen model, effort, mode
// Each project remembers its own agent and pickers; `prefs` and `target` hold the latest choice, for projects without one.
const projectPrefs = JSON.parse(localStorage.getItem("projectPrefs") || "{}"); // project -> { target, [tool]: { model, effort, mode } }
const prefOf = (tool, dir = cwd) => projectPrefs[dir]?.[tool] ?? prefs[tool] ?? {};
const saveProjectPrefs = () => localStorage.setItem("projectPrefs", JSON.stringify(projectPrefs));
const drafts = JSON.parse(localStorage.getItem("drafts") || "{}"); // session id -> { text, files } not sent yet
const saveDrafts = () => localStorage.setItem("drafts", JSON.stringify(drafts));
let files = []; // paths attached to the composer's next send
const pending = new Set(); // runs sent but not yet given an id by main; they count as busy
const workerRecords = new Map();
const workerViews = new Map();
const budgetStoppedWorkers = new Set();
const turnViews = new Map();
const activeWorker = (w) => ["queued", "running", "waiting"].includes(w.status);
const approvalRuns = () => [...live(), ...workerViews.values()];

const clock = (ms) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const live = () => [...runs.values(), ...pending].filter((r) => !r.ended);
const busy = (_tool, s = current) => live().find((r) => r.session === s); // one native turn per visible session
const label = (tool) => tools.find((t) => t.id === tool)?.label ?? tool;
const notice = (msg) => { $("notice").textContent = msg; };
const errText = (err) => String(err.message || err).replace(/^Error invoking remote method '\w+': (Error: )?/, "");
const tokens = (n) => n < 1000 ? String(n) : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`;
const chosen = (select) => select.selectedOptions[0]?.textContent;

function readiness(t) {
  if (!t.installed) return { ok: false, text: "Not installed", cls: "neg" };
  if (t.command) return { ok: true, text: "Connected", cls: "pos" }; // it signs in its own way; a run says so when it hasn't
  if (t.hasKey) return { ok: true, text: "Using API key", cls: "pos" };
  if (t.signedIn) return { ok: true, text: "Signed in", cls: "pos" };
  return { ok: false, text: t.canLogin ? "Not signed in" : "Needs API key", cls: "warn" };
}

/* Agent picker: which agent gets the next prompt; one that isn't set up says why in its own option */

function renderAgentPicker() {
  fill($("agent"), tools.map((t) => {
    const r = readiness(t);
    return [t.id, r.ok ? `${t.label}${caps[t.id]?.account ? ` · ${caps[t.id].account}` : ""}` : `${t.label} · ${r.text}`];
  }), target);
  const ready = tools.filter((t) => readiness(t).ok).length;
  $("agent-status").textContent = ready ? "" : "Set up"; // shown only while no agent can run
}
$("agent").addEventListener("change", () => setTarget($("agent").value));

// Sidebar dots: a session with a run going shows it, and one waiting on an answer says so.
function updateDots() {
  for (const b of document.querySelectorAll(".session")) {
    const rs = approvalRuns().filter((r) => r.session.id === b.dataset.id && r.session.cwd === b.dataset.cwd && (!r.workerId || activeWorker(r.record) || r.asks.size));
    const state = rs.some((r) => r.asks.size) ? "ask" : rs.length ? "busy" : "";
    if (state) b.dataset.state = state; else delete b.dataset.state;
    b.querySelector(".dot").title = state === "ask" ? "Needs your answer" : state ? "Working" : "";
  }
  renderInbox();
}

// `chosen`: the user picked this agent, so the project remembers it (a re-render on window focus isn't a choice).
function setTarget(tool, chosen = true) {
  target = tool;
  if (chosen) localStorage.setItem("target", tool);
  if (chosen && cwd) { (projectPrefs[cwd] ??= {}).target = tool; saveProjectPrefs(); }
  $("agent").value = tool;
  notice("");
  closeMenu();
  renderPickers();
}

/* Capabilities: asked from each CLI per folder. The last answer is cached per agent so the pickers fill at once. */

let openedTimer; // starts the agent of a session that stays open a moment
const capsKey = (tool) => `caps:${tool}`;
const probeGen = {}; // tool -> number of its latest probe; an older probe's answer is dropped

// Each probe starts that agent's whole CLI, so the agent in use goes first and the others follow one at a time. An answer
// stands for 6 hours (30 minutes with an error); after that the next focus asks again, so new models show up by themselves.
const nextAsk = (c) => Date.now() + (c.error ? 30 : 360) * 60_000;
let probing = Promise.resolve();
function probeMissing(force = false) {
  if (!cwd) return;
  const dir = cwd;
  for (const t of tools.filter((x) => x.installed && !caps[x.id]?.loading && !(Date.now() < caps[x.id]?.askAgain)).sort((a, b) => (b.id === target) - (a.id === target))) {
    let cached = null;
    try { cached = JSON.parse(localStorage.getItem(capsKey(t.id))); } catch {}
    caps[t.id] = { ...cached, loading: true };
    const gen = probeGen[t.id] = (probeGen[t.id] ?? 0) + 1;
    const ask = () => gen === probeGen[t.id] && dir === cwd ? api.capabilities(t.id, dir, force === true) : Promise.reject(new Error("The folder changed"));
    const answer = t.id === target || force === true ? ask() : probing.then(ask);
    probing = Promise.allSettled([probing, answer]);
    answer.then((c) => {
      if (gen !== probeGen[t.id]) return;
      if (c.error && c.models.length < 2 && cached?.models?.length > 1) c = { ...cached, error: c.error }; // a failed ask must not empty the picker
      caps[t.id] = { ...c, askAgain: nextAsk(c) };
      localStorage.setItem(capsKey(t.id), JSON.stringify(c));
    }, (err) => {
      if (gen === probeGen[t.id]) caps[t.id] = { ...caps[t.id], loading: false, error: errText(err), askAgain: nextAsk({ error: true }) };
    }).finally(() => { renderPickers(); renderConnections(); renderAgentPicker(); renderTeam(); });
  }
  renderPickers();
  renderConnections();
}

// Models, skills and the account arrive in seconds; MCP status can take much longer.
api.onCapsEarly(({ tool, cwd: dir, caps: c }) => {
  if (dir !== cwd || !caps[tool]?.loading) return;
  caps[tool] = { ...c, mcp: caps[tool].mcp, loading: true }; // keep cached MCP status until the fresh one lands
  renderPickers();
  renderConnections();
});

const effortLabel = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max", ultra: "Ultra" };

// options: [value, text, title?, group?]; options with a group go under an <optgroup> of that name.
function fill(select, options, value) {
  const key = JSON.stringify(options);
  if (select.filled !== key) { select.filled = key; fillOptions(select, options); } // an open list keeps its place when nothing changed
  select.value = options.some(([v]) => v === value) ? value : options[0][0];
  select.title = chosen(select) ?? ""; // a long name is cut short
}
document.addEventListener("change", ({ target: t }) => { if (t.localName === "select") t.title = chosen(t) ?? ""; });
function fillOptions(select, options) {
  const groups = new Map();
  for (const o of options) groups.set(o[3] ?? "", [...(groups.get(o[3] ?? "") ?? []), o]);
  const opt = ([v, text, title]) => el("option", { value: v, textContent: text, title: title ?? "" });
  // The chosen name gets an element of its own, as only then a long one ends in "…" before the arrow.
  select.replaceChildren(el("button", { type: "button" }, el("selectedcontent")), ...[...groups].flatMap(([g, os]) => g ? [el("optgroup", { label: g }, ...os.map(opt))] : os.map(opt)));
}

function renderPickers() {
  const t = tools.find((x) => x.id === target);
  if (!t) return;
  const c = caps[target];
  const p = prefOf(target);
  let models = c?.models?.length ? c.models : [{ value: "", label: "Default model", efforts: [] }];
  // main turns "auto" into Haiku, Sonnet or Opus per message (src/route.ts); each tier keeps its own default effort
  if (target === "claude") models = [{ value: "auto", label: "Auto", description: "Picks Haiku, Sonnet or Opus for each message", efforts: [] }, ...models];
  fill($("model"), models.map((m) => [m.value, m.label, m.description, m.group]), p.model);
  const efforts = (models.find((m) => m.value === $("model").value) ?? models[0]).efforts;
  fill($("effort"), [["", "Default effort"], ...efforts.map((e) => [e, `${effortLabel[e] ?? e} effort`])], p.effort);
  $("effort").parentElement.hidden = !efforts.length;
  fill($("mode"), t.modes, p.mode);
  $("prompt").placeholder = `Ask ${t.label}…  @ for files, / for prompts${!c?.skills?.length || !t.skillPrefix ? "" : t.skillPrefix === "/" ? " and skills" : `, ${t.skillPrefix} for skills`}`;
}

// Save only the picker that changed: the others may be showing a fallback, not the user's choice.
for (const id of ["model", "effort", "mode"]) $(id).addEventListener("change", () => {
  prefs[target] = { ...prefOf(target), [id]: $(id).value };
  if (cwd) (projectPrefs[cwd] ??= {})[target] = prefs[target];
  localStorage.setItem("prefs", JSON.stringify(prefs));
  saveProjectPrefs();
  if (id === "model") renderPickers(); // each model has its own effort levels
});

/* Skill menu: type the agent's prefix (/ for Claude, $ for Codex) to pick one of its skills or commands */

const menu = $("skill-menu");
let menuItems = [], menuIndex = 0, menuStart = 0, menuAsked = 0; // items: { name, insert or open, tag, description }
const sourceTag = { account: "Account", builtin: "Command" };
const prefixOf = () => tools.find((x) => x.id === target)?.skillPrefix;
const savedPrompts = JSON.parse(localStorage.getItem("prompts") ?? "[]"); // { name, text }

const skillItems = (prefix) => (caps[target]?.skills ?? []).map((s) => ({ name: prefix + s.name, insert: `${prefix}${s.name} `, tag: sourceTag[s.source], description: s.description }));
const promptItems = () => savedPrompts.map((p) => ({ name: `/${p.name}`, insert: p.text, tag: "Saved", description: p.text }));
const fileItems = (paths) => paths.map((f) => ({ name: baseName(f), insert: /\s/.test(f) ? `@"${f}" ` : `@${f} `, description: f }));

// What the word at the caret can become: "/" a saved prompt, the agent's own prefix one of its skills, "@" a project file.
async function updateMenu() {
  const ta = $("prompt"), asked = ++menuAsked;
  const before = ta.value.slice(0, ta.selectionStart);
  const m = ta.selectionStart === ta.selectionEnd && before.match(/(?:^|\s)(?:([/$])([\p{L}\p{M}\p{N}_:.-]*)|@([^\s@"]*))$/u);
  if (!m) return closeMenu();
  let items;
  if (m[3] !== undefined) {
    if (!cwd) return closeMenu();
    items = fileItems(await api.findFiles(cwd, m[3]).catch(() => []));
    if (asked !== menuAsked) return; // more was typed, or the menu closed, meanwhile
  } else {
    const q = m[2].toLowerCase();
    const all = [...m[1] === "/" ? promptItems() : [], ...m[1] === prefixOf() ? skillItems(m[1]) : []].filter((x) => x.name.toLowerCase().includes(q));
    items = [...all.filter((x) => x.name.slice(1).toLowerCase().startsWith(q)), ...all.filter((x) => !x.name.slice(1).toLowerCase().startsWith(q))].slice(0, 60);
    if (m[0].trim() === "/") items.push({ name: "Saved prompts…", open: openPrompts, description: "Write, change or delete them" });
  }
  menuItems = items;
  menuStart = before.length - m[0].trimStart().length;
  menuIndex = 0;
  menu.replaceChildren(...menuItems.map((x, i) => el("li", { id: `skill-${i}`, role: "option", className: "menu-item",
    onmousedown: (e) => { e.preventDefault(); pickItem(i); } },
    el("span", { className: "menu-name", textContent: x.name }),
    el("span", {}, x.tag ? el("span", { className: "pill neutral", textContent: x.tag }) : null),
    el("span", { className: "menu-desc", textContent: x.description, title: x.description }))));
  menu.hidden = !menuItems.length;
  highlight();
}

// Marks a listbox's active option for the input that drives it (the skill menu, the palette) and keeps it in view.
function markActive(list, input, idPrefix, index) {
  [...list.children].forEach((li, i) => li.setAttribute("aria-selected", String(i === index)));
  if (list.hidden || !list.children.length) return input.removeAttribute("aria-activedescendant");
  input.setAttribute("aria-activedescendant", `${idPrefix}-${index}`);
  list.children[index].scrollIntoView({ block: "nearest" });
}
const step = (i, n, key) => (i + (key === "ArrowDown" ? 1 : n - 1)) % n; // ArrowDown/ArrowUp, wrapping

const highlight = () => markActive(menu, $("prompt"), "skill", menuIndex);

function closeMenu() { menuAsked++; menuItems = []; menu.hidden = true; menu.replaceChildren(); highlight(); }

function pickItem(i) {
  const ta = $("prompt"), { insert = "", open } = menuItems[i];
  ta.setRangeText(insert, menuStart, ta.selectionStart, "end");
  saveDraft(); // setRangeText fires no input event
  closeMenu();
  open ? open() : ta.focus();
}

$("prompt").addEventListener("input", updateMenu);
$("prompt").addEventListener("click", updateMenu); // the caret moved, so the token under it changed
$("prompt").addEventListener("keyup", (e) => { if (/^(ArrowLeft|ArrowRight|Home|End)$/.test(e.key)) updateMenu(); });
$("prompt").addEventListener("blur", closeMenu);

/* Projects and sessions (sidebar). A session is saved once it has its first task; until then it is only in memory. */

const baseName = (p) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
const saveProjects = () => {
  api.routinePolicy({ projects, budget: (Number(localStorage.getItem("budget")) || 0) * 1000 }).catch(err => notice(errText(err)));
  localStorage.setItem("projects", JSON.stringify(projects));
  localStorage.setItem("collapsed", JSON.stringify([...collapsed]));
};
const iconBtn = (text, title, onclick) => el("button", { type: "button", className: "icon", textContent: text, title, ariaLabel: title, onclick });

const pinIcon = '<svg viewBox="0 0 24 24" width="13" height="13"><path d="M9 4h6l-1 6 4 4H6l4-4-1-6zM12 14v6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function renderSidebar() {
  if ($("projects").querySelector("input")) return updateDots(); // a name is being typed; the list is drawn when it is done
  if ($("session-menu").matches(":popover-open")) $("session-menu").hidePopover(); // its button goes away
  $("projects").replaceChildren(...projects.map((p) => {
    const name = baseName(p), open = !collapsed.has(p);
    const unsaved = current && !current.saved && current.cwd === p ? [current] : [];
    const list = [...unsaved, ...(sessionLists[p] ?? []).toSorted((a, b) => !!b.pinned - !!a.pinned)];
    return el("section", { className: "project" },
      el("div", { className: "project-row" },
        el("button", { type: "button", className: "project-name", textContent: name, title: p, ariaExpanded: String(open),
          onclick: () => { open ? collapsed.add(p) : collapsed.delete(p); saveProjects(); renderSidebar(); } }),
        iconBtn("+", `New session in ${name}`, () => newSession(p)),
        iconBtn("×", `Remove ${name} from the list (its sessions stay saved and come back if you add it again)`, () => removeProject(p))),
      open ? el("ul", { className: "sessions" }, ...list.map((s) => {
        const b = el("button", { type: "button", className: "session", title: s.title, onclick: () => openSession(p, s.id) },
          el("span", { className: "dot", ariaHidden: "true" }), el("span", { className: "session-title", textContent: s.title }),
          s.pinned ? el("span", { className: "pin", role: "img", ariaLabel: "Pinned", innerHTML: pinIcon }) : null);
        b.dataset.id = s.id;
        b.dataset.cwd = p;
        if (s.id === current?.id && p === current.cwd) b.setAttribute("aria-current", "true");
        const more = iconBtn("⋯", `Options for "${s.title}"`, () => fillSessionMenu(p, s)); // runs before the click opens it
        more.popoverTargetElement = $("session-menu");
        return el("li", {}, b, s.saved === false ? null : more);
      })) : null);
  }));
  updateDots();
}

async function refreshList(p) {
  try { sessionLists[p] = await api.listSessions(p); } catch (err) { notice(`Could not read sessions: ${errText(err)}`); }
  renderSidebar();
}

function showHeader() {
  $("title").textContent = current ? current.title : projects.length ? "Choose a session" : "CrewClip";
  $("project-path").textContent = cwd && baseName(cwd);
  $("project-path").title = cwd;
  $("export").hidden = !current?.turns.length;
}

// Main starts no agent in a folder the user has not trusted, or whose commands changed since. It asks then, and again when a refused project is opened.
const untrusted = new Set(), trustAsks = {}; // trustAsks: folder -> the question on screen
async function askTrust(dir, opened) {
  const refused = untrusted.has(dir);
  const ok = await (trustAsks[dir] ??= api.trust(dir).catch(() => false).finally(() => delete trustAsks[dir]));
  ok === false ? untrusted.add(dir) : untrusted.delete(dir);
  if (dir !== cwd) return;
  if (ok === false) notice(refusal(current, target));
  if (!opened && refused === untrusted.has(dir)) return;
  caps = {}; // what agents said before the answer came from outside this folder
  probeMissing(); // skills and MCP servers can be per project
}

// An agent, or the user outside CrewClip, may have changed them.
const recheckTrust = async (dir) => { if (dir && !untrusted.has(dir)) await askTrust(dir); };

function setCurrent(s) {
  current = s;
  if (s.cwd !== cwd) {
    cwd = s.cwd;
    caps = {};
    const t = projectPrefs[cwd]?.target;
    if (t && t !== target && tools.some((x) => x.id === t)) setTarget(t);
    askTrust(cwd, true);
  } else if (untrusted.has(cwd)) askTrust(cwd);
  endRecall();
  $("prompt").value = drafts[s.id]?.text ?? "";
  setFiles(drafts[s.id]?.files ?? []);
  localStorage.setItem("open", JSON.stringify({ cwd: s.cwd, id: s.id }));
  if (location.hash !== "#tasks") location.hash = "#tasks";
  notice("");
  showHeader();
  showThread();
  renderSidebar();
}

const blankSession = (p) => ({ cwd: p, id: crypto.randomUUID(), title: "New session", updated: Date.now(), sessions: {}, turns: [], saved: false });
const newSession = (p) => setCurrent(blankSession(p));

async function openSession(p, id) {
  if (current?.id === id && current.cwd === p) return setCurrent(current); // e.g. the unsaved "New session" row, which has no file yet
  // A session with a run going is reused as is, so the run's turn lands in the object on screen.
  const running = live().find((r) => r.session.id === id && r.session.cwd === p)?.session;
  const saved = running ? null : await api.loadThread(p, id);
  if (!running && !saved) { notice("That session could not be read."); return refreshList(p); }
  setCurrent(running ?? { cwd: p, id, ...saved, saved: true });
}

// Writes a session to disk; the first save is what puts a new session in the sidebar.
function saveSession(s) {
  s.updated = Date.now();
  s.saved = true;
  return writeSession(s);
}
function writeSession({ cwd, id, title, updated, sessions, turns, queue, pinned }) {
  return api.saveThread(cwd, id, { title, updated, sessions, turns, queue, pinned })
    .then(() => refreshList(cwd), (err) => notice(`Could not save this session: ${errText(err)}`));
}

function fillSessionMenu(p, s) {
  const item = (text, run) => btn(text, () => { $("session-menu").hidePopover(); run(); }, "side-item");
  $("session-menu").replaceChildren(item(s.pinned ? "Unpin" : "Pin", () => editSession(p, s.id, { pinned: !s.pinned })),
    item("Rename", () => renameSession(p, s)), item("Delete…", () => deleteSession(p, s)));
}

// Changes a session's title or pin. It keeps its place in the list, as nothing was said in it.
async function editSession(p, id, change) {
  const open = [current, ...live().map((r) => r.session)].find((s) => s?.id === id && s.cwd === p);
  const s = open ?? await api.loadThread(p, id);
  if (!s) { notice("That session could not be read."); return refreshList(p); }
  Object.assign(s, change);
  if (s === current) showHeader();
  return writeSession({ ...s, cwd: p, id });
}

function renameSession(p, s) {
  const row = [...document.querySelectorAll(".session")].find((b) => b.dataset.id === s.id && b.dataset.cwd === p);
  const input = el("input", { className: "rename", value: s.title, maxLength: 200, ariaLabel: "Session name" });
  let done = false;
  const end = (save) => {
    if (done) return; // taking the field away blurs it
    done = true;
    const title = input.value.trim();
    input.remove();
    renderSidebar();
    if (save && title && title !== s.title) editSession(p, s.id, { title });
  };
  input.onkeydown = (e) => { if (!e.isComposing && (e.key === "Enter" || e.key === "Escape")) end(e.key === "Enter"); };
  input.onblur = () => end(true);
  row.replaceWith(input);
  input.select();
}

// A copy of the chat up to this turn, to try another way. Its agents get the chat as text, since their own memory of it
// belongs to the first chat, and so do the tokens it used and its undo.
function branchChat(run) {
  const s = run.session, end = s.turns.findIndex((t) => t.turnId === run.turnId) + 1;
  const turns = structuredClone(s.turns.slice(0, end)).map(({ usage, workers, trees, ...t }) => t);
  const branch = { ...blankSession(s.cwd), title: `${s.title.replace(/ \(branch\)$/, "")} (branch)`, turns };
  setCurrent(branch);
  saveSession(branch);
  $("prompt").focus();
}

async function addProject() {
  const picked = await api.pickFolder();
  if (!picked) return;
  if (!projects.includes(picked)) projects.unshift(picked);
  collapsed.delete(picked);
  saveProjects();
  await refreshList(picked);
  const latest = sessionLists[picked]?.[0];
  latest ? openSession(picked, latest.id) : newSession(picked);
}

async function removeProject(p) {
  const work = await api.workList([p]).catch(err => { notice(errText(err)); return null; });
  if (!work) return;
  if (live().some((r) => r.session.cwd === p) || work.tasks.some(t => ["accepted", "running"].includes(t.status)) || work.workers.some(w => activeWorker(w))) return notice("Stop the running tasks and workers in that project first.");
  projects.splice(projects.indexOf(p), 1);
  saveProjects();
  if (current?.cwd === p) { current = null; cwd = ""; showHeader(); showThread(); }
  renderSidebar();
}

async function deleteSession(p, s) {
  if (live().some((r) => r.session.id === s.id)) return notice("Stop that session's running task first.");
  if (!confirm(`Delete "${s.title}"? Its CrewClip history is removed; each agent's own session files are kept.`)) return;
  try { await api.saveThread(p, s.id, null); }
  catch (err) { return notice(errText(err)); }
  delete drafts[s.id];
  saveDrafts();
  await refreshList(p);
  if (current?.id === s.id) newSession(p);
}

$("add-project").onclick = addProject;
$("welcome-project").onclick = addProject;
$("new-session").onclick = () => current ? newSession(current.cwd) : projects[0] ? newSession(projects[0]) : addProject();

for (const starter of document.querySelectorAll("[data-prompt]")) starter.onclick = () => {
  const prompt = $("prompt");
  prompt.value = [prompt.value, starter.dataset.prompt].filter(Boolean).join("\n\n");
  saveDraft();
  prompt.focus();
};

// Re-render the open session's saved turns as finished ones, then put back the runs still going in it.
function showThread() {
  turnViews.clear();
  lazyReplies.disconnect();
  $("thread").replaceChildren($("empty"));
  $("empty").hidden = !!current?.turns.length;
  $("welcome-title").textContent = current ? `What should we do in ${baseName(cwd)}?` : "Open a project to start";
  $("welcome-description").textContent = current ? "Pick a start, or type your own task below." : "Your agents work inside one folder on this computer.";
  $("welcome-setup").hidden = !!current;
  $("starters").hidden = !current;
  for (const [n, t] of (current?.turns ?? []).entries()) {
    const run = addTurn(t.tool, t.prompt, t.meta);
    if (t.wake) asWake(run);
    for (const item of t.items) "text" in item ? addText(run, item.text, false, n < current.turns.length - 10) : addActivity(run, item);
    Object.assign(run, { turnId: t.turnId, usage: t.usage, workers: t.workers, stopped: t.stopped, session: current, started: t.at, settings: t.settings, files: t.files, trees: t.trees, undone: t.undone, routed: t.routed });
    if (t.routed) showRoute(run);
    if (run.turnId) turnViews.set(run.turnId, run);
    if (t.diff) addDiff(run, t.diff);
    if (t.handoff) addHandoff(run, t.handoff);
    finish(run, t.exitCode, t.ms);
    if (t.interrupted && !t.undone) { run.pill.textContent = "Interrupted · review before retry"; run.foot.before(el("p", { className: "muted", textContent: "Work may already have changed files. Retry explicitly when ready; CrewClip does not replay interrupted work." })); }
  }
  for (const r of live()) if (r.session === current) { thread.append(r.node); $("empty").hidden = true; }
  for (const w of workerRecords.values()) renderWorker(w);
  let opened; // where the view was put; it follows what loads later until the user scrolls
  const follow = () => { if (opened !== undefined && Math.abs(thread.scrollTop - opened) < 2) { scrollDown(); opened = thread.scrollTop; } };
  if (current) {
    const session = current;
    api.listTasks([session.cwd]).then(tasks => {
      let recovered = false;
      for (const t of tasks.filter(t => t.req.threadId === session.id)) {
        if (live().some(r => r.session.id === session.id && r.session.cwd === session.cwd && r.turnId === t.req.turnId)) continue;
        if (t.runId !== undefined) {
          const run = Object.assign(addTurn(t.req.tool, t.req.prompt, t.turn.meta, false),
            { id: t.runId, turnId: t.req.turnId, session, started: t.turn.at, settings: t.turn.settings, files: t.req.files, usage: t.turn.usage, routed: t.turn.routed, sequence: t.sequence });
          if (run.routed) showRoute(run);
          if (t.turn.wake) asWake(run);
          for (const item of t.turn.items) "text" in item ? addText(run, item.text) : addActivity(run, item);
          if (t.turn.handoff) addHandoff(run, t.turn.handoff);
          if (t.nativeSession) session.sessions[t.req.tool] = t.nativeSession;
          for (const permission of t.permissions ?? []) addAsk(run, permission);
          run.stop.onclick = () => stopRun(run); runs.set(t.runId, run); turnViews.set(run.turnId, run);
          if (current === session) { thread.append(run.node); $("empty").hidden = true; }
          for (const event of early.get(t.runId) ?? []) if ((event.sequence ?? Infinity) > t.sequence) onRunEvent(event);
          early.delete(t.runId);
        } else if (!["accepted", "running"].includes(t.status) && !session.turns.some(u => u.turnId === t.turn.turnId)) {
          session.turns.push(t.turn); recovered = true;
        }
      }
      if (recovered && current === session) showThread(); else if (current === session) follow();
      updateDots();
    }).catch(err => notice(errText(err)));
    session.workersLoaded = false;
    clearTimeout(openedTimer);
    api.listWorkers(session.cwd, session.id).then(workers => {
      session.workersLoaded = true;
      if (session === current) openedTimer = setTimeout(() => session === current && prewarm(true), 1000); // not for sessions only clicked past
      for (const w of workers) receiveWorker(w, undefined, session);
      if (session === current) { showUsage(); follow(); }
    }).catch(err => { session.workersLoaded = true; if (session === current) notice(errText(err)); });
  }
  showUsage();
  renderQueue();
  if ($("empty").hidden) scrollDown(); else thread.scrollTop = 0;
  opened = thread.scrollTop;
}

const turnRecord = ({ turnId, tool, prompt, meta, items, usage, workers, diff, exitCode, stopped, ms, started, settings, files, handoff, trees, undone, wake, routed }) =>
  ({ turnId, tool, prompt, meta, items, usage, workers, diff, exitCode, stopped, ms, at: started, settings, files, handoff, trees, undone, wake, routed });
const showRoute = (run) => { run.node.querySelector(".turn-meta").textContent = `${run.meta} · ${run.routed.why}`; };
function addHandoff(run, text) {
  run.handoff = text;
  run.foot.append(el("details", { className: "log" }, el("summary", { textContent: "Context shared with this agent" }), el("pre", { textContent: text })));
}
const inOut = (u) => `${tokens(u.input)} in · ${tokens(u.output)} out`;
const turnStatus = (exitCode, stopped) => exitCode === 0 ? ["pos", "Done"] : stopped ? ["neutral", "Stopped"] : ["neg", `Failed · exit ${exitCode}`];

/* Usage and budget: tokens per agent and model in the open session, the lead's and its workers'. A budget stops the session's
   runs once crossed and refuses new sends. Usage arrives as each run (or worker) ends, so a single long turn can
   overshoot before it is counted. */

const budget = () => (Number(localStorage.getItem("budget")) || 0) * 1000;
const sessionRuns = (s) => [...s.turns, ...live().filter((r) => r.session === s)];

const modelName = (agent, model) => `${label(agent)}${model && model !== "auto" ? ` · ${model}` : ""}`;
function usageByModel(s) {
  const by = {};
  const add = (agent, u, model) => { if (!u) return; const b = by[modelName(agent, model)] ??= { input: 0, output: 0 }; b.input += u.input; b.output += u.output; };
  for (const t of sessionRuns(s)) {
    add(t.tool, t.usage, t.routed?.model ?? t.settings?.model);
    for (const [agent, u] of Object.entries(t.workers ?? {})) add(agent, u);
  }
  for (const w of workerRecords.values()) if (w.lead.cwd === s.cwd && w.lead.threadId === s.id) add(w.agent, w.usage, w.model);
  return by;
}
const sessionTokens = (s) => Object.values(usageByModel(s)).reduce((n, u) => n + u.input + u.output, 0);
const overBudget = (s) => budget() > 0 && sessionTokens(s) >= budget();
const remainingBudget = (s) => budget() ? Math.max(0, budget() - sessionTokens(s)) : undefined;

function receiveWorker(w, event, session) {
  if (event?.replyAdded) w.reply = ((workerRecords.get(w.id)?.reply ?? "") + event.replyAdded).slice(-64 * 1024);
  workerRecords.set(w.id, w);
  if (!activeWorker(w)) budgetStoppedWorkers.delete(w.id);
  const stick = nearBottom(); // before the card grows
  renderWorker(w, event, session);
  const s = session ?? workerViews.get(w.id)?.session;
  if (stick && event && s === current) scrollDown();
  if (s) enforceBudget(s);
  if (s === current) showUsage();
  updateDots();
}
api.onWorkerEvent(({ worker, event }) => receiveWorker(worker, event));

function renderWorker(w, event, knownSession) {
  const parent = turnViews.get(w.lead.turnId) ?? [...runs.values(), ...pending].find(r => r.turnId === w.lead.turnId);
  let view = workerViews.get(w.id);
  const session = knownSession ?? (current?.cwd === w.lead.cwd && current?.id === w.lead.threadId ? current : view?.session ?? parent?.session);
  if (!session) return;
  if (!view) {
    const status = el("span", { className: "pill neutral worker-status", ariaLive: "polite" });
    const usage = el("span", { className: "muted" });
    const stop = btn("Stop worker", async () => {
      stop.disabled = true;
      try { await api.workerAction(w.lead.cwd, w.lead.threadId, w.id, "stop"); }
      catch (err) { notice(errText(err)); stop.disabled = false; }
    }, "link worker-stop");
    const output = el("div", { className: "worker-output reply" }), error = el("p", { className: "worker-error", hidden: true });
    const activity = activityGroup();
    const body = el("div");
    const input = el("textarea", { id: `followup-${w.id}`, rows: 1, ariaLabel: "Follow-up to this worker", placeholder: "Ask this worker to go on or to fix something" });
    const send = btn("Send follow-up", undefined, "btn"); send.type = "submit";
    const form = el("form", { className: "worker-followup" }, input, send);
    form.onsubmit = async e => {
      e.preventDefault();
      if (!input.value.trim()) return input.focus();
      const why = refusal(view.session, w.agent);
      if (why) return notice(why);
      send.disabled = true;
      const prompt = input.value;
      try {
        const messageId = input.dataset.messageId ||= crypto.randomUUID();
        await api.workerAction(w.lead.cwd, w.lead.threadId, w.id, "send", prompt, remainingBudget(view.session), messageId);
        delete input.dataset.messageId;
        if (input.value === prompt) input.value = "";
      } catch (err) { notice(errText(err)); send.disabled = false; }
    };
    input.oninput = () => { delete input.dataset.messageId; };
    const title = el("strong");
    const node = el("section", { className: "worker-card", ariaLabel: "Delegated worker" },
      el("div", { className: "panel-row" }, title, status, usage, stop),
      w.reason ? el("p", { className: "muted", textContent: `Why: ${w.reason}` }) : null,
      w.purpose.length <= 160 ? el("p", { className: "muted", textContent: w.purpose })
        : el("details", { className: "log" }, el("summary", { textContent: `${w.purpose.slice(0, 140).replace(/\s+/g, " ").trim()}…` }), el("pre", { textContent: w.purpose })),
      w.context ? el("details", { className: "log" }, el("summary", { textContent: "Worker context" }), el("pre", { textContent: w.context })) : null,
      activity, output, error, body, el("details", { className: "log" }, el("summary", { textContent: "Follow up" }), form));
    view = { workerId: w.id, id: w.id, tool: w.agent, session, node, body, title, status, usage, stop, output, error, activity, input, send, asks: new Map(), record: w };
    workerViews.set(w.id, view);
  }
  view.record = w; view.session = session;
  const roleTitle = { implementer: "General task", scout: "Scout", reviewer: "Reviewer" }[w.role];
  view.title.textContent = `${label(w.agent)} · ${w.model || "Provider default"}${w.effort ? ` · ${w.effort}` : ""}${roleTitle ? ` · ${roleTitle}` : ""}${w.read_only ? " · read-only/plan" : ""}`;
  view.title.title = w.worktreeInfo ? `Worktree: ${w.worktreeInfo.cwd}\nBranch: ${w.worktreeInfo.branch}` : w.cwd;
  const statusText = `${w.status}${w.pendingInputs?.length ? ` · ${w.pendingInputs.length} queued` : ""}`;
  if (view.status.textContent !== statusText) view.status.textContent = statusText;
  view.status.className = `pill worker-status ${w.status === "done" ? "pos" : w.status === "error" ? "neg" : w.status === "waiting" ? "warn" : "neutral"}`;
  view.usage.textContent = w.usage ? inOut(w.usage) : "";
  if (activeWorker(w)) view.output.textContent = view.shown = w.reply;
  else if (view.shown !== w.reply || !view.parsed) { view.shown = w.reply; view.output.innerHTML = marked.parse(w.reply); }
  view.parsed = !activeWorker(w);
  view.output.classList.toggle("writing", !view.parsed);
  view.error.textContent = w.status === "done" ? "" : w.error ?? "";
  view.error.hidden = !view.error.textContent;
  view.stop.hidden = !activeWorker(w); view.stop.disabled = false;
  view.send.disabled = false; view.input.disabled = false;
  view.send.textContent = activeWorker(w) ? "Queue follow-up" : w.status === "interrupted" ? "Resume with follow-up" : "Send follow-up";
  for (const a of event?.activity ?? []) {
    addToGroup(view.activity, a);
    if (view.activity.list.children.length > 30) view.activity.list.firstChild.remove();
  }
  for (const p of [...(w.permissions ?? []), ...(event?.permission ? [event.permission] : [])]) if (!view.asks.has(p.id))
    addAsk(view, { ...p, canAlways: !!p.suggestions?.length });
  if (event?.cancel) settleAsk(view, event.cancel, "Resolved");
  if (!activeWorker(w)) for (const id of [...view.asks.keys()]) settleAsk(view, id, "No longer waiting");
  if (parent?.session?.id === session.id && parent.session.cwd === session.cwd) {
    // Put in place once, or it would jump and lose the focus. The lead's own words go on below it, and its final answer stays last.
    // A card after a reply that is still being written would cut that reply in two.
    if (view.node.parentElement !== parent.body) {
      const last = parent.body.lastElementChild;
      if (last?.classList.contains("reply") && (parent.ended || last.streaming)) last.before(view.node); else parent.body.append(view.node);
    }
  } else if (session === current && view.node.parentElement !== thread) {
    view.node.setAttribute("aria-label", "Worker from an unfinished lead turn");
    thread.append(view.node); $("empty").hidden = true;
  }
}

function showUsage() {
  const by = current ? Object.entries(usageByModel(current)) : [];
  $("usage").textContent = `${tokens(by.reduce((n, [, u]) => n + u.input + u.output, 0))}${budget() ? ` of ${tokens(budget())}` : ""} tokens`;
  $("usage-detail").replaceChildren(...by.map(([name, u]) => el("li", {}, name, el("span", { className: "muted", textContent: inOut(u) }))));
  $("usage").classList.toggle("over", !!current && overBudget(current));
}

$("budget").value = localStorage.getItem("budget") ?? "";
$("budget").addEventListener("change", () => {
  const k = Math.max(0, Math.floor(Number($("budget").value) || 0));
  $("budget").value = k || "";
  if (k) localStorage.setItem("budget", String(k)); else localStorage.removeItem("budget");
  api.routinePolicy({ projects, budget: k * 1000 }).catch(err => notice(errText(err)));
  showUsage();
  if (current) enforceBudget(current);
});

function stopRun(run) {
  if (run.stopped || run.ended) return;
  run.stopped = true;
  run.stop.disabled = true;
  run.stop.textContent = "Stopping";
  api.stop(run.id);
}

function enforceBudget(s) {
  if (!overBudget(s)) return;
  const going = live().filter((r) => r.session === s && !r.stopped);
  for (const w of workerRecords.values()) if (w.lead.cwd === s.cwd && w.lead.threadId === s.id && activeWorker(w) && !budgetStoppedWorkers.has(w.id)) {
    budgetStoppedWorkers.add(w.id);
    api.workerAction(s.cwd, s.id, w.id, "stop").catch(err => notice(errText(err)));
  }
  for (const r of going) { r.overBudget = true; stopRun(r); } // a stop the user didn't press, so it still notifies
  if (going.length && s === current) notice(`Stopped: this session reached its budget of ${tokens(budget())} tokens.`);
}

/* Changes: what a turn did to the project folder, file by file. A line's number opens a comment on it, and the
   comments go back to the same agent as one follow-up. */

function parseDiff(text) {
  const files = [];
  let f, oldNo = 0, newNo = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) { // a path git had to quote keeps its quotes, but still starts its own file
      files.push(f = { path: line.match(/^diff --git a\/(.+) b\/(.+)$/)?.[2] ?? line.slice(11), lines: [], adds: 0, dels: 0, inHunk: false });
      continue;
    }
    if (!f) continue;
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) { [oldNo, newNo] = [Number(hunk[1]), Number(hunk[2])]; f.inHunk = true; f.lines.push({ kind: "@", text: line }); continue; }
    if (!f.inHunk) { if (line.startsWith("Binary files ")) f.lines.push({ kind: "@", text: "Binary file changed" }); continue; }
    const kind = line[0], code = line.slice(1);
    if (kind === "+") { f.lines.push({ kind, code, no: newNo++ }); f.adds++; }
    else if (kind === "-") { f.lines.push({ kind, code, no: oldNo++ }); f.dels++; }
    else if (kind === " ") { f.lines.push({ kind, code, no: newNo++ }); oldNo++; }
  }
  return files;
}

function addDiff(run, diff) {
  run.diff = diff;
  run.comments = [];
  const files = parseDiff(diff);
  const sum = (k) => files.reduce((n, f) => n + f[k], 0);
  const send = btn("", () => sendComments(run), "btn primary");
  const footer = el("div", { className: "panel-row", hidden: true }, send);
  const box = el("details", { className: "diff" },
    el("summary", { textContent: `Changes · ${files.length} ${files.length === 1 ? "file" : "files"} · +${sum("adds")} −${sum("dels")}` }));
  const refresh = () => {
    footer.hidden = !run.comments.length;
    send.textContent = `Send ${run.comments.length} ${run.comments.length === 1 ? "comment" : "comments"} to ${label(run.tool)}`;
  };
  // Built on first open: a large diff is thousands of rows nobody may look at.
  box.addEventListener("toggle", () => {
    if (!box.open || box.dataset.built) return;
    box.dataset.built = "1";
    box.append(...files.map((f) => el("section", { className: "diff-file" },
      el("p", { className: "diff-path" }, el("code", { textContent: f.path }), el("span", { className: "muted", textContent: `+${f.adds} −${f.dels}` })),
      el("table", {}, el("tbody", {}, ...f.lines.map((l) => {
        if (l.kind === "@") return el("tr", { className: "hunk" }, el("td", { colSpan: 3, textContent: l.text }));
        const row = el("tr", { className: { "+": "add", "-": "del", " ": "ctx" }[l.kind] },
          el("td", {}, btn(String(l.no), () => openComment(row, f.path, l), "line-no")),
          el("td", { className: "sign", textContent: l.kind === " " ? "" : l.kind }),
          el("td", { className: "code", textContent: l.code }));
        return row;
      }))))), footer);
  });
  function openComment(row, file, l) {
    if (row.nextElementSibling?.classList.contains("comment-row")) return row.nextElementSibling.querySelector("textarea")?.focus();
    const input = el("textarea", { rows: 2, placeholder: `Comment on ${file}:${l.no}` });
    const editor = el("tr", { className: "comment-row" }, el("td", { colSpan: 3 }, input, el("div", { className: "panel-row" },
      btn("Add comment", () => {
        if (!input.value.trim()) return input.focus();
        const c = { file, no: l.no, removed: l.kind === "-", code: l.code, text: input.value.trim() };
        run.comments.push(c);
        editor.firstChild.replaceChildren(el("p", { className: "comment" }, el("span", { textContent: c.text }),
          iconBtn("×", "Remove this comment", () => { run.comments.splice(run.comments.indexOf(c), 1); editor.remove(); refresh(); })));
        refresh();
      }, "btn"),
      btn("Cancel", () => editor.remove(), "link"))));
    row.after(editor);
    input.focus();
  }
  run.commentsSent = () => { run.comments = []; box.querySelectorAll(".comment-row").forEach((r) => r.remove()); refresh(); };
  run.foot.before(box);
}

// The comments go to the agent that made the changes, through the composer, so the usual checks (busy, budget,
// readiness) apply and its conversation continues. A refused send leaves the text in the composer.
function sendComments(run) {
  if (run.session !== current) return;
  const lines = run.comments.map((c) => `${c.file}:${c.no}${c.removed ? " (removed line)" : ""}\n> ${c.code.trim()}\n${c.text}`);
  setTarget(run.tool);
  endRecall();
  $("prompt").value = `Review comments on the changes you made:\n\n${lines.join("\n\n")}`;
  $("composer").requestSubmit();
  if (!$("prompt").value) run.commentsSent(); // otherwise not sent, and the notice says why
  else saveDraft(); // kept with the session, like typed text
}

/* Thread */

const thread = $("thread");
const nearBottom = () => thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80;
const scrollDown = () => { thread.scrollTop = thread.scrollHeight; };

// `shown` is false for a turn started in a session that isn't on screen (a queued follow-up, a routine).
function addTurn(tool, prompt, meta, shown = true) {
  const pill = el("span", { className: "pill neutral" }, el("span", { className: "pulse" }), "Working");
  const time = el("span", { className: "turn-time", textContent: "0:00" });
  const stop = el("button", { type: "button", className: "link", textContent: "Stop" });
  const body = el("div", { className: "turn-body" });
  const logPre = el("pre");
  const log = el("details", { className: "log", hidden: true }, el("summary", { textContent: "Log" }), logPre);
  const head = el("header", { className: "turn-head" }, el("span", { className: "turn-agent", textContent: label(tool) }),
    el("span", { className: "turn-meta", textContent: meta }), pill, time, stop);
  const foot = el("footer", { className: "turn-foot" }, log); // extras: they show when the turn is pointed at
  const node = el("article", { className: "turn" }, el("p", { className: "prompt", textContent: prompt }), head, body, foot);
  if (shown) { $("empty").hidden = true; thread.append(node); scrollDown(); }
  const run = { turnId: crypto.randomUUID(), tool, prompt, meta, items: [], started: Date.now(), ended: false, stopped: false, last: "", node, head, foot, pill, time, stop, body, log, logPre, logRaw: "", asks: new Map() };
  log.ontoggle = () => paintLog(run);
  return run;
}

// Claude began this turn by itself, when background work ended. What it reported stands above the reply, not as a message of the user.
function asWake(run) { run.wake = true; run.node.querySelector(".prompt").classList.add("wake"); }

/* Permission requests: the CLI holds the tool call until one of these is answered */

const btn = (text, onclick, cls = "btn") => el("button", { type: "button", className: cls, textContent: text, onclick });

const asker = (run, p) => p.agent ? `${label(p.agent)} (worker)` : label(run.tool); // a delegated worker asks under its lead's turn

function addAsk(run, p) {
  const card = askCard(run, p);
  run.asks.set(p.id, { p, card });
  run.body.append(card);
  notifyUser(run, `${asker(run, p)} needs you`);
}

// The card for one request. The inbox builds its own copy of it; answering either one settles both.
function askCard(run, p) {
  const who = asker(run, p);
  const card = el("div", { className: "ask" });
  const answer = (behavior, answers, done) => {
    settleAsk(run, p.id, done);
    (run.workerId ? api.answerWorker(run.workerId, p.id, { behavior, answers }) : api.answer(run.id, p.id, { behavior, answers })).catch(err => notice(errText(err)));
  };
  const title = (text) => el("p", { className: "ask-title" }, el("span", { className: "pill warn", textContent: "Needs you" }), text);
  const row = (...buttons) => el("div", { className: "panel-row" }, ...buttons);

  if (p.tool === "AskUserQuestion") {
    const qs = p.input.questions ?? [];
    const picked = qs.map(() => new Set());
    card.append(title(`${who} has ${qs.length === 1 ? "a question" : "questions"}`),
      ...qs.map((q, qi) => el("fieldset", {}, el("legend", { textContent: q.question }),
        el("div", { className: "panel-row" }, ...(q.options ?? []).map((o) => {
          const b = btn(o.label, () => {
            if (!q.multiSelect) for (const x of b.parentElement.children) if (x !== b) x.setAttribute("aria-pressed", "false");
            b.setAttribute("aria-pressed", String(b.getAttribute("aria-pressed") !== "true"));
            picked[qi] = new Set([...b.parentElement.children].filter((x) => x.getAttribute("aria-pressed") === "true").map((x) => x.textContent));
          }, "btn option");
          b.title = o.description ?? "";
          b.setAttribute("aria-pressed", "false");
          return b;
        })))),
      row(btn("Send answers", () => answer("allow", Object.fromEntries(qs.map((q, i) => [q.id ?? q.question, [...picked[i]].join(", ")]).filter(([, v]) => v)), "Answered"), "btn primary"),
        btn("Skip", () => answer("deny", undefined, "Skipped the question"))));
  } else if (p.tool === "ExitPlanMode") {
    const plan = el("div", { className: "reply" });
    plan.innerHTML = marked.parse(String(p.input.plan ?? ""));
    card.append(title(`${who} has a plan`), plan,
      row(btn("Approve plan", () => answer("allow", undefined, "Plan approved"), "btn primary"),
        btn("Keep planning", () => answer("deny", undefined, "Plan sent back"))));
  } else {
    const name = p.title || p.tool;
    // The whole input, so a write is approved with its content in view. Its later lines are indented, so that none can pass as another field.
    // Only a shell tool is its command: in any other request a "command" field could hide what the rest does.
    const preview = (/^(Bash|PowerShell)$/.test(p.tool) && p.input.command) || Object.entries(p.input).map(([k, v]) => `${k.replace(/\s+/g, " ")}: ${typeof v === "string" ? (v.includes("\n") ? `\n${v}` : v).replaceAll("\n", "\n    ") : JSON.stringify(v, null, 2).replaceAll("\n", "\n    ")}`).join("\n");
    const always = p.canAlways ? btn("Always allow", () => answer("always", undefined, `Always allowed ${name}`)) : null;
    if (always) always.title = (p.agent ?? run.tool) !== "claude" ? "The agent keeps this choice its own way" : "Saved the way Claude Code saves it: in this project's .claude/settings.local.json";
    card.append(title(`${who} wants to use ${name}${p.server ? ` from ${p.server}` : ""}`), el("pre", { textContent: preview }),
      row(btn("Allow", () => answer("allow", undefined, `Allowed ${name}`), "btn primary"), always,
        btn("Deny", () => answer("deny", undefined, `Denied ${name}`))));
  }
  return card;
}

function settleAsk(run, id, text) {
  const a = run.asks.get(id);
  if (!a) return;
  run.asks.delete(id);
  a.card.replaceWith(el("p", { className: "ask-done", textContent: text }));
  updateDots();
}

/* Needs you: every request waiting on an answer, across all sessions and projects */

let inboxKey = "";
function renderInbox() {
  const asks = approvalRuns().flatMap((run) => [...run.asks.values()].map(({ p }) => ({ run, p })));
  const key = asks.map(({ run, p }) => `${run.id}:${p.id}`).join(" ");
  if (key === inboxKey) return; // rebuilt only when the set changes, so a half-answered question keeps its picks
  inboxKey = key;
  $("inbox-count").textContent = asks.length || "";
  $("inbox-empty").hidden = asks.length > 0;
  $("inbox-list").replaceChildren(...asks.map(({ run, p }) => el("section", { className: "inbox-item" },
    el("div", { className: "panel-row" },
      el("span", { className: "muted", textContent: `${baseName(run.session.cwd)} · ${run.session.title}` }),
      btn("Open session", () => openSession(run.session.cwd, run.session.id), "link")),
    askCard(run, p))));
}

// A desktop notification for a run's session while the window isn't focused; clicking it opens that session.
function notifyUser(run, title) {
  if (!document.hasFocus()) api.notify(title, run.session.title, { cwd: run.session.cwd, id: run.session.id }).catch(() => {});
}
api.onNotifyClick(({ cwd: p, id }) => { if (projects.includes(p)) openSession(p, id); });

// Tool calls in a row fold into one line that says what was done; opening it shows each call in full.
const activityKinds = [
  [/^(bash|powershell|shell|run_shell_command)$/i, (n) => `ran ${n === 1 ? "a command" : `${n} commands`}`],
  [/^(read|read_file)$/i, (n) => `read ${n === 1 ? "a file" : `${n} files`}`],
  [/^(edit|multiedit|write|write_file|replace)$/i, (n) => `edited ${n === 1 ? "a file" : `${n} files`}`],
  [/^(grep|glob|search)$/i, () => "searched files"],
  [/^log$/i, () => "logged a message"],
  [/^reply$/i, () => "replied"],
  [/(?:)/, (n) => `used ${n === 1 ? "a tool" : `${n} tools`}`],
];
function activityGroup() {
  const done = el("span"), now = el("span", { className: "now" }), list = el("ul");
  return el("details", { className: "activity", hidden: true, done, now, list, counts: new Map() }, el("summary", {}, done, now), list);
}
function addToGroup(group, a) {
  const kind = activityKinds.find(([re]) => re.test(a.tool));
  group.counts.set(kind, (group.counts.get(kind) ?? 0) + 1);
  const text = [...group.counts].map(([[, say], n]) => say(n)).join(", ");
  group.done.textContent = text[0].toUpperCase() + text.slice(1);
  group.now.textContent = a.title || a.detail;
  group.list.append(el("li", { className: kind === activityKinds[0] ? "command" : "" },
    el("span", { className: "tool", textContent: a.title || a.tool }), code(a.detail)));
  if (a.tool === "Log") group.open = true; // a recovered turn has its error only here
  group.hidden = false;
}

function addActivity(run, a) {
  let group = run.body.lastElementChild;
  if (!group?.classList.contains("activity")) run.body.append(group = activityGroup());
  addToGroup(group, a);
  run.items.push(a);
  run.last = `${a.tool}  ${a.detail}`;
}

// Older turns of a reopened session are parsed when they come near the screen; until then they show as plain text.
const lazyReplies = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) if (isIntersecting) {
    lazyReplies.unobserve(target);
    target.innerHTML = marked.parse(target.item.text);
  }
}, { root: thread, rootMargin: "2000px" });

// Text before the last blank line outside a code fence won't change, so it is parsed once and only the tail again.
// finish() parses the whole reply, which settles anything this split gets wrong (a list broken by a blank line).
function paintStream(b) {
  const text = b.item.text;
  let i = b.scanned ?? 0, nl;
  while ((nl = text.indexOf("\n", i)) >= 0) {
    const line = text.slice(i, nl);
    if (/^ {0,3}(```|~~~)/.test(line)) b.fenced = !b.fenced;
    else if (!b.fenced && !line.trim()) b.safe = nl + 1;
    i = nl + 1;
  }
  b.scanned = i;
  b.frozenTo ??= 0; b.frozenNodes ??= 0;
  while (b.childNodes.length > b.frozenNodes) b.lastChild.remove();
  if (b.safe > b.frozenTo) {
    b.insertAdjacentHTML("beforeend", marked.parse(text.slice(b.frozenTo, b.safe)));
    b.frozenTo = b.safe; b.frozenNodes = b.childNodes.length;
  }
  b.insertAdjacentHTML("beforeend", marked.parse(text.slice(b.frozenTo)));
}

function addText(run, text, delta, lazy) {
  let block = run.body.lastElementChild;
  if (!delta || !block?.classList.contains("reply")) {
    run.body.append(block = el("div", { className: "reply", item: { text: "" } }));
    run.items.push(block.item); // the saved copy of this reply; later deltas append to it
  }
  block.item.text += text;
  if (lazy) { block.textContent = block.item.text; lazyReplies.observe(block); }
  else if (!delta) block.innerHTML = marked.parse(block.item.text);
  else {
    block.streaming = true;
    if (!block.paintTimer) block.paintTimer = setTimeout(() => {
      block.paintTimer = undefined;
      const stick = run.session === current && nearBottom(); // before the paint, which can add more than the margin
      paintStream(block);
      if (stick) scrollDown();
    }, 50);
  }
}

function addLog(run, text) {
  run.log.hidden = false;
  run.logRaw += text;
  paintLog(run);
}

// A CLI's log without its colour codes and timestamps, and with a message it keeps repeating shown once.
function tidyLog(raw) {
  const stamp = /^\s*\d{4}-\d\d-\d\dT[\d:.]+Z?\s+/, seen = new Set();
  const repeats = (line) => stamp.test(line) && seen.size === seen.add(line.replace(stamp, "")).size;
  return raw.replace(/\x1b\[[\d;?]*[A-Za-z]/g, "").split(/\r?\n/).filter((line, i, all) => line !== all[i - 1] && !repeats(line))
    .map((line) => line.replace(stamp, "")).join("\n").trim();
}
function paintLog(run) { if (run.log.open) run.logPre.textContent = tidyLog(run.logRaw); }

const saysSignedOut = (text) => /refresh token|(log|sign) ?in again|not (logged|signed) ?in|please (log|sign) ?in/i.test(text);

// Why a turn failed, in one line: the last thing its CLI said, or a sign-in button when that is what it needs.
function addReason(run) {
  const why = tidyLog(run.logRaw).split("\n").at(-1);
  if (!why) return;
  const t = tools.find((x) => x.id === run.tool);
  const signedOut = saysSignedOut(why);
  const fix = !signedOut ? null : t?.canLogin ? btn("Sign in again", () => signIn(t)) : btn("Open connections", () => { location.hash = "#connections"; });
  run.foot.before(el("p", { className: "reason" }, signedOut ? `${label(run.tool)} is signed out.` : why, fix));
}

function finish(run, exitCode, ms = Date.now() - run.started) {
  for (const block of run.body.querySelectorAll(".reply")) if (block.streaming) { // not a plan card, which has no item
    clearTimeout(block.paintTimer); block.paintTimer = undefined; block.streaming = false;
    block.innerHTML = marked.parse(block.item.text);
  }
  Object.assign(run, { ended: true, exitCode, ms });
  for (const id of [...run.asks.keys()]) settleAsk(run, id, "Not answered");
  const w = Object.values(run.workers ?? {}).reduce((n, u) => n + u.input + u.output, 0);
  // Over the whole turn, so time spent in tools or waiting for an answer lowers it.
  run.time.textContent = clock(ms) + (run.usage?.output && ms > 0 ? ` · ${(run.usage.output / (ms / 1000)).toFixed(1)} tok/s` : "");
  run.time.title = [run.usage && inOut(run.usage), w && `workers ${tokens(w)}`].filter(Boolean).join(" · ");
  run.stop.remove();
  if (exitCode !== 0 && !run.stopped) addReason(run);
  if (exitCode !== 0 && !run.wake) run.head.append(btn("Retry", () => retry(run), "link"));
  if (run.turnId && run.session) run.foot.prepend(btn("Branch chat", () => branchChat(run), "link"), btn("Delegate task…", () => openDelegation(run), "link delegate-turn"));
  showStatus(run);
}

// How a turn ended and, when it changed files, the link that puts them back or, until a newer message goes out, returns them.
function showStatus(run) {
  const [cls, text] = run.undone ? ["neutral", "Undone"] : turnStatus(run.exitCode, run.stopped);
  run.pill.className = `pill ${cls}`;
  run.pill.replaceChildren(cls === "neg" ? "Failed" : text);
  run.pill.title = text;
  run.undo?.remove();
  if (!run.trees || !run.session || (run.undone && run.session.turns.some((t) => t.at > run.undone))) return;
  run.undo = btn(run.undone ? "Redo" : "Undo", () => undoTurn(run), "link");
  run.undo.title = run.undone ? "Bring back the file changes of this reply" : "Put the files back as they were before this reply";
  run.foot.prepend(run.undo);
}

async function undoTurn(run) {
  const s = run.session, redo = !!run.undone;
  run.undo.disabled = true;
  try { run.undone = await api.undo(s.cwd, s.id, run.turnId, redo); }
  catch (err) { run.undo.disabled = false; return notice(errText(err)); }
  const reopened = s !== current && current?.id === s.id && current.cwd === s.cwd; // read from disk before the mark was there
  for (const x of reopened ? [s, current] : [s]) for (const t of x.turns) if (t.turnId === run.turnId) t.undone = run.undone;
  showStatus(run);
  if (reopened) showThread();
  if (s !== current) return;
  notice("");
  if (redo || run.wake || $("prompt").value || files.length) return;
  const { text, files: attached } = asTyped(run); // back in the box, to change and send again
  endRecall();
  $("prompt").value = text;
  setFiles(attached);
  $("prompt").focus();
}

function openDelegation(run) {
  if (document.getElementById("delegate-dialog")) return;
  const session = run.session;
  const prompt = el("textarea", { id: "delegate-prompt", rows: 4, required: true, maxLength: 1_000_000, placeholder: "What should this worker do? Research, implement, debug, test, plan, design, or review…" });
  const agent = el("select", { id: "delegate-agent" });
  const model = el("select", { id: "delegate-model", disabled: true });
  const effort = el("select", { id: "delegate-effort", disabled: true });
  const role = el("select", { id: "delegate-role" });
  fill(role, [["implementer", "General task"], ["scout", "Scout · read-only"], ["reviewer", "Reviewer · read-only"]], "implementer");
  const worktree = el("input", { id: "delegate-worktree", type: "checkbox" });
  const access = el("p", { id: "delegate-access", className: "muted", role: "status" });
  const feedback = el("p", { id: "delegate-feedback", className: "muted", role: "status", textContent: "Loading task context…" });
  const context = el("pre", { id: "delegate-context" });
  const submit = el("button", { type: "submit", className: "btn primary", textContent: "Start task", disabled: true });
  const close = btn("Cancel", () => dismiss(), "link");
  const field = (title, input) => el("label", { htmlFor: input.id }, el("span", { textContent: title }), input);
  const controls = el("fieldset", { className: "delegate-controls" }, field("Task brief", prompt),
    el("div", { className: "delegate-fields" }, field("Agent", agent), field("Model", model), field("Effort", effort), field("Role", role)),
    access, el("label", { className: "delegate-isolation", htmlFor: worktree.id }, worktree, el("span", { textContent: "Use an isolated Git worktree for edits. Starts from committed HEAD; uncommitted changes and installed dependencies are not copied. The project's worker setup command runs first, if you saved one." })));
  const form = el("form", { className: "delegate-form" }, controls,
    el("details", { className: "log" }, el("summary", { textContent: "Context shared from this turn" }), context),
    el("p", { className: "muted", textContent: "Uses the selected connection's model allowance or API credits. Existing budgets and approvals apply." }),
    feedback, el("div", { className: "panel-row" }, submit, close));
  const dialog = el("dialog", { id: "delegate-dialog", className: "delegate-dialog", ariaLabelledBy: "delegate-title" },
    el("h2", { id: "delegate-title", textContent: "Delegate task" }), form);
  function dismiss() {
    dialog.close();
    dialog.remove(); // Electron can delay the native close event in a background window.
  }
  let parent, models = [], generation = 0, loaded = false, loadingError = "", requestId, signature;
  const readOnly = () => role.value !== "implementer" || ["plan", "read-only"].includes(parent?.lead.mode);
  function updateAccess() {
    const selected = tools.find(t => t.id === agent.value);
    const guarded = !!parent?.lead.unaskedRoot;
    worktree.disabled = readOnly() || guarded;
    if (worktree.disabled) worktree.checked = false;
    const mode = readOnly() ? (agent.value === "codex" ? "read-only" : "plan") : parent?.lead.tool === agent.value ? parent.lead.mode : selected?.modes[0]?.[0];
    const modeLabel = selected?.modes.find(([id]) => id === mode)?.[1] ?? mode ?? "Loading";
    access.textContent = `${readOnly() ? "Read-only/plan" : worktree.checked ? "Edits in an isolated worktree" : "Project edits, serialized with other writers"} · ${modeLabel}. Uses this agent's native approval behavior.${guarded ? " This lead permits guarded Claude/Codex workers in this project only." : ""}`;
    submit.disabled = !parent || !loaded || !!loadingError || !selected || !readiness(selected).ok || (guarded && !["claude", "codex"].includes(agent.value));
  }
  function fillEfforts() {
    const values = models.find(m => m.value === model.value)?.efforts ?? [];
    fill(effort, [["", "Default effort"], ...values.map(value => [value, effortLabel[value] ?? value])], prefOf(agent.value, session.cwd).effort);
    effort.disabled = !values.length;
  }
  async function loadModels() {
    const gen = ++generation, selected = agent.value;
    loaded = false; loadingError = ""; model.disabled = true; effort.disabled = true;
    feedback.textContent = `Discovering ${label(selected)} models…`; updateAccess();
    try {
      const result = await api.workerModels(selected, session.cwd);
      if (!dialog.open || gen !== generation) return;
      if (!result.length) throw new Error("No models reported by this connection.");
      models = result;
      fill(model, models.map(m => [m.value, m.label, m.description, m.group]), prefOf(selected, session.cwd).model);
      model.disabled = false; fillEfforts(); loaded = true; feedback.textContent = "";
    } catch (err) {
      if (!dialog.open || gen !== generation) return;
      loadingError = errText(err); feedback.textContent = loadingError;
    }
    updateAccess();
  }
  agent.onchange = loadModels; model.onchange = fillEfforts;
  role.onchange = updateAccess; worktree.onchange = updateAccess;
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled || !prompt.value.trim()) return;
    const choice = { cwd: session.cwd, threadId: session.id, parentTurnId: run.turnId, agent: agent.value, model: model.value || undefined, effort: effort.value || undefined, role: role.value, worktree: worktree.checked, prompt: prompt.value.trim() };
    const nextSignature = JSON.stringify(choice);
    const retrying = signature === nextSignature && !!requestId;
    const why = refusal(session, agent.value, retrying);
    if (why) { feedback.textContent = why; return; }
    if (signature !== nextSignature) { signature = nextSignature; requestId = crypto.randomUUID(); }
    submit.disabled = true; controls.disabled = true; close.disabled = true; submit.textContent = "Starting…";
    try {
      const worker = await api.delegateTask({ ...choice, requestId, budgetRemaining: remainingBudget(session) });
      receiveWorker(worker, undefined, session); dismiss();
    } catch (err) { feedback.textContent = errText(err); }
    finally { controls.disabled = false; close.disabled = false; submit.textContent = "Start task"; updateAccess(); }
  };
  dialog.onclose = () => dialog.remove();
  dialog.oncancel = event => { event.preventDefault(); dismiss(); };
  document.body.append(dialog); dialog.showModal(); prompt.focus();
  api.delegationContext(session.cwd, session.id, run.turnId).then(value => {
    if (!dialog.open) return;
    parent = value; context.textContent = value.context;
    const choices = tools.map(t => {
      const permitted = !parent.lead.unaskedRoot || ["claude", "codex"].includes(t.id);
      return { tool: t, permitted, ready: readiness(t) };
    });
    fill(agent, choices.map(({ tool, permitted, ready }) => [tool.id, `${tool.label}${!permitted ? " · restricted by lead" : !ready.ok ? ` · ${ready.text}` : ""}`]),
      choices.find(c => c.permitted && c.ready.ok && c.tool.id === run.tool)?.tool.id ?? choices.find(c => c.permitted && c.ready.ok)?.tool.id);
    for (const option of agent.options) { const c = choices.find(c => c.tool.id === option.value); option.disabled = !c?.permitted || !c.ready.ok; }
    loadModels();
  }).catch(err => { if (dialog.open) feedback.textContent = errText(err); });
}

// What the pickers say a run is started with. The prewarm sends the same, so main can match its spare to the send.
const pickerSettings = () => ({
  model: $("model").value || undefined,
  effort: (!$("effort").parentElement.hidden && $("effort").value) || undefined,
  mode: $("mode").value,
});
const pickerMeta = () => [chosen($("model")), pickerSettings().effort && chosen($("effort")), chosen($("mode"))].filter(Boolean).join(" · ");
// An agent's saved choices for a project, for sends that don't come from the pickers (routines, old turns' retries).
const savedSettings = (tool, dir) => { const p = prefOf(tool, dir); return { model: p.model || undefined, effort: p.effort || undefined, mode: p.mode }; };

// Start the agent's CLI before the send, so the send skips its startup (main ignores agents that can't): when a session
// opens, when the window comes back, while the user types, and right after a turn ends, since a follow-up in the same session is the likely next send.
function prewarm(evenEmpty) {
  if ((evenEmpty !== true && !$("prompt").value.trim()) || !current || refusal(current, target) || busy(target)) return;
  api.prewarm({ tool: target, cwd: current.cwd, threadId: current.id, ...pickerSettings(), sessionId: current.sessions[target], prompt: $("prompt").value, budgetRemaining: remainingBudget(current) })
    .catch(() => {}); // only a head start; the send reports any real problem
}
// The first keystroke goes at once and later ones at most once a second: each call makes main re-check the folder and
// credentials. A draft that Auto routes to another model costs nothing: the warm process changes model at the send.
let prewarmAt = 0, prewarmTimer;
function prewarmSoon() {
  clearTimeout(prewarmTimer);
  const wait = prewarmAt + 1000 - Date.now();
  if (wait > 0) { prewarmTimer = setTimeout(prewarmSoon, wait); return; }
  prewarmAt = Date.now();
  prewarm();
}
$("prompt").addEventListener("input", prewarmSoon);
for (const id of ["model", "effort", "mode"]) $(id).addEventListener("change", prewarm);

// Why a task can't go to this agent in this session right now ("" when it can). Busy isn't a reason: it queues.
function refusal(s, tool, budgetRetry = false) {
  if (untrusted.has(s.cwd)) return "You have not trusted this folder, so agents cannot run in it. Open the session again to choose.";
  if (s.workersLoaded === false) return "Loading this session's worker history.";
  const t = tools.find((x) => x.id === tool);
  if (!t) return "That agent isn't available.";
  if (!readiness(t).ok) return `${t.label}: ${readiness(t).text.toLowerCase()}. Set it up in Connections.`;
  if (!budgetRetry && overBudget(s)) return `This session has used ${tokens(sessionTokens(s))} of its ${tokens(budget())} token budget. Raise the budget or start a new session.`;
  return "";
}

// A task is { tool, prompt, meta, settings, files?, title?, routine? }; the composer, the queue, Retry and routines
// all start turns here. Call refusal() first. The session needn't be on screen: its turn joins the thread when it is.
async function startTurn(session, task) {
  if (!session.saved) { // in the sidebar at once
    session.title = (task.title ?? task.prompt).replace(/\s+/g, " ").slice(0, 60);
    if (session === current) showHeader();
    await saveSession(session);
  }
  const run = Object.assign(addTurn(task.tool, task.prompt, task.meta, session === current),
    { session, settings: task.settings, files: task.files, routine: task.routine, turnId: task.id ?? crypto.randomUUID() });
  pending.add(run);
  turnViews.set(run.turnId, run);
  updateDots();
  try {
    const id = await api.run({ tool: task.tool, cwd: session.cwd, threadId: session.id, turnId: run.turnId, ...task.settings, sessionId: session.sessions[task.tool], prompt: task.prompt, meta: task.meta, title: task.title, files: task.files, budgetRemaining: remainingBudget(session) });
    session.queue = session.queue?.filter(q => q.id !== task.id); // main already dropped it from the saved session
    if (session === current) renderQueue();
    run.id = id;
    runs.set(id, run);
    pending.delete(run);
    if (run.stopped) api.stop(id); // stopped (budget, "Send now") before main gave it an id
    for (const ev of early.get(id) ?? []) onRunEvent(ev);
    early.delete(id);
    run.stop.onclick = () => stopRun(run);
  } catch (err) {
    pending.delete(run);
    addLog(run, `${errText(err)}\n`);
    ended(run, 1);
  }
  updateDots();
}

// Everything a turn's end does, whether its CLI exited or never started.
function ended(run, exitCode) {
  const s = run.session;
  finish(run, exitCode);
  s.turns = s.turns.filter(t => t.turnId !== run.turnId);
  s.turns.push(turnRecord(run));
  settleRoutine(run, exitCode);
  if (!run.stopped || run.overBudget) notifyUser(run, `${label(run.tool)} ${run.overBudget ? "stopped at the session's budget" : exitCode === 0 ? "finished" : "failed"}`);
  saveSession(s);
  if (s === current) { showHeader(); renderQueue(); } // items left waiting now wait for "Send now", not for this turn
  recheckTrust(s.cwd).then(() => {
    if (exitCode === 0 || run.sendNext) drain(s, run.tool);
    prewarm(true); // skipped when the drain just sent this agent its next task: it is busy again
  });
}

// Starts the task now, or queues it behind the agent's turn in progress and its earlier follow-ups (left waiting by a
// failure or Stop: this send releases the first of them). Returns why it couldn't, or "".
const queuedFor = (s, tool) => !!s.queue?.some((q) => q.tool === tool);
function submit(session, task) {
  const why = refusal(session, task.tool);
  if (why) return why;
  enqueue(session, task);
  drain(session, task.tool);
  return "";
}

$("composer").onsubmit = (e) => {
  e.preventDefault();
  const text = $("prompt").value.trim();
  if (!text && !files.length) return;
  if (!current) return notice("Add a project and open a session first.");
  // The agent gets the paths; main also puts the images into the message of an agent that takes them (Claude).
  const prompt = [text, files.length && fileList(files)].filter(Boolean).join("\n\n");
  const queued = !!busy(target) || queuedFor(current, target);
  const why = submit(current, { tool: target, prompt, meta: pickerMeta(), settings: pickerSettings(), files: files.length ? files : undefined });
  if (why) return notice(why);
  notice(queued ? `Queued: ${label(target)} gets it after the tasks ahead of it.` : "");
  const draft = recalled?.items.at(-1); // an old message went out: the one being written comes back
  endRecall();
  $("prompt").value = draft?.text ?? "";
  setFiles(draft?.files ?? []);
  closeMenu();
};
const fileList = (files) => `Attached files:\n${files.map((f) => `- ${f}`).join("\n")}`;

function retry(run) {
  const s = run.session;
  if (s !== current) return;
  notice(submit(s, { tool: run.tool, prompt: run.prompt, meta: run.meta, settings: run.settings ?? savedSettings(run.tool, s.cwd), files: run.files }));
}

/* Drafts and attachments: what's typed (and attached) stays with its session until sent */

function saveDraft() {
  if (!current) return;
  const text = $("prompt").value;
  if (text || files.length) drafts[current.id] = { text, files, cwd: current.cwd }; else delete drafts[current.id];
  saveDrafts();
}
$("prompt").addEventListener("input", saveDraft);

function setFiles(next) { showFiles(next); saveDraft(); }
function showFiles(next) {
  files = next;
  $("files").replaceChildren(...files.map((f) => el("li", { className: "file", title: f },
    el("span", { textContent: baseName(f) }),
    iconBtn("×", `Remove ${baseName(f)}`, () => setFiles(files.filter((x) => x !== f))))));
  $("files").hidden = !files.length;
}

function attach(paths) {
  setFiles([...new Set([...files, ...paths.filter(Boolean)])]);
  $("prompt").focus();
}
$("attach").onclick = async () => attach(await api.pickFiles());
$("composer").addEventListener("dragover", (e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); $("composer").classList.add("drop"); } });
$("composer").addEventListener("dragleave", (e) => { if (!$("composer").contains(e.relatedTarget)) $("composer").classList.remove("drop"); });
$("composer").addEventListener("drop", (e) => {
  $("composer").classList.remove("drop");
  if (!e.dataTransfer.files.length) return;
  e.preventDefault();
  attach([...e.dataTransfer.files].map((f) => api.pathFor(f)));
});

/* Message history: Up brings back what was sent in this session, Down goes forward again to the draft. The draft is the
   last item, and text changed on the way stays in its item, so browsing loses nothing. */

let recalled = null; // while an old message is in the box: { items: [{ text, files }], at }
const asTyped = ({ prompt, files = [] }) => {
  const list = files.length ? fileList(files) : "";
  return { text: list && prompt.endsWith(list) ? prompt.slice(0, -list.length).trimEnd() : prompt, files };
};
const sentMessages = (s) => [...sessionRuns(s).filter((r) => !r.wake), ...(s.queue ?? [])].map(asTyped).filter((m, i, all) => JSON.stringify(m) !== JSON.stringify(all[i - 1])); // a retry sends the same message again

function endRecall() { recalled = null; $("history").textContent = ""; }

function recall(by) {
  if (!current) return;
  const ta = $("prompt"), box = { text: ta.value, files };
  const { items, at } = recalled ?? { items: [...sentMessages(current), box], at: sentMessages(current).length };
  const to = items[at + by];
  if (!to) return;
  items[at] = box;
  recalled = { items, at: at + by };
  ta.value = to.text;
  ta.setSelectionRange(to.text.length, to.text.length);
  ta.scrollTop = ta.scrollHeight;
  showFiles(to.files);
  if (at + by === items.length - 1) { endRecall(); saveDraft(); } // back at the draft
  else $("history").textContent = `History ${at + by + 1}/${items.length - 1}`;
}

/* Queue: follow-ups typed while their agent is busy. Each goes out when that agent's turn in the session ends well;
   after a failure or a Stop they wait for "Send now". "Send now" on a busy agent stops its turn first. */

function enqueue(s, task) {
  if (!s.saved) {
    s.title = (task.title ?? task.prompt).replace(/\s+/g, " ").slice(0, 60);
    if (s === current) showHeader();
  }
  (s.queue ??= []).push({ id: crypto.randomUUID(), ...task });
  saveSession(s);
  if (s === current) renderQueue();
}

// Sends the agent's first queued follow-up in the session, if it is idle. True when one went out.
function drain(s, tool) {
  const i = (s.queue ?? []).length ? 0 : -1;
  if (i < 0 || busy(tool, s)) return false;
  const why = refusal(s, tool);
  if (why) { if (s === current) notice(why); return false; }
  const task = s.queue[i];
  startTurn(s, task);
  if (s === current) renderQueue();
  return true;
}

function sendNow(s, q) {
  s.queue.splice(s.queue.indexOf(q), 1);
  s.queue.unshift(q); // first in line for its agent
  const going = busy(q.tool, s);
  if (going) { going.sendNext = true; stopRun(going); } else drain(s, q.tool);
  renderQueue();
}

function renderQueue() {
  const s = current, box = $("queue");
  box.hidden = !s?.queue?.length;
  if (box.hidden) return box.replaceChildren();
  const save = () => { if (s.saved) saveSession(s); renderQueue(); };
  box.replaceChildren(el("p", { className: "queue-head", textContent: `Queued · ${s.queue.length}` }), ...s.queue.map((q, i) => {
    const text = el("p", { className: "queue-text", textContent: q.prompt, title: q.prompt });
    const edit = btn("Edit", () => {
      const input = el("textarea", { value: q.prompt, rows: 3 });
      text.replaceWith(el("div", { className: "queue-edit" }, input, el("div", { className: "panel-row" },
        btn("Save", () => { if (input.value.trim()) q.prompt = input.value.trim(); save(); }, "btn"), btn("Cancel", renderQueue, "link"))));
      input.focus();
    }, "link");
    return el("div", { className: "queue-item" },
      el("span", { className: "pill neutral", textContent: busy(q.tool, s) ? `Waits for ${label(q.tool)}` : label(q.tool) }), text,
      el("div", { className: "panel-row" },
        i ? iconBtn("↑", "Move up", () => { s.queue.splice(i - 1, 0, ...s.queue.splice(i, 1)); save(); }) : null,
        edit,
        btn("Send now", () => sendNow(s, q), "link"),
        iconBtn("×", "Discard", () => { s.queue.splice(i, 1); save(); })));
  }));
}

$("prompt").addEventListener("keydown", (e) => {
  if (!menu.hidden && !e.isComposing) {
    const n = menuItems.length;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); menuIndex = step(menuIndex, n, e.key); return highlight(); }
    if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") { e.preventDefault(); return pickItem(menuIndex); }
    if (e.key === "Escape") { e.preventDefault(); return closeMenu(); }
  }
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("composer").requestSubmit(); }
  const by = { ArrowUp: -1, ArrowDown: 1 }[e.key], ta = e.target, caret = ta.selectionStart;
  if (!by || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.isComposing || caret !== ta.selectionEnd) return;
  if (recalled?.items[recalled.at].text === ta.value && caret === ta.value.length) { e.preventDefault(); return recall(by); } // still browsing
  setTimeout(() => { if (ta.selectionStart === caret && ta.selectionEnd === caret) recall(by); }); // the caret had no line left to move to
});

// Events that beat api.run's reply (a prewarmed run's buffered output, the Auto route) wait here until the run is known.
const early = new Map();
api.onEvent((ev) => {
  if (!runs.has(ev.id)) { if (!early.has(ev.id)) early.set(ev.id, []); early.get(ev.id).push(ev); return; }
  onRunEvent(ev);
});
function onRunEvent(ev) {
  const run = runs.get(ev.id);
  if (!run || run.ended || (ev.sequence !== undefined && ev.sequence <= (run.sequence ?? -1))) return;
  if (ev.sequence !== undefined) run.sequence = ev.sequence;
  const s = run.session, stick = s === current && !ev.delta && nearBottom(); // a delta scrolls when it paints
  if (ev.sessionId) s.sessions[run.tool] = ev.sessionId; // main's task record has already saved it
  for (const a of ev.activity ?? []) addActivity(run, a);
  if (ev.text) addText(run, ev.text, ev.delta);
  if (ev.stderr) addLog(run, ev.stderr);
  if (ev.usage) run.usage = ev.usage;
  if (ev.usage) { enforceBudget(s); if (s === current) showUsage(); }
  if (ev.diff) addDiff(run, ev.diff);
  if (ev.trees) run.trees = ev.trees;
  if (ev.handoff) addHandoff(run, ev.handoff);
  if (ev.routed) { // Auto picked a model: say which, and why
    run.routed = ev.routed;
    run.meta = run.meta.replace(/^Auto( → \w+)?/, `Auto → ${ev.routed.model[0].toUpperCase()}${ev.routed.model.slice(1)}`); // a retry carries the old route
    showRoute(run);
  }
  if (ev.permission) addAsk(run, ev.permission);
  if (ev.cancel) settleAsk(run, ev.cancel, "Withdrawn by the agent");
  if (ev.exitCode === 130) run.stopped = true;
  if (ev.exitCode !== undefined) ended(run, ev.exitCode);
  if (ev.permission || ev.cancel || ev.exitCode !== undefined) updateDots();
  if (stick) scrollDown();
}

setInterval(() => { for (const r of live()) r.time.textContent = clock(Date.now() - r.started); }, 1000);

/* Connections */

const signIn = (t) => { api.login(t.id); if (caps[t.id]) caps[t.id].askAgain = 0; }; // ask again on the way back

const serverState = { connected: ["pos", "Connected"], "needs-auth": ["warn", "Needs sign-in"], failed: ["neg", "Failed"], pending: ["neutral", "Starting"] };

const field = (id, text, ...control) => [el("label", { htmlFor: id, textContent: text }), el("div", { className: "field" }, ...control)];

// What the agent's CLI says it can use here: models, skills and MCP servers (account connectors first).
function capsBlock(t) {
  const c = caps[t.id];
  const count = (n, one) => n ? `${n} ${one}${n === 1 ? "" : "s"}` : null;
  // Only what the probe really asked: OpenCode and Gemini report models alone, so no "0 skills" claim for them.
  const found = !cwd ? "Open a project to see this." : !c?.models ? `Asking ${t.label}`
    : [count(c.models.length - 1, "model") ?? "No models", count(c.skills?.length, "skill"), c.mcp ? null : "checking MCP servers"].filter(Boolean).join(" · ");
  const servers = [...(c?.mcp ?? [])].sort((a, b) => !!b.account - !!a.account);
  return [el("span", { className: "label", textContent: "Can use" }), el("div", { className: "field" },
    el("div", { className: "panel-row" }, el("span", { className: "muted", textContent: found }),
      el("button", { type: "button", id: `check-${t.id}`, className: "link", textContent: c?.loading ? "Checking" : "Check again", disabled: !cwd || !!c?.loading,
        onclick: () => { delete caps[t.id]; probeMissing(true); } })),
    c?.error ? el("p", { className: "muted", textContent: c.error }) : null,
    servers.length ? el("details", { id: `servers-${t.id}` },
      el("summary", { id: `servers-${t.id}-row`, textContent: `${count(servers.length, "MCP server")}, ${servers.filter((s) => s.status === "connected").length} connected` }),
      el("ul", { className: "servers" }, ...servers.map((s) => {
        const [cls, text] = serverState[s.status] ?? serverState.pending;
        return el("li", {}, el("span", { className: `pill ${cls}`, textContent: text }),
          el("span", { className: "server-name", textContent: s.name, title: s.error ?? s.name }),
          el("span", { className: "muted", textContent: [s.account && "Account", s.tools != null && count(s.tools, "tool")].filter(Boolean).join(" · ") }));
      }))) : null)];
}

let instructions = {}; // tool -> its standing instructions, as main has them saved

// One row per agent: its name, its state and the one thing it still needs. The rest opens with the row.
function renderConnections() {
  const list = $("connection-list");
  const typed = Object.fromEntries([...list.querySelectorAll("input, textarea")].map((i) => [i.id, i.value]));
  const open = new Set([...list.querySelectorAll("details[open]")].map((d) => d.id));
  const focused = document.activeElement?.id; // a probe can finish while a key is being typed
  list.replaceChildren(...tools.map((t) => {
    // The saved login can be one the vendor has ended since; only the CLI's own answer says so.
    const out = t.canLogin && !t.hasKey && saysSignedOut(caps[t.id]?.error ?? "");
    const r = out ? { ok: false, text: "Signed out", cls: "warn" } : readiness(t);
    const login = (cls) => btn(r.ok ? "Sign in again" : "Sign in", () => signIn(t), cls);
    // One field per key the agent uses (OpenCode takes several providers' keys).
    const keyRows = t.keys.flatMap((k) => {
      const key = el("input", {
        type: "password", id: `key-${t.id}-${k.env}`, autocomplete: "off", spellcheck: false, value: typed[`key-${t.id}-${k.env}`] ?? "",
        placeholder: k.saved ? "Saved. Paste a new key to replace it" : "Paste a key",
      });
      const setKey = async (value) => { // the key changes what it can use
        try { await api.setKey(k.env, value); key.value = ""; } catch (err) { return notice(errText(err)); }
        delete caps[t.id]; refresh();
      };
      return field(key.id, `${k.label} API key`, el("form", { className: "panel-row", onsubmit: async (e) => {
        e.preventDefault();
        if (!key.value.trim()) return key.focus();
        await setKey(key.value);
      } }, key, el("button", { type: "submit", className: "btn", textContent: "Save key" }), k.saved ? btn("Remove key", () => setKey(""), "link") : null));
    });
    // `||`: the box renders empty before the saved text arrives, and that empty value mustn't stick
    const own = el("textarea", { id: `instr-${t.id}`, rows: 1, value: typed[`instr-${t.id}`] || instructions[t.id] || "",
      placeholder: "e.g. Reply in short sentences.",
      title: t.systemPrompt ? "Added to the system prompt of every run in the window" : "Sent ahead of the first task of each conversation in the window" });
    const saveOwn = btn("Save instructions", async () => {
      await api.setInstructions(t.id, own.value);
      instructions[t.id] = own.value = own.value.trim();
      own.oninput();
      own.focus();
    });
    own.oninput = () => { saveOwn.hidden = own.value.trim() === (instructions[t.id] ?? ""); };
    own.oninput();
    const id = `connection-${t.id}`;
    const row = el("details", { id, name: "connection", open: open.has(id) },
      el("summary", { id: `${id}-row` }, el("span", { className: `state ${r.cls}` }), el("strong", { textContent: t.label }),
        el("span", { className: "muted", textContent: [r.text, caps[t.id]?.account].filter(Boolean).join(" · ") })),
      el("div", { className: "connection-body" },
        el("div", { className: "panel-row about" }, el("p", { className: "muted" }, ...(t.command ? ["Connected by you. CrewClip starts ", code(t.command), "."] : [describe[t.id]])),
          t.canLogin && t.installed ? login(r.ok ? "link" : "btn") : null,
          t.command ? btn("Disconnect", async () => {
            if (!confirm(`Disconnect ${t.label}? Its running tasks stop. Your sessions stay.`)) return;
            try { await api.removeAgent(t.id); delete caps[t.id]; refresh(); } catch (err) { $("agent-feedback").textContent = errText(err); }
          }, "link") : null),
        ...(!t.installed && t.install ? [el("span", { className: "label", textContent: "Install" }), el("div", { className: "field" }, el("div", { className: "panel-row" }, code(t.install),
          btn("Copy", (e) => navigator.clipboard.writeText(t.install).then(() => { e.target.textContent = "Copied"; }, (err) => notice(errText(err))))),
          el("p", { className: "muted", textContent: "Run it in a terminal (it needs Node.js), then come back here." }))] : []),
        ...keyRows, ...field(own.id, "Instructions", own, saveOwn), ...(t.installed ? capsBlock(t) : [])));
    const need = r.ok ? null : !t.installed ? t.install && btn("Install…", () => { row.open = true; })
      : t.canLogin ? login("btn")
      : btn("Add key", () => { row.open = true; row.querySelector("input").focus(); });
    return el("section", { className: "connection" }, row, need);
  }));
  if (focused) $(focused)?.focus();
}

$("agent-form").onsubmit = async (e) => {
  e.preventDefault();
  const [label, command, keys] = ["agent-label", "agent-command", "agent-keys"].map((id) => $(id).value.trim());
  $("agent-feedback").textContent = "";
  try {
    const id = await api.saveAgent({ label, command, keys: keys.split(/[\s,]+/).filter(Boolean) });
    delete caps[id];
    e.target.reset();
    $("connect-agent").open = false;
    await refresh();
    const t = tools.find((x) => x.id === id);
    $("agent-feedback").textContent = t.installed ? `${t.label} is connected. Pick it in the agent list of any session.` : `${t.label} is saved, but its program is not installed on this computer yet.`;
  } catch (err) { $("agent-feedback").textContent = errText(err); }
};

/* Who does what: which agent gets which work (src/rules.ts). Lead agents read the table when a chat begins. */

// What a lead chooses from when no rule names the work (src/team.ts). "Choose" turns a job into a rule.
async function renderTeam() {
  if ($("view-connections").hidden) return;
  const { jobs, team } = await api.team();
  const agents = tools.filter((t) => team[t.id]);
  $("team-list").replaceChildren(...Object.entries(jobs).map(([job, work]) => {
    const picks = agents.flatMap((t) => team[t.id].picks[job] ? [{ agent: t.id, ...team[t.id].picks[job] }] : []);
    return el("li", {}, el("span", { className: "rule-work", textContent: work }),
      el("span", { className: "muted", title: picks.map((p) => `${label(p.agent)}: ${p.about ?? p.label}`).join("\n"), textContent: picks.map((p) => p.label).join(" or ") || (cwd ? "No connected agent has named a model for this yet" : "Open a project, so that your agents can say what they have") }),
      btn("Choose", () => { editRule(null); $("rule-work").value = work; if (picks[0]) { $("rule-agent").value = picks[0].agent; fillRuleModels(picks[0]); } $("rule-agent").focus(); }, "link"));
  }));
  const unrated = agents.filter((t) => !Object.keys(team[t.id].picks).length);
  $("team-note").textContent = unrated.length ? `${unrated.map((t) => t.label).join(", ")} does not say what its models are good at. Your lead can still use it; add a rule to give it a job.` : "";
}

let rules = [], ruleEditing = null, ruleModels = [], ruleGen = 0;
function renderRules() {
  if ($("view-connections").hidden || !tools.length) return; // showView renders it on open; the model list starts the agent
  $("rule-list").replaceChildren(...rules.map((r) => el("li", {},
    el("span", { className: "rule-work", textContent: r.work }),
    el("span", { className: "muted", textContent: [label(r.agent), r.model ?? "Default model", r.effort && (effortLabel[r.effort] ?? r.effort)].filter(Boolean).join(" · ") }),
    btn("Edit", () => editRule(r), "link"),
    btn("Delete", async () => { if (await saveRules(rules.filter((x) => x !== r)) && ruleEditing === r) editRule(null); }, "link"))));
  const pick = $("rule-agent"), before = pick.value;
  fill(pick, tools.map((t) => { const ready = readiness(t); return [t.id, ready.ok ? t.label : `${t.label} · ${ready.text}`]; }), before || tools[0].id);
  if (pick.value !== before) fillRuleModels();
}
async function saveRules(next) {
  try { rules = await api.saveHelperRules(next); $("rule-status").textContent = ""; renderRules(); return true; }
  catch (err) { $("rule-status").textContent = errText(err); return false; }
}
// `keep` is a saved choice: it stays in the list even when the agent does not report it now.
function fillRuleEfforts(keep) {
  const efforts = [...new Set([...(ruleModels.find((m) => m.value === $("rule-model").value)?.efforts ?? []), ...(keep ? [keep] : [])])];
  fill($("rule-effort"), [["", "Default effort"], ...efforts.map((x) => [x, effortLabel[x] ?? x])], keep ?? "");
  $("rule-effort").disabled = !efforts.length;
}
async function fillRuleModels(keep) {
  const gen = ++ruleGen, tool = $("rule-agent").value;
  const show = (models) => {
    ruleModels = models;
    const named = models.filter((m) => m.value);
    if (keep?.model && !named.some((m) => m.value === keep.model)) named.push({ value: keep.model, label: keep.model });
    fill($("rule-model"), [["", "Default model"], ...named.map((m) => [m.value, m.label, m.description, m.group])], keep?.model ?? "");
    fillRuleEfforts(keep?.effort);
  };
  show([]);
  if (!cwd) return; // an agent lists its models for a project folder
  $("rule-status").textContent = `Loading ${label(tool)} models…`;
  let failed = "", models = [];
  try { models = await api.workerModels(tool, cwd); } catch (err) { failed = errText(err); }
  if (gen !== ruleGen) return; // another agent was picked meanwhile
  $("rule-status").textContent = failed;
  if (!failed) show(models);
}
function editRule(r) {
  ruleEditing = r;
  $("rule-work").value = r?.work ?? "";
  if (r) { $("rule-agent").value = r.agent; fillRuleModels(r); $("rule-work").focus(); }
  $("rule-save").textContent = r ? "Save rule" : "Add rule";
  $("rule-cancel").hidden = !r;
}
$("rule-agent").onchange = () => fillRuleModels();
$("rule-model").onchange = () => fillRuleEfforts();
$("rule-cancel").onclick = () => editRule(null);
$("rule-form").onsubmit = async (e) => {
  e.preventDefault();
  const r = { work: $("rule-work").value.trim(), agent: $("rule-agent").value, model: $("rule-model").value || undefined, effort: $("rule-effort").value || undefined };
  if (!r.work) return;
  if (await saveRules(ruleEditing ? rules.map((x) => x === ruleEditing ? r : x) : [...rules, r])) editRule(null);
};

/* Worker setup: the command that prepares a new worker worktree of a project (src/setup.ts) */

let setupGen = 0;
async function renderSetup() {
  const pick = $("setup-project"), gen = ++setupGen;
  if (projects.length) fill(pick, projects.map((p) => [p, baseName(p), p]), pick.value || cwd);
  $("setup-command").value = "";
  $("setup-command").disabled = $("setup-save").disabled = true; // until the saved one is read, so it can't be overwritten unseen
  $("setup-status").textContent = projects.length ? "" : "Add a project first.";
  if (!projects.length) return;
  try {
    const command = await api.workerSetup(pick.value);
    if (gen !== setupGen) return; // another project was picked meanwhile
    $("setup-command").value = command;
    $("setup-command").disabled = $("setup-save").disabled = false;
  } catch (err) { if (gen === setupGen) $("setup-status").textContent = errText(err); }
}
$("setup-project").onchange = renderSetup;
$("setup-form").onsubmit = async (e) => {
  e.preventDefault();
  const gen = setupGen;
  let said;
  try { said = await api.saveWorkerSetup($("setup-project").value, $("setup-command").value) ? "Saved. New workers use it." : "Saved. No setup runs for this project."; }
  catch (err) { said = errText(err); }
  if (gen === setupGen) $("setup-status").textContent = said;
};

/* Routines: saved tasks that start a new session on a schedule (ui/schedule.js) or on "Run now". They run only while
   the window is open; a slot missed while it was closed runs once at the next check. `since` is when slots start
   counting: creation, the last run, a resume or an edit. */

let routines = JSON.parse(localStorage.getItem("routines") || "[]");
let routineRevision = 0;
const saveRoutines = async () => {
  const revision = ++routineRevision;
  try {
    const saved = await api.saveRoutines(routines);
    if (revision !== routineRevision) return;
    routines = saved; localStorage.setItem("routines", JSON.stringify(routines)); renderRoutines();
  } catch (err) { notice(errText(err)); await checkRoutines(); }
};
const when = (ms) => new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const scheduleText = (r) => r.every === "hour" ? `Every hour at :${r.at.slice(3)}` : `${{ day: "Every day", weekday: "Weekdays" }[r.every]} at ${r.at}`;
let editing = null; // the routine the form is editing

async function runRoutine(r) {
  try { routines = await api.runRoutine(r.id); renderRoutines(); }
  catch (err) { notice(errText(err)); }
}

function settleRoutine(run, code) {
  if (run.routine) checkRoutines();
}

async function checkRoutines() {
  try { routines = await api.routines(routines); renderRoutines(); }
  catch (err) { notice(errText(err)); }
}
setInterval(checkRoutines, 30_000);
api.onRoutineStart(({ req, id }) => {
  const session = { ...blankSession(req.cwd), id: req.threadId, title: req.title, saved: true };
  const run = Object.assign(addTurn(req.tool, req.prompt, req.meta, false), { id, turnId: req.turnId, session, settings: { model: req.model, effort: req.effort, mode: req.mode }, routine: req.routineId });
  runs.set(id, run); run.stop.onclick = () => stopRun(run);
  for (const ev of early.get(id) ?? []) onRunEvent(ev);
  early.delete(id); refreshList(req.cwd); updateDots();
});

api.onWakeStart(async ({ req, id }) => {
  const open = () => [current, ...live().map((r) => r.session)].find((s) => s?.id === req.threadId && s.cwd === req.cwd);
  const saved = open() ? null : await api.loadThread(req.cwd, req.threadId).catch(() => null);
  if (runs.has(id)) return; // the session was opened meanwhile and found the run itself
  const session = open() ?? (saved && { cwd: req.cwd, id: req.threadId, ...saved, saved: true });
  if (!session) return;
  const run = Object.assign(addTurn(req.tool, req.prompt, req.meta, session === current), { id, turnId: req.turnId, session, settings: { model: req.model, effort: req.effort, mode: req.mode } });
  asWake(run);
  runs.set(id, run); turnViews.set(run.turnId, run); run.stop.onclick = () => stopRun(run);
  for (const ev of early.get(id) ?? []) onRunEvent(ev);
  early.delete(id); updateDots();
});

function editRoutine(r) {
  editing = r;
  $("routine-name").value = r?.name ?? "";
  $("routine-prompt").value = r?.prompt ?? "";
  $("routine-every").value = r?.every ?? "day";
  $("routine-at").value = r?.at ?? "09:00";
  $("routine-save").textContent = r ? "Save changes" : "Save routine";
  $("routine-cancel").hidden = !r;
  renderRoutines();
  if (r) { $("routine-project").value = r.cwd; $("routine-agent").value = r.tool; $("routine-name").focus(); }
}
$("routine-cancel").onclick = () => editRoutine(null);

$("routine-form").onsubmit = (e) => {
  e.preventDefault();
  const tool = $("routine-agent").value, dir = $("routine-project").value;
  const fields = { name: $("routine-name").value.trim(), cwd: dir, tool, prompt: $("routine-prompt").value.trim(),
    every: $("routine-every").value, at: $("routine-at").value, settings: savedSettings(tool, dir), since: Date.now() };
  if (!fields.name || !fields.prompt || !/^\d\d:\d\d$/.test(fields.at)) return;
  if (editing) Object.assign(editing, fields); else routines.push({ id: crypto.randomUUID(), enabled: true, history: [], ...fields });
  saveRoutines();
  editRoutine(null);
};

const routineStatus = (h) => h.interrupted ? ["warn", "Interrupted"] : h.error ? ["neg", "Not run"] : h.exitCode === 0 ? ["pos", "Done"] : h.exitCode != null ? ["neg", "Failed"] : ["neutral", "Working"];

function renderRoutines() {
  if ($("view-routines").hidden) return; // showView renders it on open
  $("routine-form").hidden = !projects.length || !tools.length;
  $("routine-none").hidden = !$("routine-form").hidden;
  if (!$("routine-form").hidden) {
    fill($("routine-project"), projects.map((p) => [p, baseName(p), p]), $("routine-project").value || cwd);
    fill($("routine-agent"), tools.map((t) => [t.id, t.label]), $("routine-agent").value || target);
  }
  $("routine-list").replaceChildren(...routines.map((r) => {
    const modes = tools.find((t) => t.id === r.tool)?.modes ?? [];
    const mode = (modes.find(([v]) => v === r.settings.mode) ?? modes[0])?.[1]; // no saved mode means the agent's default, its first
    const next = !r.enabled ? "Paused" : `Next ${when(nextSlot(r, Date.now()))}`;
    return el("section", { className: "panel routine" },
      el("div", { className: "panel-row" }, el("h2", { textContent: r.name }), el("span", { className: "muted", textContent: next })),
      el("p", { className: "muted", textContent: [scheduleText(r), label(r.tool), mode, baseName(r.cwd)].filter(Boolean).join(" · ") }),
      el("p", { className: "prompt", textContent: r.prompt }),
      el("div", { className: "panel-row" },
        btn("Run now", () => runRoutine(r)),
        btn(r.enabled ? "Pause" : "Resume", () => { r.enabled = !r.enabled; r.since = Date.now(); saveRoutines(); renderRoutines(); }),
        btn("Edit", () => editRoutine(r), "link"),
        btn("Delete", () => {
          if (!confirm(`Delete the routine "${r.name}"? The sessions it started stay.`)) return;
          routines.splice(routines.indexOf(r), 1);
          if (editing === r) editRoutine(null);
          saveRoutines();
          renderRoutines();
        }, "link")),
      r.history.length ? el("ul", { className: "history" }, ...r.history.map((h) => {
        const [cls, text] = routineStatus(h);
        return el("li", {}, el("span", { className: `pill ${cls}`, textContent: text, title: h.error ?? "" }), el("span", { textContent: when(h.at) }),
          h.error ? el("span", { className: "muted", textContent: h.error }) : btn("Open session", () => openSession(r.cwd, h.id), "link"));
      })) : null);
  }));
}

/* Memory: the notes agents saved about a project (src/memory.ts) */

let memoryGen = 0;
async function renderMemory() {
  const pick = $("memory-project"), gen = ++memoryGen;
  pick.hidden = !projects.length;
  if (projects.length) fill(pick, projects.map((p) => [p, baseName(p), p]), pick.value || cwd);
  const p = pick.value;
  try {
    const notes = projects.length ? await api.listNotes(p) : [];
    if (gen !== memoryGen) return; // another project was picked meanwhile
    $("memory-status").textContent = !projects.length ? "Add a project first." : notes.length ? "" : "No notes yet. Agents save one when they learn something a later chat will need. You can also tell an agent to remember something.";
    $("memory-list").replaceChildren(...notes.map((n) => noteCard(p, n)));
  } catch (err) { if (gen === memoryGen) $("memory-status").textContent = errText(err); }
}
$("memory-project").onchange = renderMemory;

function noteCard(p, n) {
  const card = el("section", { className: "panel routine note" },
    el("h2", { textContent: n.title }),
    n.text ? el("p", { className: "prompt", textContent: n.text }) : null,
    el("p", { className: "muted", textContent: [n.proof && `Proof: ${n.proof}`, n.by && `Saved by ${n.by}`, when(n.updated)].filter(Boolean).join(" · ") }),
    el("div", { className: "panel-row" }, btn("Edit", edit), btn("Delete", async () => {
      if (!confirm(`Delete the note "${n.title}"?`)) return;
      try { await api.removeNote(p, n.id); } catch (err) { notice(errText(err)); }
      renderMemory();
    }, "link")));
  function edit() {
    const title = el("input", { value: n.title, required: true, maxLength: 160 }), text = el("textarea", { value: n.text, rows: 4, maxLength: 2000 });
    const proof = el("input", { value: n.proof, required: true, maxLength: 500 }), status = el("p", { className: "muted" });
    status.setAttribute("role", "status");
    const form = el("form", { className: "panel routine-form", onsubmit: async (e) => {
      e.preventDefault();
      try { await api.saveNote(p, { title: title.value, text: text.value, proof: proof.value, replaces: n.title }); renderMemory(); }
      catch (err) { status.textContent = errText(err); }
    } }, ...[["Fact", title], ["Details", text], ["Proof", proof]].map(([name, input]) => el("label", { className: "wide" }, `${name} `, input)),
      el("div", { className: "panel-row wide" }, el("button", { type: "submit", className: "btn primary", textContent: "Save note" }), btn("Cancel", () => form.replaceWith(noteCard(p, n)), "link"), status));
    card.replaceWith(form);
    title.focus();
  }
  return card;
}

/* Search: every saved session of the projects in the sidebar, read by main */

let searchTimer, searchGen = 0;
$("search-input").addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 200); });

// The text with each match of q wrapped in <mark>, as nodes (never HTML).
const highlightMatches = (text, q) => text.split(new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "gi")).map((part, i) => i % 2 ? el("mark", { textContent: part }) : part);

async function runSearch() {
  const q = $("search-input").value.trim(), gen = ++searchGen;
  if (!q) { $("search-status").textContent = ""; return $("search-results").replaceChildren(); }
  const hits = await api.search(projects, q).catch(() => []);
  if (gen !== searchGen) return; // a newer query is on its way
  $("search-status").textContent = !hits.length ? "No saved session mentions that." : hits.length === 100 ? "The 100 newest matches" : `${hits.length} ${hits.length === 1 ? "session" : "sessions"}`;
  $("search-results").replaceChildren(...hits.map((h) => el("li", {}, el("button", { type: "button", className: "result", onclick: () => openSession(h.cwd, h.id) },
    el("span", { className: "result-title", textContent: h.title }),
    el("span", { className: "muted", textContent: `${baseName(h.cwd)} · ${when(h.updated)}` }),
    el("span", { className: "result-snippet" }, ...highlightMatches(h.snippet, q))))));
}

/* Usage: tokens per day, agent and project across all saved sessions */

const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; // as main counts them

async function renderUsage() {
  const rows = await api.usage(projects).catch(() => []);
  const sum = (rs) => rs.reduce((u, r) => ({ input: u.input + r.input, output: u.output + r.output }), { input: 0, output: 0 });
  const total = (u) => u.input + u.output;
  const days = [...Array(14)].map((_, i) => { const d = new Date(); d.setDate(d.getDate() - 13 + i); return d; });
  const month = new Date(); month.setDate(month.getDate() - 29);
  const perDay = days.map((d) => ({ d, u: sum(rows.filter((r) => r.day === dayKey(d))) }));
  const max = Math.max(1, ...perDay.map(({ u }) => total(u)));
  const table = (title, column, key, nameOf) => {
    const groups = Object.entries(Object.groupBy(rows, key)).map(([k, rs]) => ({ k, u: sum(rs) })).sort((a, b) => total(b.u) - total(a.u));
    return el("section", { className: "panel" }, el("h2", { textContent: title }),
      el("table", { className: "usage-table" },
        el("thead", {}, el("tr", {}, ...[column, "Input", "Output", "Total"].map((h) => el("th", { textContent: h })))),
        el("tbody", {}, ...groups.map(({ k, u }) => el("tr", {}, el("td", { textContent: nameOf(k), title: k }),
          ...[u.input, u.output, total(u)].map((v) => el("td", { textContent: tokens(v) })))))));
  };
  const tile = (name, rs) => el("div", { className: "panel tile" }, el("span", { className: "muted", textContent: name }), el("strong", { textContent: tokens(total(sum(rs))) }));
  $("usage-body").replaceChildren(!rows.length ? el("p", { className: "empty", textContent: "No token counts saved yet. They appear as turns finish." }) : el("div", { className: "stack" },
    el("div", { className: "tiles" }, tile("Last 30 days", rows.filter((r) => r.day >= dayKey(month))), tile("All time", rows)),
    el("section", { className: "panel" }, el("h2", { textContent: "Tokens per day, last 14 days" }),
      el("ul", { className: "bars" }, ...perDay.map(({ d, u }) => el("li", { title: total(u) ? inOut(u) : "" },
        el("span", { className: "muted", textContent: d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }) }),
        el("span", { className: "bar-track" }, total(u) ? el("span", { className: "bar", style: `width: ${(total(u) / max) * 100}%` }) : null),
        el("span", { textContent: total(u) ? tokens(total(u)) : "–" }))))),
    table("Per model", "Agent and model", (r) => modelName(r.agent, r.model), String),
    table("Per project", "Project", (r) => r.cwd, baseName)));
}

/* Export: a session as Markdown, saved where the user picks */

const fence = (s) => "`".repeat(Math.max(3, ...(s.match(/`+/g) ?? []).map((m) => m.length + 1))); // longer than any run of backticks inside

async function exportSession(s) {
  if (!s?.turns.length) return notice("Nothing to export yet: this session has no finished tasks.");
  const name = `${s.title.replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 60) || "session"}.md`;
  const saved = await api.exportFile(name, sessionMarkdown(s)).catch((err) => notice(`Could not export: ${errText(err)}`));
  if (saved) notice(`Exported to ${saved}`);
}
$("export").onclick = () => exportSession(current);

function sessionMarkdown(s) {
  const md = [`# ${s.title}`, "", `Project: \`${s.cwd}\``];
  for (const t of s.turns) {
    md.push("", `## ${label(t.tool)}${t.meta ? ` · ${t.meta}` : ""}`, "", ...t.prompt.split("\n").map((l) => `> ${l}`), "");
    // An activity line stays one list item: a multi-line command is joined onto one line.
    for (const item of t.items) md.push("text" in item ? `\n${item.text}\n` : `- ${item.tool}: \`${item.detail.replace(/`/g, "'").replace(/\s*\n\s*/g, " ")}\``);
    if (t.diff) md.push("", `${fence(t.diff)}diff`, t.diff, fence(t.diff));
    md.push("", `_${[t.undone ? "Undone" : turnStatus(t.exitCode, t.stopped)[1], clock(t.ms), t.usage && inOut(t.usage)].filter(Boolean).join(" · ")}_`);
  }
  return md.join("\n") + "\n";
}

/* Saved prompts: texts the user keeps, picked with "/" in the composer. Every agent can take them, as only their text is sent. */

let editedPrompt = null; // the saved one in the form; null while it is a new one

function editPrompt(p = null) {
  editedPrompt = p;
  $("prompt-name").value = p?.name ?? "";
  $("prompt-text").value = p?.text ?? "";
  $("prompts-feedback").textContent = "";
  $("prompts-list").replaceChildren(...savedPrompts.map((x) => el("li", {},
    Object.assign(btn(`/${x.name}`, () => editPrompt(x), "side-item"), { ariaPressed: String(x === p) }),
    iconBtn("×", `Delete /${x.name}`, () => {
      if (!confirm(`Delete the saved prompt "/${x.name}"?`)) return;
      savedPrompts.splice(savedPrompts.indexOf(x), 1);
      storePrompts();
      editPrompt();
    }))), ...savedPrompts.length ? [el("li", {}, Object.assign(btn("New prompt", () => editPrompt(), "side-item"), { ariaPressed: String(!p) }))] : []);
  $("prompt-name").focus();
}
const storePrompts = () => localStorage.setItem("prompts", JSON.stringify(savedPrompts));

function openPrompts() {
  $("prompts").showModal();
  editPrompt();
}

$("prompts-form").onsubmit = (e) => {
  e.preventDefault();
  const name = $("prompt-name").value.trim().replace(/^\/+/, "").replace(/[^\p{L}\p{M}\p{N}_:.-]+/gu, "-").replace(/^-+|-+$/g, ""); // what the "/" menu can match
  const text = $("prompt-text").value.trim();
  if (!name || !text) { $("prompts-feedback").textContent = "Give the prompt a name and a text."; return; }
  if (savedPrompts.some((p) => p !== editedPrompt && p.name.toLowerCase() === name.toLowerCase())) { $("prompts-feedback").textContent = `You already have a prompt named /${name}.`; return; }
  if (editedPrompt) Object.assign(editedPrompt, { name, text }); else savedPrompts.push({ name, text });
  savedPrompts.sort((a, b) => a.name.localeCompare(b.name));
  storePrompts();
  editPrompt();
  $("prompts-feedback").textContent = `Saved. Type / in the message box to use /${name}.`;
};
$("prompts-close").onclick = () => $("prompts").close();
$("prompts").addEventListener("close", () => $("prompt").focus());

/* Command palette (Ctrl+K): commands, agents and every session by name */

let paletteItems = [], paletteIndex = 0;
const go = (hash) => () => { location.hash = hash; };

function paletteEntries() {
  return [
    current && ["New session", baseName(current.cwd), () => newSession(current.cwd)],
    ["Add project", "", addProject],
    current?.turns.length && ["Export this session", current.title, () => exportSession(current)],
    ["Saved prompts", "", openPrompts],
    ["Needs you", "", go("#inbox")], ["Search sessions", "", go("#search")], ["Routines", "", go("#routines")], ["All work", "", go("#work")], ["Memory", "", go("#memory")],
    ["Usage", "", go("#usage")], ["Connections", "", go("#connections")],
    ...tools.map((t) => [`Agent: ${t.label}`, readiness(t).text, () => { setTarget(t.id); location.hash = "#tasks"; $("prompt").focus(); }]),
    ...projects.flatMap((p) => (sessionLists[p] ?? []).map((s) => [s.title, baseName(p), () => openSession(p, s.id)])),
  ].filter(Boolean);
}

function renderPalette() {
  const raw = $("palette-input").value.trim(), words = raw.toLowerCase().split(/\s+/).filter(Boolean);
  paletteItems = paletteEntries().filter(([name, hint]) => words.every((w) => `${name} ${hint}`.toLowerCase().includes(w))).slice(0, 50);
  if (raw) paletteItems.push([`Search sessions for “${raw}”`, "", () => {
    $("search-input").value = raw;
    if (location.hash === "#search") runSearch(); else location.hash = "#search"; // opening the view runs the search
  }]);
  paletteIndex = 0;
  $("palette-list").replaceChildren(...paletteItems.map(([name, hint], i) => el("li", { id: `pal-${i}`, role: "option", className: "menu-item palette-item",
    onmousedown: (e) => { e.preventDefault(); runPalette(i); } }, el("span", { textContent: name }), el("span", { className: "menu-desc", textContent: hint }))));
  markPalette();
}

const markPalette = () => markActive($("palette-list"), $("palette-input"), "pal", paletteIndex);

function runPalette(i) {
  const item = paletteItems[i];
  $("palette").close();
  item?.[2]();
}

function openPalette() {
  $("palette-input").value = "";
  renderPalette();
  $("palette").showModal();
}
$("open-palette").onclick = openPalette;
$("palette-input").addEventListener("input", renderPalette);
$("palette-input").addEventListener("keydown", (e) => {
  const n = paletteItems.length;
  if ((e.key === "ArrowDown" || e.key === "ArrowUp") && n) { e.preventDefault(); paletteIndex = step(paletteIndex, n, e.key); markPalette(); }
  if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); runPalette(paletteIndex); }
});
$("palette").addEventListener("click", (e) => { if (e.target === $("palette")) $("palette").close(); }); // the backdrop
document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "k") return;
  e.preventDefault();
  if ($("palette").open) $("palette").close(); else openPalette();
});

/* Views */

async function renderWork() {
  if ($("view-work").hidden) return;
  try {
    const { tasks, workers } = await api.workList(projects);
    if ($("view-work").hidden) return;
    const entries = [
      ...tasks.filter(t => t.status !== "done").map(t => ({ key: t.key, cwd: t.req.cwd, threadId: t.req.threadId, tool: t.req.tool, model: t.req.model, prompt: t.req.prompt, status: t.status, updated: t.updated, usage: t.turn.usage, stop: () => api.stopTask(t.key) })),
      ...workers.filter(w => w.status !== "done" || w.pendingInputs?.length).map(w => ({ key: w.id, helper: true, cwd: w.lead.cwd, threadId: w.lead.threadId, tool: w.agent, model: w.model, prompt: w.purpose, status: w.status, updated: w.updated, usage: w.usage, stop: () => api.workerAction(w.lead.cwd, w.lead.threadId, w.id, "stop") })),
    ].sort((a, b) => b.updated - a.updated);
    const signature = JSON.stringify(entries);
    if ($("work-list").dataset.signature === signature) return;
    $("work-list").dataset.signature = signature;
    $("work-list").replaceChildren(...entries.map(t => el("section", { className: "panel" },
      el("div", { className: "panel-row" }, el("strong", { textContent: `${label(t.tool)}${t.model ? ` · ${t.model}` : ""}${t.helper ? " · helper" : ""}` }),
        el("span", { className: `pill ${t.status === "error" ? "neg" : t.status === "waiting" ? "warn" : "neutral"}`, textContent: t.status })),
      el("p", { className: "muted", textContent: `${baseName(t.cwd)}${t.usage ? ` · ${inOut(t.usage)}` : ""}` }),
      el("p", { className: "prompt", textContent: t.prompt.slice(0, 500) }),
      el("div", { className: "panel-row" }, btn("Open session", () => openSession(t.cwd, t.threadId)),
        ["accepted", "queued", "running", "waiting"].includes(t.status) ? btn("Stop", async () => { await t.stop(); renderWork(); }, "link") : null))));
    if (!entries.length) $("work-list").append(el("p", { className: "muted", textContent: "No active or interrupted work." }));
  } catch (err) { notice(errText(err)); }
}
setInterval(renderWork, 2000);
const views = ["tasks", "connections", "inbox", "work", "search", "routines", "memory", "usage"];
function showView() {
  const view = views.find((v) => location.hash === `#${v}`) ?? "tasks";
  for (const v of views) $(`view-${v}`).hidden = v !== view;
  for (const a of document.querySelectorAll(".side-item[data-view]")) a.setAttribute("aria-current", a.dataset.view === view ? "page" : "false");
  if (view === "routines") renderRoutines();
  if (view === "connections") { renderTeam(); renderRules(); renderSetup(); }
  if (view === "memory") renderMemory();
  if (view === "usage") renderUsage();
  if (view === "work") renderWork();
  if (view === "search") { $("search-input").focus(); runSearch(); }
}
window.addEventListener("hashchange", showView);

// Re-read connection state whenever the window regains focus, e.g. after signing in from the login terminal.
async function refresh() {
  tools = await api.tools();
  if (!tools.some((t) => t.id === target)) target = tools[0].id;
  // Nobody chose an agent yet, so start with one that can run.
  if (!localStorage.getItem("target") && !projectPrefs[cwd]?.target && !readiness(tools.find((t) => t.id === target)).ok) target = tools.find((t) => readiness(t).ok)?.id ?? target;
  renderAgentPicker();
  setTarget(target, false);
  renderConnections();
  probeMissing(); // only agents not yet asked for this folder, or whose answer is old
}
window.addEventListener("focus", () => recheckTrust(cwd).then(refresh).then(() => prewarm(true))); // its agent may have been closed while the user was away

// Reopen the last session once tools are known (turns show agent names); otherwise the project's newest, or a new one.
showView();
showHeader();
refresh().then(async () => {
  await Promise.all(projects.map((p) => api.listSessions(p).then((l) => { sessionLists[p] = l; }, () => {})));
  api.helperRules().then((x) => { rules = x; renderRules(); });
  api.instructions().then((x) => { instructions = x; renderConnections(); }); // only this window changes them, so read once
  saveProjects(); // keeps the folder migrated from the old single-folder setting
  // Drafts of sessions that were never saved (or were deleted elsewhere) have nowhere to come back to. A removed
  // project's sessions aren't listed but come back if it is added again, so its drafts stay.
  const known = new Set(Object.values(sessionLists).flat().map((s) => s.id));
  for (const [id, d] of Object.entries(drafts)) if (projects.includes(d.cwd) && !known.has(id)) delete drafts[id];
  saveDrafts();
  checkRoutines();
  const last = JSON.parse(localStorage.getItem("open") || "null");
  const p = projects.includes(last?.cwd) ? last.cwd : projects[0];
  const id = (sessionLists[p] ?? []).some((s) => s.id === last?.id) ? last.id : sessionLists[p]?.[0]?.id;
  if (!p) return renderSidebar();
  id ? await openSession(p, id) : newSession(p);
});
