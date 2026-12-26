// End-to-end check of delegation through the real app: Electron loads dist/main.js and this script calls its "run"
// handler the way the window does, approves the run_agent ask, and checks that OpenCode wrote the file and that its
// activity reached the window. Spends one short Claude (haiku) turn and one OpenCode free-model run.
// LEAD=codex runs Codex as the lead and Claude (haiku) as the worker instead.
// Run: npm run build && npx electron scripts/e2e-delegate.js
const { app, ipcMain } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const handlers = new Map();
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (ch, fn) => { handlers.set(ch, fn); return handle(ch, fn); };
require("../dist/main.js");
const { TrustStore } = require("../dist/trust");

const codexLead = process.env.LEAD === "codex";
const worker = codexLead ? { agent: "claude", model: "haiku", label: "Claude Code" } : { agent: "opencode", model: "opencode/beam-free", label: "OpenCode" };
const work = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-e2e-"));
const events = [];
let runId;
const fail = (msg) => { console.error(`FAIL: ${msg}`); app.exit(1); };
const sender = {
  isDestroyed: () => false,
  send: (_ch, ev) => {
    events.push(ev);
    if (ev.permission) {
      console.log(`ask: ${ev.permission.tool}`);
      const ok = ev.permission.tool === "mcp__crewclip__run_agent"; // approve the hand-off only, as a user would
      handlers.get("answer")({}, ev.id, ev.permission.id, { behavior: ok ? "allow" : "deny" });
    }
    if (ev.activity) for (const a of ev.activity) console.log(`activity: ${a.tool}  ${a.detail}`);
    if (ev.text) console.log(`lead: ${ev.text}`);
    if (ev.stderr) console.log(`stderr: ${ev.stderr.trim()}`);
    if (ev.exitCode !== undefined) done(ev.exitCode);
  },
};

function done(code) {
  const file = path.join(work, "e2e.txt");
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : null;
  const live = events.some((e) => e.activity?.some((a) => a.tool.startsWith(`${worker.label} ›`)));
  const reply = events.some((e) => e.activity?.some((a) => a.tool === `${worker.label} › reply` && a.detail));
  console.log({ exitCode: code, file: text, workerActivityShown: live, workerReplyShown: reply });
  // Retried: on Windows the lead's MCP server can still have the folder as its cwd for a moment after the lead exits.
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  if (code !== 0) return fail("lead exited non-zero");
  if (text !== "delegated") return fail(`e2e.txt is ${JSON.stringify(text)}`);
  if (!live) return fail("no worker activity reached the window");
  if (!reply) return fail("the worker's own reply never reached the window");
  console.log("PASS");
  app.exit(0);
}

app.whenReady().then(async () => {
  new TrustStore(path.join(app.getPath("userData"), "trusted.json")).add(work); // the window would ask the user
  setTimeout(() => fail("timed out after 5 min"), 5 * 60_000); // not unref(): an unref'd timer may never fire in Electron's main process
  const prompt = `Do not write files yourself. Call the crewclip run_agent tool once with agent "${worker.agent}", model "${worker.model}", ` +
    `cwd ${JSON.stringify(work)}, and prompt: create e2e.txt containing exactly the word delegated. Then reply in one line.`;
  const lead = codexLead ? { tool: "codex", effort: "low", mode: "workspace-write" } : { tool: "claude", model: "haiku", mode: "acceptEdits" };
  runId = await handlers.get("run")({ sender }, { ...lead, prompt, cwd: work });
  console.log(`run ${runId} started in ${work}`);
});
