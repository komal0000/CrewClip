import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { DesktopEngine } from "./engine";
import { RuntimePool } from "./runtime";
import { SetupStore } from "./setup";

test("worker setup: saved per project, cleared, and refused when it is not one line", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-setup-")), store = new SetupStore(root);
  try {
    assert.equal(store.get(root), "");
    assert.equal(store.save(root, " npm ci "), "npm ci"); store.save(path.join(root, "other"), "composer install");
    assert.equal(new SetupStore(root).get(path.join(root, "x", "..")), "npm ci", "the same folder typed another way");
    for (const bad of [undefined, 1, "a\nb", "x".repeat(1001)]) assert.throws(() => store.save(root, bad), /one line/);
    store.save(root, ""); assert.equal(store.get(root), ""); assert.equal(store.get(path.join(root, "other")), "composer install");
    fs.writeFileSync(path.join(root, "worker-setup.json"), "{");
    assert.throws(() => store.save(root, "npm ci"), "a damaged file is not replaced");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("worker setup: runs in a new worktree before the worker, once, without keys; a failure starts no worker", async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-setup-")));
  const home = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = root; // worktrees land under ~/.crewclip
  const repo = (name: string) => {
    const dir = path.join(root, name), sh = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir });
    fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".gitignore"), "ready.txt\n"); fs.writeFileSync(path.join(dir, "sub", "a.txt"), "a");
    sh("init", "-q"); sh("add", "-A"); sh("commit", "-qm", "base");
    return dir;
  };
  const spawned: { cwd: string; ready: boolean }[] = [];
  const pool = new RuntimePool({ room: () => 3, spawn: (tool, _args, opts) => {
    spawned.push({ cwd: String(opts.cwd), ready: fs.existsSync(path.join(String(opts.cwd), "ready.txt")) });
    return spawn(process.execPath, [path.join(__dirname, "../scripts/runtime-fixture.cjs"), tool], { ...opts, shell: false });
  } });
  const engine = new DesktopEngine({ root, pool, envFor: () => ({ ...process.env, ANTHROPIC_API_KEY: "secret" }), instructions: () => "", executable: process.execPath, mcpPath: path.join(__dirname, "mcp.js") });
  try {
    const project = repo("project"), other = repo("other");
    const lead = engine.leadFor({ tool: "claude", cwd: project, prompt: "lead", threadId: "s", turnId: "t" });
    const run = async (cwd: string, worktree = true) => {
      const { id } = engine.workers.start(lead, { agent: "claude", cwd, prompt: "hello", worktree });
      await engine.workers.wait(lead.id, [id], 60_000);
      return engine.workers.get(lead.id, id);
    };
    engine.setup.save(project, `node -e "fs.appendFileSync('ready.txt', [process.env.CREWCLIP_PROJECT, process.env.ANTHROPIC_API_KEY || 'no key'].join('|') + ';')"`);
    // Sent to a subfolder, but the command is the project's, so it runs in the copy of the project's folder.
    const w = await run(path.join(project, "sub"));
    assert.equal(w.status, "done", w.error ?? w.reply);
    const ready = path.join(w.worktreeInfo!.dir, "ready.txt");
    assert.equal(fs.readFileSync(ready, "utf8"), `${project}|no key;`);
    assert.equal(fs.existsSync(path.join(project, "ready.txt")), false);
    engine.workers.send(lead.id, w.id, "again");
    await engine.workers.wait(lead.id, [w.id], 60_000);
    assert.equal(fs.readFileSync(ready, "utf8"), `${project}|no key;`, "a follow-up does not set up again");

    assert.equal((await run(project)).status, "done");
    assert.equal(spawned.at(-1)!.ready, true, "set up before the agent starts");
    assert.equal((await run(other)).status, "done");
    assert.equal(spawned.at(-1)!.ready, false, "another repository goes without this project's command");
    assert.equal((await run(project, false)).status, "done");
    assert.equal(fs.existsSync(path.join(project, "ready.txt")), false, "no worktree, no setup");

    const before = spawned.length;
    engine.setup.save(project, `node -e "console.error('no network'); process.exit(3)"`);
    const failed = await run(project);
    assert.equal(failed.status, "error"); assert.match(failed.reply, /^\[setup .* failed with exit code 3:\nno network\]\n\nThe worker did not start/);
    assert.equal(spawned.length, before);

    engine.setup.save(project, `node -e "setTimeout(() => {}, 60000)"`);
    const { id } = engine.workers.start(lead, { agent: "claude", cwd: project, prompt: "hello", worktree: true });
    const deadline = Date.now() + 30_000;
    while (!engine.workers.get(lead.id, id).progress?.doing?.startsWith("setup")) { if (Date.now() > deadline) throw Error("Setup did not start"); await new Promise(r => setTimeout(r, 20)); }
    engine.workers.stop(lead.id, id);
    await engine.workers.wait(lead.id, [id], 20_000);
    assert.equal(engine.workers.get(lead.id, id).status, "interrupted"); assert.equal(spawned.length, before, "Stop during setup starts no worker");
  } finally {
    await engine.close();
    for (const [k, v] of Object.entries(home)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});
