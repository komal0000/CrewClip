import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listSessions, loadThread, saveThread, searchSessions, usageRows, Thread } from "./thread";
test("session listings and searches never hold a reader across an atomic save", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-reader-save-")), cwd = "C:\\project";
  try {
    const t: Thread = { title: "large session", updated: 1, sessions: {}, turns: [{ tool: "claude", prompt: "inspect", meta: "", items: [{ text: "x".repeat(1_000_000) }], ms: 0, exitCode: 0, stopped: false }] };
    saveThread(root, cwd, "session", t);
    for (let i = 0; i < 20; i++) {
      const readers = Promise.all([listSessions(root, cwd), searchSessions(root, [cwd], "inspect"), usageRows(root, [cwd])]);
      await new Promise(resolve => setImmediate(resolve));
      saveThread(root, cwd, "session", { ...t, updated: i });
      await readers;
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("sessions are saved, listed newest first and deleted per project", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-thread-"));
  const cwd = "C:\\Projects\\app";
  const older: Thread = {
    title: "list the files", updated: 1000,
    sessions: { claude: "0b7f9c2e-5d1a-4c3e-9f00-1a2b3c4d5e6f", opencode: "ses_ea67f9d36ffeOfZL91ph2B4qx9" },
    turns: [
      { tool: "claude", prompt: "list the files", meta: "Haiku 4.5 · Ask before edits", ms: 8200, exitCode: 0, stopped: false,
        items: [{ tool: "Bash", detail: "ls" }, { text: "Two files:\n\n- `a.ts`\n- `b.ts`" }], usage: { input: 1200, output: 80 } },
    ],
  };
  const newer: Thread = { title: "fix it", updated: 2000, sessions: {}, turns: [] };
  assert.deepEqual(await listSessions(root, cwd), []);
  saveThread(root, cwd, "s1", older);
  saveThread(root, cwd, "s2", newer);
  assert.deepEqual(loadThread(root, cwd, "s1"), older);
  assert.deepEqual(await listSessions(root, cwd), [{ id: "s2", title: "fix it", updated: 2000 }, { id: "s1", title: "list the files", updated: 1000 }]);
  assert.deepEqual(await listSessions(root, "C:\\Projects\\other"), []);
  saveThread(root, cwd, "s1", null);
  assert.equal(loadThread(root, cwd, "s1"), null);
  assert.deepEqual((await listSessions(root, cwd)).map((s) => s.id), ["s2"]);
  saveThread(root, cwd, "s1", null); // deleting an already deleted session is fine
  fs.rmSync(root, { recursive: true });
});

test("session ids can't escape the project folder", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-thread-"));
  for (const id of ["../evil", "a/b", "..", "", "x".repeat(65)])
    assert.throws(() => saveThread(root, "C:\\p", id, { title: "", updated: 0, sessions: {}, turns: [] }), /invalid session id/);
  assert.equal(loadThread(root, "C:\\p", "../../etc"), null);
  fs.rmSync(root, { recursive: true });
});

test("search finds text in any project's sessions, newest first, with a snippet around the match", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-thread-"));
  const turn = (prompt: string, reply: string, detail = "ls"): Thread["turns"][number] =>
    ({ tool: "claude", prompt, meta: "", ms: 1, exitCode: 0, stopped: false, items: [{ tool: "Bash", detail }, { text: reply }] });
  saveThread(root, "C:\\a", "s1", { title: "old", updated: 1, sessions: {}, turns: [turn("fix the parser", "Fixed the Parser bug in lexer.ts")] });
  saveThread(root, "C:\\b", "s2", { title: "new", updated: 2, sessions: {}, turns: [turn("hello", "hi", "npm run parser-test")] });
  saveThread(root, "C:\\c", "s3", { title: "parser elsewhere", updated: 3, sessions: {}, turns: [] });
  const hits = await searchSessions(root, ["C:\\a", "C:\\b"], "  PARSER ");
  assert.deepEqual(hits.map((h) => [h.cwd, h.id]), [["C:\\b", "s2"], ["C:\\a", "s1"]]); // C:\c isn't asked for
  assert.equal(hits[0].snippet, "Bash npm run parser-test");
  assert.equal(hits[1].snippet, "fix the parser"); // the prompt comes before the reply
  assert.deepEqual(await searchSessions(root, ["C:\\a"], "   "), []);
  const long = "x".repeat(200) + " needle " + "y".repeat(200);
  saveThread(root, "C:\\a", "s4", { title: "t", updated: 4, sessions: {}, turns: [turn("p", long)] });
  const [hit] = await searchSessions(root, ["C:\\a"], "needle");
  assert.ok(hit.snippet.startsWith("…") && hit.snippet.includes("needle") && hit.snippet.length < 180);
  fs.rmSync(root, { recursive: true });
});

test("usage adds up per local day, project and agent, workers under their own agent", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-thread-"));
  const day1 = new Date(2026, 9, 20, 23, 30).getTime(), day2 = new Date(2026, 9, 21, 0, 30).getTime();
  const turn = (at: number | undefined, input: number, workers?: Thread["turns"][number]["workers"]): Thread["turns"][number] =>
    ({ tool: "claude", prompt: "", meta: "", ms: 1, exitCode: 0, stopped: false, items: [], at, usage: { input, output: 1 }, workers });
  saveThread(root, "C:\\a", "s1", { title: "", updated: day2, sessions: {}, turns: [
    turn(day1, 100), turn(day1, 50, { opencode: { input: 7, output: 3 } }), turn(day2, 10), turn(undefined, 5), // no `at`: the session's day
  ] });
  const rows = (await usageRows(root, ["C:\\a"])).sort((x, y) => (x.day + x.agent).localeCompare(y.day + y.agent));
  assert.deepEqual(rows, [
    { day: "2026-10-20", cwd: "C:\\a", agent: "claude", input: 150, output: 2 },
    { day: "2026-10-20", cwd: "C:\\a", agent: "opencode", input: 7, output: 3 },
    { day: "2026-10-21", cwd: "C:\\a", agent: "claude", input: 15, output: 2 },
  ]);
  fs.rmSync(root, { recursive: true });
});

test("the session list follows saves and deletes, and rereads only changed files", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-list-")), cwd = "C:\project";
  const save = (id: string, title: string, updated: number) => saveThread(root, cwd, id, { title, updated, sessions: {}, turns: [] });
  const read = fs.readFileSync;
  let reads = 0;
  try {
    save("a", "first", 1); save("b", "other", 2);
    assert.deepEqual((await listSessions(root, cwd)).map(s => s.title), ["other", "first"]);
    fs.readFileSync = ((...args: Parameters<typeof read>) => { reads++; return read(...args); }) as typeof read;
    await listSessions(root, cwd);
    assert.equal(reads, 0);
    save("a", "renamed", 3);
    assert.deepEqual((await listSessions(root, cwd)).map(s => s.title), ["renamed", "other"]);
    assert.equal(reads, 1);
    saveThread(root, cwd, "b", null);
    assert.deepEqual((await listSessions(root, cwd)).map(s => s.id), ["a"]);
  } finally { fs.readFileSync = read; fs.rmSync(root, { recursive: true, force: true }); }
});

test("the list says which sessions are pinned", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-pins-"));
  try {
    saveThread(root, "C:\\p", "a", { title: "A", updated: 1, sessions: {}, turns: [], pinned: true });
    saveThread(root, "C:\\p", "b", { title: "B", updated: 2, sessions: {}, turns: [] });
    assert.deepEqual(await listSessions(root, "C:\\p"), [{ id: "b", title: "B", updated: 2 }, { id: "a", title: "A", updated: 1, pinned: true }]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
