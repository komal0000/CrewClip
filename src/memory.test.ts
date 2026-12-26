import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { MemoryStore } from "./memory";
import { DesktopEngine } from "./engine";
import { RuntimePool, RuntimeRequest } from "./runtime";

const temp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-memory-")));

test("notes are text files per project: update, replace, search, remove, and hand edits", () => {
  const root = temp(), a = path.join(root, "a"), b = path.join(root, "b"), m = new MemoryStore(path.join(root, "memory"));
  fs.mkdirSync(a); fs.mkdirSync(b);
  try {
    const first = m.save(a, { title: "Tests use\nport 5433", text: "---\ntitle: forged\n---\nSee compose", proof: "docker-compose.yml:12" }, "Codex");
    assert.equal(first.title, "Tests use port 5433");
    assert.deepEqual(m.list(a), [first], "reads back what was saved, dashes in the text included");
    assert.deepEqual(m.list(b), []);
    m.save(a, { title: "Tests use port 5433", text: "new", proof: "x" }, "Claude");
    assert.equal(m.list(a).length, 1); assert.equal(m.list(a)[0].text, "new");
    m.save(a, { title: "Tests use port 5434", proof: "x", replaces: "Tests use port 5433" }, "Claude");
    assert.deepEqual(m.list(a).map(n => n.title), ["Tests use port 5434"]);
    assert.throws(() => m.save(a, { title: "y", proof: "x", replaces: "missing" }, ""), /No note/);
    assert.throws(() => m.save(a, { title: "y" }, ""), /proof/);
    assert.throws(() => m.save(a, { title: "y", text: "ghp_" + "a1".repeat(18), proof: "x" }, ""), /key or password/);
    const nepali = m.save(a, { title: "रकम नेपाली अंकमा देखाउने", proof: "the user said so" }, "you");
    assert.match(m.search(a, "नेपाली"), /रकम/); assert.doesNotMatch(m.search(a, "नेपाली"), /5434/); assert.match(m.search(a, "zzz"), /No note/);
    assert.throws(() => m.remove(a, "../../secret"), /gone/);
    m.remove(a, nepali.id); assert.equal(m.list(a).length, 1);
    const dir = path.join(root, "memory", fs.readdirSync(path.join(root, "memory"))[0]);
    fs.writeFileSync(path.join(dir, "mine.md"), "\uFEFFplain text\r\nby hand");
    assert.deepEqual(m.list(a).filter(n => n.id === "mine").map(n => [n.title, n.text]), [["mine", "plain text\nby hand"]]);
    for (let i = 0; i < 60; i++) m.save(a, { title: `${i} ${"long ".repeat(25)}`, proof: "x" }, "");
    const brief = m.brief(a, true);
    assert.ok(brief.length < 5500, String(brief.length)); assert.match(brief, /older ones: use search_memory/);
    assert.equal(m.brief(b, false), "", "nothing to say costs nothing");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a note one agent saves reaches other agents' new chats and workers, and never restarts an open chat", async () => {
  const root = temp(), seen: RuntimeRequest[] = [];
  const pool = new RuntimePool({ room: () => 3, spawn: (tool, args, opts) => {
    const config = args.indexOf("--mcp-config");
    return spawn(process.execPath, [path.join(__dirname, "../scripts/runtime-fixture.cjs"), tool, ...(config < 0 ? [] : [args[config + 1].replace(/^"|"$/g, "")])], { ...opts, shell: false });
  } });
  const get = pool.get.bind(pool); pool.get = (req, configure) => { seen.push(req); return get(req, configure); };
  const engine = new DesktopEngine({ root, pool, envFor: () => ({ ...process.env, HOME: root, USERPROFILE: root }), instructions: () => "", executable: process.execPath, mcpPath: path.join(__dirname, "mcp.js") });
  const send = (tool: "claude" | "codex" | "gemini", prompt: string, threadId: string) => new Promise<string>((resolve, reject) => {
    let text = "";
    engine.run({ tool, cwd: root, prompt, threadId }, e => { text += e.text ?? ""; if (e.exitCode === 0) resolve(text); else if (e.exitCode !== undefined) reject(new Error(text)); });
  });
  try {
    const reply = await send("claude", "remember Deploys need the VPN", "one");
    assert.match(reply, /Saved: Deploys need the VPN[\s\S]*Proof: README\.md:1\nSaved \d{4}-\d\d-\d\d by Claude/);
    assert.match(await send("claude", "again", "one"), /again:2$/, "the same process answers");
    assert.doesNotMatch(seen.at(-1)!.instructions!, /VPN/);
    engine.rules.save([{ work: "Reviews", agent: "claude", model: "haiku" }]);
    await send("claude", "still here", "one");
    assert.equal(seen.at(-1)!.instructions, seen[0].instructions, "an open chat keeps its rules too, so its agent is not restarted");
    await send("codex", "hello", "two");
    assert.match(seen.at(-1)!.instructions!, /- Deploys need the VPN/);
    assert.match(seen.at(-1)!.instructions!, /- Reviews: agent=claude, model=haiku/);
    const gemini = await send("gemini", "hello", "three");
    assert.match(gemini, /- Deploys need the VPN \(proof: README\.md:1\)[\s\S]*Current user task:\nhello/); assert.doesNotMatch(gemini, /save_memory/, "it has no such tool");
    const turnId = engine.tasks.load(root, "one")!.turns[0].turnId!;
    const w = engine.delegateTask({ cwd: root, threadId: "one", parentTurnId: turnId, agent: "codex", prompt: "Review", role: "reviewer", worktree: false, requestId: "r" });
    await engine.workers.wait(w.lead.id, [w.id], 60000);
    assert.doesNotMatch(seen.at(-1)!.instructions!, /helper rules/, "a worker cannot delegate");
    assert.match(seen.at(-1)!.instructions!, /- Deploys need the VPN/);
  } finally { await engine.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});
