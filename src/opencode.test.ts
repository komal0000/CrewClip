import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { opencodeUsage } from "./opencode";

test("an OpenCode turn counts every model call since it began, its subagents' too", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-usage-")), env = { USERPROFILE: home };
  try {
    assert.equal(opencodeUsage(env, "s", 0), undefined, "no database");
    const dir = path.join(home, ".local/share/opencode"); fs.mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, "opencode.db"));
    db.exec("create table session (id text, parent_id text); create table message (session_id text, time_created integer, data text); insert into session values ('s', null), ('child', 's'), ('other', null)");
    const add = db.prepare("insert into message values (?, ?, ?)");
    const call = (session: string, at: number, input: number) => add.run(session, at, JSON.stringify({ role: "assistant", tokens: { input, output: 2, reasoning: 3, cache: { read: 100, write: 1 } } }));
    call("s", 5, 1000); call("s", 10, 10); call("s", 11, 20); call("child", 12, 30); call("other", 12, 5000);
    add.run("s", 10, JSON.stringify({ role: "user" }));
    db.close();
    assert.deepEqual(opencodeUsage(env, "s", 10), { input: 60 + 3 * 101, output: 15 });
    assert.equal(opencodeUsage(env, "s", 99), undefined, "nothing stored yet: the reported number stands");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
