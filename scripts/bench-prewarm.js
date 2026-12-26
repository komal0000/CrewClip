// Measures what prewarm buys through the real app: time from "send" to Claude's first text, for a cold run, a run that
// takes the spare started while the user typed, and a run whose settings changed since the prewarm (must still work).
// Spends three one-word Haiku turns. Run: npm run build && npx electron scripts/bench-prewarm.js
const { app, ipcMain } = require("electron");
const { TrustStore } = require("../dist/trust");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const handlers = new Map();
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (ch, fn) => { handlers.set(ch, fn); return handle(ch, fn); };
require("../dist/main.js");

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-bench-"));
app.whenReady().then(() => new TrustStore(path.join(app.getPath("userData"), "trusted.json")).add(cwd));
const settings = { tool: "claude", cwd, model: "haiku", mode: "acceptEdits" };

// Resolves with ms from send to the first text, once the run has exited cleanly.
function turn(req) {
  return new Promise(async (resolve, reject) => {
    let t0, first;
    const sender = { isDestroyed: () => false, send: (_ch, ev) => {
      if (ev.text && first === undefined) first = Date.now() - t0;
      if (ev.exitCode !== undefined) ev.exitCode === 0 && first !== undefined ? resolve(first) : reject(new Error(`exit ${ev.exitCode}`));
    } };
    t0 = Date.now();
    await handlers.get("run")({ sender }, { ...req, prompt: "Reply with just the word ok." });
  });
}

app.whenReady().then(async () => {
  setTimeout(() => { console.error("FAIL: timed out"); app.exit(1); }, 5 * 60_000); // not unref(): an unref'd timer may never fire in Electron's main process
  try {
    const cold = await turn(settings);
    await handlers.get("prewarm")({}, settings);
    await new Promise((r) => setTimeout(r, 15_000)); // the user is still typing
    const warm = await turn(settings);
    await handlers.get("prewarm")({}, settings);
    await new Promise((r) => setTimeout(r, 2_000));
    const changed = await turn({ ...settings, mode: "default" }); // picker changed after the prewarm: spare dropped
    console.log({ coldMs: cold, prewarmedMs: warm, settingsChangedMs: changed });
    const ok = warm < cold - 2000;
    console.log(ok ? "PASS" : "FAIL: prewarm saved less than 2 s");
    fs.rmSync(cwd, { recursive: true, force: true });
    app.exit(ok ? 0 : 1);
  } catch (e) { console.error(`FAIL: ${e.message}`); app.exit(1); }
});
