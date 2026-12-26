// Live benchmark: small paid provider calls. --self-test never starts a CLI.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { adapters, parseLine, permissionReply } = require("../dist/adapters");
const { spawnCli, killTree } = require("../dist/probe");
const { RuntimePool } = require("../dist/runtime");
const { WorkerManager } = require("../dist/workers");
const { executeManagedWorker, workerEnv } = require("../dist/mcp");
const prompt = "Reply with exactly OK. Do not use tools.";
const summary = values => {
  const sorted = [...values].sort((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)], min: sorted[0], max: sorted.at(-1) };
};
if (process.argv.includes("--self-test")) {
  assert.deepEqual(summary([9, 3, 7, 1, 5]), { median: 5, min: 1, max: 9 });
  console.log("PASS: benchmark summary; no provider calls");
} else if (!process.argv.includes("--live")) {
  console.error("Use --live to measure real provider calls, or --self-test for the local check.");
  process.exitCode = 1;
} else void main().catch(e => { console.error(e); process.exitCode = 1; });

async function treeMemory(pid) {
  if (process.platform !== "win32" || !Number.isInteger(pid)) return null;
  const script = `$all=Get-CimInstance Win32_Process; $ids=[System.Collections.Generic.HashSet[int]]::new(); [void]$ids.Add(${pid}); do { $added=$false; foreach($p in $all){if($ids.Contains([int]$p.ParentProcessId) -and $ids.Add([int]$p.ProcessId)){$added=$true}} }while($added); $processes=@(Get-Process -Id @($ids) -ErrorAction SilentlyContinue); @{processCount=$processes.Count;workingSetBytes=($processes|Measure-Object WorkingSet64 -Sum).Sum;privateBytes=($processes|Measure-Object PrivateMemorySize64 -Sum).Sum}|ConvertTo-Json -Compress`;
  return new Promise(resolve => execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 20_000 }, (err, out) => {
    try { resolve(err ? null : JSON.parse(out)); } catch { resolve(null); }
  }));
}
function legacy(tool, cwd, model, session) {
  const t0 = performance.now();
  const a = adapters[tool];
  const child = spawnCli(a.bin, a.args({ model, sessionId: session, mode: tool === "claude" ? "plan" : "read-only" }), { cwd, env: workerEnv(process.env, {}, a.keys), windowsHide: true });
  return new Promise((resolve, reject) => {
    let buf = "", reply = "", first, sessionId, stderr = "";
    const timer = setTimeout(() => { killTree(child); reject(new Error("Legacy CLI timed out")); }, 120_000);
    child.stdout.setEncoding("utf8").on("data", d => {
      buf += d; const lines = buf.split("\n"); buf = lines.pop();
      for (const line of lines) {
        const e = parseLine(line);
        if (e.sessionId) sessionId = e.sessionId;
        if (e.text) { first ??= performance.now() - t0; reply += e.text; }
        if (e.permission) child.stdin.write(permissionReply(e.permission, { behavior: "deny" }));
        if (e.done && a.stdin) child.stdin.end();
        if (e.error) stderr += e.error;
      }
    });
    child.stdin.on("error", () => {});
    child.stderr.on("data", d => stderr = (stderr + d).slice(-2000));
    child.on("error", reject);
    child.on("close", code => {
      clearTimeout(timer);
      if (code !== 0 || first === undefined || !/^OK[.!]?$/i.test(reply.trim())) reject(new Error(`${tool} legacy failed (${code}): ${stderr || reply}`));
      else resolve({ firstTextMs: Math.round(first), totalMs: Math.round(performance.now() - t0), sessionId, reply });
    });
    if (a.stdin) child.stdin.write(a.stdin(prompt)); else child.stdin.end(prompt);
  });
}
async function main() {
  const selected = process.argv.find(x => x.startsWith("--tools="))?.slice(8).split(",") ?? ["claude", "codex"];
  assert.ok(selected.every(t => ["claude", "codex"].includes(t)), "Only Claude and Codex have persistent transports");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-benchmark-"));
  const report = { measuredAt: new Date().toISOString(), node: process.version, platform: process.platform, trials: 5,
    scope: "Native worker dispatch to first text and completion: legacy per-turn CLI versus persistent worker follow-ups. Excludes Electron rendering and MCP pipe transit. Prime calls excluded from warm statistics. Memory is idle retained process-tree memory, not peak memory. Both sides resume their own native conversation. Provider/network variation limits attribution.", results: [], failures: 0 };
  try {
    for (const tool of selected) {
      const cwd = path.join(root, tool); fs.mkdirSync(cwd);
      const model = tool === "claude" ? "haiku" : undefined;
      const pool = new RuntimePool(); let activeRow, rootPid, workerId, oldSession, nativeSpawns = 0;
      const lead = { id: `bench-${tool}`, cwd, threadId: "benchmark", turnId: "benchmark" };
      const manager = new WorkerManager({ execute: (w, emit, signal) => executeManagedWorker(pool, w, workerEnv(process.env, {}, adapters[tool].keys), signal,
        r => { if (rootPid !== r.child.pid) nativeSpawns++; rootPid = r.child.pid; }, e => {
          if (e.text && activeRow.firstTextMs === undefined) activeRow.firstTextMs = Math.round(performance.now() - activeRow.started);
          emit(e);
        }) });
      const rows = [];
      const run = async (side, prime) => {
        if (side === "legacy-cli") {
          const result = await legacy(tool, cwd, model, oldSession); oldSession = result.sessionId;
          rows.push({ side, prime, firstTextMs: result.firstTextMs, totalMs: result.totalMs });
        } else {
          activeRow = { side, prime, started: performance.now() };
          if (!workerId) workerId = manager.start(lead, { agent: tool, cwd, prompt, model, read_only: true }).id;
          else manager.send(lead.id, workerId, prompt);
          const deadline = Date.now() + 120_000; let worker;
          do { [worker] = await manager.wait(lead.id, [workerId], 30_000); if (Date.now() > deadline) throw new Error("Persistent worker timed out"); }
          while (["queued", "running", "waiting"].includes(worker.status));
          if (worker.status !== "done" || !/^OK[.!]?$/i.test(worker.reply.trim()) || activeRow.firstTextMs === undefined)
            throw new Error(`${tool} persistent worker failed: ${worker.error || worker.reply}`);
          rows.push({ side, prime, firstTextMs: activeRow.firstTextMs, totalMs: Math.round(performance.now() - activeRow.started) });
        }
        console.log(JSON.stringify({ tool, ...rows.at(-1) }));
      };
      try {
        await run("legacy-cli", true); await run("persistent-worker", true);
        for (let trial = 0; trial < 5; trial++) for (const side of trial % 2 ? ["persistent-worker", "legacy-cli"] : ["legacy-cli", "persistent-worker"]) await run(side, false);
        report.results.push({ tool, model: model ?? "provider default", rows, nativeSpawns, legacySpawns: 6,
          idleRetainedProcesses: await treeMemory(rootPid),
          summaries: Object.fromEntries(["legacy-cli", "persistent-worker"].map(side => [side, {
            firstTextMs: summary(rows.filter(r => r.side === side && !r.prime).map(r => r.firstTextMs)),
            totalMs: summary(rows.filter(r => r.side === side && !r.prime).map(r => r.totalMs)),
          }])) });
      } catch (e) { report.failures++; report.results.push({ tool, rows, error: String(e) }); throw e; }
      finally { const stopped = manager.close(); await pool.close(); await stopped; }
    }
  } finally {
    const out = path.resolve(".taste-skill/runtime-benchmark.json"); fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify(report, null, 2));
    console.log(`Report: ${out}`);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}
