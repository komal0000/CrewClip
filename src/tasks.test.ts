import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TaskStore } from "./tasks";
import { saveThread } from "./thread";

test("accepted intent, partial output and native session survive restart and stale renderer saves", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-tasks-"));
  try {
    const create = () => new TaskStore(path.join(root, "tasks"), path.join(root, "threads"));
    const store = create();
    const req = { tool: "codex" as const, cwd: root, threadId: "thread", turnId: "turn", prompt: "preserve me", files: [path.join(root, "image.png")], mode: "read-only" };
    const task = store.accept(req);
    store.dispatch(task); store.event(task, { text: "partial", sessionId: "native", usage: { input: 2, output: 1 } });
    assert.throws(() => store.accept(req), /already accepted/);
    store.flush();
    const restarted = create();
    const saved = restarted.load(root, "thread")!;
    assert.equal(saved.turns[0].prompt, req.prompt);
    assert.equal(saved.turns[0].interrupted, true);
    assert.deepEqual(saved.turns[0].items, [{ text: "partial" }]);
    assert.equal(saved.sessions.codex, "native");
    assert.deepEqual(saved.turns[0].files, req.files);
    restarted.saveThread(root, "thread", { title: "old renderer", updated: 1, sessions: {}, turns: [], queue: [{ id: "turn", tool: "codex", prompt: req.prompt, meta: "" }] });
    assert.equal(restarted.load(root, "thread")!.turns.length, 1);
    assert.deepEqual(restarted.load(root, "thread")!.queue, []);
    const stale = restarted.load(root, "thread")!;
    stale.turns[0].stopped = false; stale.turns[0].interrupted = false; stale.turns[0].exitCode = 0;
    restarted.saveThread(root, "thread", stale);
    assert.equal(restarted.load(root, "thread")!.turns[0].interrupted, true);
    assert.equal(restarted.load(root, "thread")!.turns[0].exitCode, 130);
    assert.equal(restarted.load(os.tmpdir(), "thread"), null);
    restarted.saveThread(root, "thread", null);
    assert.equal(create().load(root, "thread"), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("launch saves a finished turn a crash left out, drops its journal, and later launches write nothing", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-settle-"));
  try {
    const tasks = path.join(root, "tasks"), threads = path.join(root, "threads");
    const create = () => new TaskStore(tasks, threads);
    const store = create();
    const req = { tool: "codex" as const, cwd: root, threadId: "thread", prompt: "p", mode: "read-only" };
    store.finish(store.accept({ ...req, turnId: "good" }), 0, false);
    store.finish(store.accept({ ...req, turnId: "bad" }), 1, false);
    saveThread(threads, root, "thread", { title: "t", updated: 1, sessions: {}, turns: [] }); // the crash: journals written, session not
    const launched = create();
    assert.deepEqual(launched.load(root, "thread")!.turns.map(t => t.turnId), ["good", "bad"]);
    assert.deepEqual(launched.forThread(root, "thread").map(t => t.status), ["error"], "a failed turn stays in the work list");
    assert.equal(fs.readdirSync(tasks).length, 1);
    const file = path.join(threads, fs.readdirSync(threads)[0], "thread.json"), stamp = fs.statSync(file).mtimeMs;
    create();
    assert.equal(fs.statSync(file).mtimeMs, stamp);
    assert.deepEqual(create().load(root, "thread")!.turns.map(t => t.turnId), ["good", "bad"]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
