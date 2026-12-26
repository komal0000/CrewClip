import { app, BrowserWindow, ipcMain, safeStorage, dialog, nativeTheme, shell, Notification } from "electron";
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { adapters, keyNames, isKeyName, isToolId, addAgent, loadAgents, saveAgents, ToolId, Answer, Image } from "./adapters";
import { DesktopEngine } from "./engine";
import { RoutineManager } from "./routines";
import { workerBusy } from "./workers";
import { workerEnv } from "./mcp";
import { findFiles } from "./files";
import { jobs } from "./team";
import { KeyStore } from "./keys";
import { TrustStore } from "./trust";
import { writeLog } from "./log";
import { profileFolder } from "./profile";
import { probe, probeModels, capabilityCache } from "./probe";
import { listSessions, loadThread, saveThread, searchSessions, usageRows, Thread } from "./thread";

app.setPath("userData", profileFolder(app.getPath("userData"))); // before anything reads it
loadAgents(); // before anything reads saved work, which may belong to a connected agent

const log = (kind: string, detail: unknown) => writeLog(path.join(app.getPath("userData"), "logs", "crewclip.log"), kind, detail);
process.on("uncaughtExceptionMonitor", e => log("main crashed", e)); // only watches: Electron still shows its error box
process.on("unhandledRejection", e => { console.error(e); log("main promise failed", e); });
app.on("render-process-gone", (_e, _w, d) => log("window process gone", `${d.reason}, exit code ${d.exitCode}`));
app.on("child-process-gone", (_e, d) => log("helper process gone", `${d.type}: ${d.reason}, exit code ${d.exitCode}`));

// API keys are encrypted with the OS (DPAPI on Windows) and never leave this process.
const keyStore = () => new KeyStore(path.join(app.getPath("userData"), "keys.bin"), safeStorage);
function loadKeys(): Record<string, string> {
  try { return keyStore().read(); } catch (e) { log("saved API keys unreadable", e); return {}; }
}

const openIfWeb = (url: string) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); };

function createWindow() {
  nativeTheme.themeSource = "light";
  const win = new BrowserWindow({
    width: 1180, height: 820, minWidth: 760, minHeight: 560,
    backgroundColor: "#f5f5f4", autoHideMenuBar: true, icon: path.join(__dirname, "..", "ui", "icon.ico"),
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, sandbox: true },
  });
  // Links in agent replies open in the real browser; the app window never navigates away.
  win.webContents.setWindowOpenHandler(({ url }) => { openIfWeb(url); return { action: "deny" }; });
  win.webContents.on("will-navigate", (e, url) => { e.preventDefault(); openIfWeb(url); });
  win.webContents.on("console-message", e => { if (e.level === "error") log("window error", `${e.message} (${e.sourceId}:${e.lineNumber})`); });
  win.loadFile(path.join(__dirname, "..", "ui", "index.html"));
}

// Runs on every window focus, so it must not hold up main.
const onPath = (bin: string) => new Promise<boolean>((resolve) => execFile("where", [bin], { windowsHide: true }, (e) => resolve(!e)));

ipcMain.handle("tools", () => {
  const keys = loadKeys();
  return Promise.all(Object.entries(adapters).map(async ([id, a]) => ({
    id,
    label: a.label,
    canLogin: !!a.loginCmd,
    install: a.install,
    modes: a.modes,
    skillPrefix: a.skillPrefix,
    systemPrompt: !!a.instructionsFlag,
    // shortcut: `where` is Windows-only and a creds file only proves a past login, not a valid token; a failed run still says so in its log.
    installed: path.isAbsolute(a.bin) ? fs.existsSync(a.bin) : await onPath(a.bin),
    command: a.command,
    signedIn: !!a.credsFile && fs.existsSync(path.join(os.homedir(), a.credsFile)),
    keys: a.keys.map((env) => ({ env, label: keyNames[env] ?? env, saved: !!keys[env] })),
    hasKey: a.keys.some((env) => keys[env]),
  })));
});

ipcMain.handle("login", (_e, tool: ToolId) => {
  const cmd = adapters[tool]?.loginCmd;
  if (!cmd) throw new Error("this agent has no browser login; use an API key");
  // shortcut: Windows-only visible terminal; add osascript/x-terminal-emulator if this ever runs elsewhere.
  engine().invalidate(tool);
  capabilityCache.clear();
  spawn("cmd.exe", ["/c", "start", "CrewClip login", "cmd", "/k", cmd], { detached: true, stdio: "ignore" }).unref();
});

ipcMain.handle("setKey", (_e, name: string, key: string) => {
  if (!isKeyName(name)) throw new Error("unknown API key");
  keyStore().set(name, key);
  engine().invalidate();
  capabilityCache.clear();
});

// Connect any agent that speaks ACP, or change one connected earlier.
ipcMain.handle("saveAgent", (_e, raw: unknown) => {
  const { id } = addAgent(raw);
  saveAgents(); engine().invalidate(id); capabilityCache.clear();
  return id;
});
ipcMain.handle("removeAgent", (_e, id: ToolId) => {
  if (!isToolId(id) || !adapters[id].command) throw new Error("Only an agent you connected can be removed");
  const routine = schedules().list().find(r => r.tool === id); // one unknown agent would make the whole routine list unsavable
  if (routine) throw new Error(`The routine "${routine.name}" uses ${adapters[id].label}. Change or delete it first`);
  engine().invalidate(id);
  delete adapters[id];
  saveAgents();
});

// The env a CLI runs with: its saved API keys (for the vendor CLIs a key wins over the subscription login).
function envFor(tool: ToolId) {
  const env: NodeJS.ProcessEnv = workerEnv(process.env, loadKeys(), adapters[tool].keys);
  delete env.CREWCLIP_DELEGATED;
  return env;
}

// An agent runs a project's own hooks and tool servers when it starts there, so none starts before the user trusts the folder.
const trust = () => new TrustStore(path.join(app.getPath("userData"), "trusted.json"));
function trusted(cwd: unknown) {
  if (!trust().has(project(cwd))) throw new Error("You have not trusted this folder as it is now, so agents cannot run in it. Open the project to choose.");
}
const cwdOf = (x: unknown) => x && typeof x === "object" && "cwd" in x ? x.cwd : undefined;
// Models belong to the account, so a folder that is gone or not trusted still gets them, asked from the home folder.
const modelFolder = (cwd: string) => fs.existsSync(cwd) && trust().has(cwd) ? cwd : os.homedir();
ipcMain.handle("trust", async (e, cwd: string) => {
  if (!fs.existsSync(project(cwd))) return; // nothing to decide; the pickers say the folder is gone
  const pending = trust().pending(cwd);
  if (!pending) return true;
  const win = BrowserWindow.fromWebContents(e.sender);
  if (!win) return false;
  const { response } = await dialog.showMessageBox(win, { type: "warning", title: "CrewClip", message: pending.known ? "Commands in this project changed. Do you still trust it?" : "Do you trust the files in this folder?", buttons: ["Trust this folder", "Not now"], defaultId: 1, cancelId: 1, noLink: true,
    detail: `${cwd}\n\nA project can hold commands that agents run by themselves, with your rights on this computer. ${pending.known ? "Trust it only if you know who changed these files" : "Trust it only if you know where its files come from"}.${pending.changed.length ? `\n\n${pending.known ? "New or changed" : "Files that can hold such commands"}:\n${pending.changed.slice(0, 12).join("\n")}${pending.changed.length > 12 ? `\nand ${pending.changed.length - 12} more` : ""}` : ""}` });
  if (response === 0) trust().add(cwd, pending.commands);
  return response === 0;
});

ipcMain.handle("capabilities", async (e, tool: ToolId, cwd: string, force = false) => {
  if (!isToolId(tool)) throw new Error("unknown tool");
  const found = fs.existsSync(cwd);
  const caps = await probe(tool, modelFolder(cwd), envFor(tool), (caps) => !e.sender.isDestroyed() && e.sender.send("caps-early", { tool, cwd, caps }), force);
  engine().learn(tool, caps);
  return found ? caps : { ...caps, error: "This project's folder no longer exists. Add the project again from where it is now." };
});

const threadsDir = () => path.join(app.getPath("userData"), "threads");
ipcMain.handle("listSessions", (_e, cwd: string) => engine().tasks.listSessions(cwd));
ipcMain.handle("loadThread", (_e, cwd: string, id: string) => engine().tasks.load(cwd, id));
ipcMain.handle("saveThread", (_e, cwd: string, id: string, thread: Thread | null) => {
  if (!thread && engine().listWorkers(cwd, id).some(w => workerBusy(w.status))) throw new Error("Stop the session's workers before deleting its history");
  engine().tasks.saveThread(cwd, id, thread);
  if (!thread) engine().workers.forget(cwd, id);
});
ipcMain.handle("listTasks", (_e, cwds: string[]) => engine().listTasks(strings(cwds)));
ipcMain.handle("routines", (_e, initial?: unknown) => {
  const manager = schedules();
  return initial === undefined ? manager.list() : manager.initialize(initial);
});
ipcMain.handle("routinePolicy", (_e, value: unknown) => schedules().configure(value));
ipcMain.handle("saveRoutines", (_e, value: unknown) => schedules().replace(value));
ipcMain.handle("runRoutine", (_e, id: string) => schedules().run(id));
const strings = (a: unknown) => Array.isArray(a) ? a.filter((x): x is string => typeof x === "string") : [];
ipcMain.handle("search", (_e, cwds: string[], query: string) => searchSessions(threadsDir(), strings(cwds), String(query)));
ipcMain.handle("usage", async (_e, cwds: string[]) => [...await usageRows(threadsDir(), strings(cwds)), ...engine().workers.usageRows(strings(cwds))]);

const changed = <T>(value: T) => { engine().refreshBriefs(); return value; }; // chats not begun yet read it again
const project = (cwd: unknown) => { if (typeof cwd !== "string" || !path.isAbsolute(cwd)) throw new Error("Invalid project"); return cwd; };
ipcMain.handle("listNotes", (_e, cwd: string) => engine().memory.list(project(cwd)));
ipcMain.handle("saveNote", (_e, cwd: string, note: unknown) => changed(engine().memory.save(project(cwd), note, "you")));
ipcMain.handle("helperRules", () => engine().rules.list());
ipcMain.handle("saveHelperRules", (_e, rules: unknown) => changed(engine().rules.save(rules)));
ipcMain.handle("team", () => ({ jobs, team: engine().team.list() }));
ipcMain.handle("workerSetup", (_e, cwd: string) => engine().setup.get(project(cwd)));
ipcMain.handle("saveWorkerSetup", (_e, cwd: string, command: unknown) => changed(engine().setup.save(project(cwd), command)));
ipcMain.handle("removeNote", (_e, cwd: string, id: string) => changed(engine().memory.remove(project(cwd), String(id))));

ipcMain.handle("pickFolder", async () => (await dialog.showOpenDialog({ properties: ["openDirectory"] })).filePaths[0]);
ipcMain.handle("pickFiles", async () => (await dialog.showOpenDialog({ properties: ["openFile", "multiSelections"] })).filePaths);

ipcMain.handle("exportFile", async (_e, name: string, text: string) => {
  const { filePath } = await dialog.showSaveDialog({ defaultPath: String(name), filters: [{ name: "Markdown", extensions: ["md"] }] });
  if (filePath) fs.writeFileSync(filePath, String(text));
  return filePath;
});

// Shown while the window isn't focused; a click brings the window back on that session. Held until closed, since a
// notification that gets garbage-collected loses its click handler.
const shown = new Set<Notification>();
ipcMain.handle("notify", (e, title: string, body: string, target: unknown) => {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title: String(title), body: String(body) });
  shown.add(n);
  n.on("close", () => shown.delete(n));
  n.on("click", () => {
    shown.delete(n);
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    e.sender.send("notify-click", target);
  });
  n.show();
});

// Standing instructions per agent, one file each. An agent with an instructionsFlag (Claude) reads its file into the
// system prompt on every run; the others get it ahead of the first prompt of a conversation, which they keep from then on.
const instructionsFile = (tool: ToolId) => path.join(app.getPath("userData"), "instructions", `${tool}.md`);
const instructions = (tool: ToolId) => { try { return fs.readFileSync(instructionsFile(tool), "utf8"); } catch { return ""; } };
ipcMain.handle("instructions", () => Object.fromEntries(Object.keys(adapters).map((t) => [t, instructions(t as ToolId)])));
ipcMain.handle("setInstructions", (_e, tool: ToolId, text: string) => {
  if (!Object.hasOwn(adapters, tool)) throw new Error("unknown tool"); // the name becomes a file name
  const f = instructionsFile(tool), body = String(text).trim();
  if (body) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); } else fs.rmSync(f, { force: true });
  engine().invalidate(tool);
});

// Attached images go into Claude's message. Anything else, or an image over the API's size limit, stays a path in the prompt.
const imageTypes: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const readImages = async (paths: unknown): Promise<Image[]> => (await Promise.all(strings(paths).map(async (p) => {
  const media_type = imageTypes[path.extname(p).toLowerCase()];
  try {
    const st = media_type && path.isAbsolute(p) ? await fs.promises.stat(p) : undefined;
    if (st?.isFile() && st.size <= 3_750_000) return [{ media_type, data: (await fs.promises.readFile(p)).toString("base64") }];
  } catch {}
  return [];
}))).flat();


const broadcast = (channel: string, data: unknown) => { for (const win of BrowserWindow.getAllWindows()) if (!win.webContents.isDestroyed()) win.webContents.send(channel, data); };
let desktopEngine: DesktopEngine | undefined;
let routineManager: RoutineManager | undefined;
function schedules() {
  if (!routineManager) {
    routineManager = new RoutineManager(path.join(app.getPath("userData"), "routines.json"), (req, ended) => {
      trusted(req.cwd);
      const id = engine().run(req, event => {
        broadcast("run-event", event);
        if (event.exitCode !== undefined) ended(event.exitCode);
      });
      broadcast("routine-start", { req, id });
    });
    routineManager.start();
  }
  return routineManager;
}
function engine() {
  return desktopEngine ??= new DesktopEngine({ root: app.getPath("userData"), envFor, instructions,
    executable: process.execPath, mcpPath: path.join(__dirname, "mcp.js"),
    trusts: (cwd, project) => trust().has(cwd) || trust().has(cwd, project),
    onWorker: (worker, event) => broadcast("worker-event", { worker, event }),
    onWake: (req, id) => broadcast("wake-start", { req, id }),
    onWakeEvent: event => broadcast("run-event", event),
  });
}
ipcMain.handle("prewarm", (_e, req: unknown) => { trusted(cwdOf(req)); engine().prewarm(req); });
ipcMain.handle("run", (e, req: unknown) => {
  trusted(cwdOf(req));
  return engine().run(req, event => {
    if (!e.sender.isDestroyed()) e.sender.send("run-event", event);
  }, readImages(req && typeof req === "object" && "files" in req ? req.files : undefined));
});
const validAnswer = (a: Answer) => a && ["allow", "always", "deny"].includes(a.behavior);
ipcMain.handle("answer", (_e, id: number, askId: string, answer: Answer) => {
  if (validAnswer(answer)) engine().answer(id, askId, answer);
});
ipcMain.handle("answerWorker", (_e, id: string, askId: string, answer: Answer) => {
  if (validAnswer(answer)) engine().answerWorker(id, askId, answer);
});
ipcMain.handle("listWorkers", (_e, cwd: string, threadId: string) => engine().listWorkers(cwd, threadId));
ipcMain.handle("workerAction", (_e, cwd: string, threadId: string, id: string, action: string, prompt?: string, remaining?: number, messageId?: string) => {
  if (action !== "stop") trusted(cwd);
  return engine().workerAction(cwd, threadId, id, action, prompt, remaining, messageId);
});
ipcMain.handle("delegationContext", (_e, cwd: string, threadId: string, turnId: string) => engine().delegationContext(cwd, threadId, turnId));
ipcMain.handle("delegateTask", (_e, request: unknown) => { trusted(cwdOf(request)); return engine().delegateTask(request); });
ipcMain.handle("workerModels", async (_e, tool: ToolId, cwd: string) => {
  if (!isToolId(tool) || typeof cwd !== "string" || !path.isAbsolute(cwd) || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error("Invalid worker agent or project");
  const caps = await probeModels(tool, modelFolder(cwd), envFor(tool));
  if (caps.error && caps.models.length < 2) throw new Error(caps.error); // a slow MCP server is no reason to hide the models
  return caps.models;
});
ipcMain.handle("workList", (_e, cwds: string[]) => ({ tasks: engine().tasks.list(strings(cwds)),
  workers: engine().workers.all().filter(w => strings(cwds).includes(w.lead.cwd)) }));
ipcMain.handle("undo", (_e, cwd: string, threadId: string, turnId: string, redo: boolean) => { trusted(cwd); return engine().undo(cwd, threadId, turnId, redo === true); });
ipcMain.handle("findFiles", (_e, cwd: string, query: string) => { trusted(cwd); return findFiles(cwd, String(query)); }); // git can run commands named in a project's own .git/config
ipcMain.handle("stop", (_e, id: number) => engine().stop(id));
ipcMain.handle("stopTask", (_e, key: string) => engine().stopTask(key));

// Two copies would write the same sessions, tasks and routines, so a second start only brings the first one forward.
let quitting = false;
if (app.isPackaged) app.setAppUserModelId("com.github.komal0000.crewclip"); // the installer's shortcut has this id; Windows shows no notifications without it
if (app.requestSingleInstanceLock()) app.whenReady().then(() => { engine(); schedules(); createWindow(); });
else app.quit();
app.on("second-instance", () => {
  if (quitting) return app.relaunch(); // this copy is still closing its agents; open again once it is gone
  const win = BrowserWindow.getAllWindows()[0];
  if (win?.isMinimized()) win.restore();
  win?.focus();
});
app.on("before-quit", e => {
  if (quitting || !desktopEngine) return;
  e.preventDefault();
  quitting = true;
  routineManager?.close();
  void desktopEngine.close().finally(() => app.quit());
});
app.on("window-all-closed", () => app.quit());
