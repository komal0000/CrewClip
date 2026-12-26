import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { snapshot, stage, changesSince, restore } from "./git";

test("a run's changes: edits and new files since the snapshot, without touching the real index", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-diff-"));
  const sh = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
  try {
    fs.writeFileSync(path.join(repo, "a.txt"), "one\ntwo\n");
    sh("init", "-q"); sh("config", "user.name", "t"); sh("config", "user.email", "t@t"); sh("add", "-A"); sh("commit", "-qm", "base");
    fs.writeFileSync(path.join(repo, "dirty.txt"), "was here before the run\n"); // not part of the run's changes
    const before = await snapshot(repo);
    assert.ok(before);
    assert.equal(await changesSince(repo, before!), undefined);

    fs.writeFileSync(path.join(repo, "a.txt"), "one\nTWO\n");
    fs.writeFileSync(path.join(repo, "new.txt"), "made by the agent\n");
    const diff = (await changesSince(repo, before!))!.diff!;
    assert.match(diff, /^diff --git a\/a\.txt b\/a\.txt[\s\S]*-two\n\+TWO/m);
    assert.match(diff, /^diff --git a\/new\.txt b\/new\.txt[\s\S]*\+made by the agent/m);
    assert.doesNotMatch(diff, /dirty\.txt/);
    assert.equal(sh("status", "--porcelain"), " M a.txt\n?? dirty.txt\n?? new.txt\n"); // nothing staged

    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-nogit-"));
    assert.equal(await snapshot(outside), undefined);
    fs.rmSync(outside, { recursive: true, force: true });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("a file changed after staging is not in the snapshot, even while write-tree is still running", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-stage-"));
  const sh = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
  try {
    fs.writeFileSync(path.join(repo, "a.txt"), "before\n");
    sh("init", "-q"); sh("config", "user.name", "t"); sh("config", "user.email", "t@t"); sh("add", "-A"); sh("commit", "-qm", "base");
    const staged = await stage(repo);
    fs.writeFileSync(path.join(repo, "a.txt"), "after\n");
    const diff = (await changesSince(repo, (await staged!.tree)!))!.diff!;
    assert.match(diff, /-before\n\+after/);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test("the cached index path follows a repository created inside the folder", async () => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-nested-")), inner = path.join(outer, "inner"), alias = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-alias-"));
  const sh = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" });
  try {
    fs.mkdirSync(inner); fs.writeFileSync(path.join(inner, "a.txt"), "a\n"); fs.writeFileSync(path.join(outer, "other.txt"), "o\n");
    sh(outer, "init", "-q"); sh(outer, "add", "-A");
    assert.ok(await snapshot(inner));
    fs.symlinkSync(inner, path.join(alias, "link"), "junction"); assert.ok(await snapshot(path.join(alias, "link")), "a linked folder is in the repository it points to");
    sh(inner, "init", "-q");
    const tree = (await snapshot(inner))!;
    assert.deepEqual(sh(inner, "ls-tree", "--name-only", tree).trim().split("\n"), ["a.txt"]);
  } finally { fs.rmSync(alias, { recursive: true, force: true }); fs.rmSync(outer, { recursive: true, force: true }); }
});

for (const autocrlf of ["false", "true"]) test(`undo puts a turn's files back, redo returns them, and edits made since stay (core.autocrlf=${autocrlf})`, async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-undo-")), sub = path.join(repo, "sub dir");
  const sh = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
  const at = (f: string) => path.join(repo, f), read = (f: string) => fs.existsSync(at(f)) ? fs.readFileSync(at(f)).toString("latin1") : null;
  const eol = autocrlf === "true" ? "\r\n" : "\n", lines = (...l: string[]) => l.map((x) => x + eol).join("");
  const names = ["edited.txt", "binary.bin", "latin1.txt", "removed.txt", "new/made.txt", "sub dir/नमस्ते file.txt", "user.txt"];
  const state = () => Object.fromEntries(names.map((f) => [f, read(f)]));
  try {
    fs.mkdirSync(sub);
    sh("init", "-q"); // a user's own settings must not break it
    fs.appendFileSync(at(".git/config"), `[user]\nname = t\nemail = t@t\n[core]\nautocrlf = ${autocrlf}\n[diff]\nnoprefix = true\ncontext = 0\n[apply]\nwhitespace = error\n`);
    fs.writeFileSync(at("edited.txt"), lines("1", "2", "3", "4", "5", "6", "7", "8", "9"));
    fs.writeFileSync(at("binary.bin"), Buffer.from([0, 255, 1, 254, 10, 13, 0]));
    fs.writeFileSync(at("latin1.txt"), Buffer.from(lines("caf\xe9"), "latin1"));
    fs.writeFileSync(at("removed.txt"), lines("keep me"));
    fs.writeFileSync(at("sub dir/नमस्ते file.txt"), lines("old"));
    sh("add", "-A"); sh("commit", "-qm", "base");
    fs.writeFileSync(at("user.txt"), lines("not committed yet"));
    const start = state(), before = (await snapshot(sub))!;
    fs.writeFileSync(at("edited.txt"), lines("1", "TWO  ", "3", "4", "5", "6", "7", "8", "9"));
    fs.writeFileSync(at("binary.bin"), Buffer.from([0, 9, 9, 9]));
    fs.writeFileSync(at("latin1.txt"), Buffer.from(lines("caf\xe9", "\xfcber"), "latin1"));
    fs.rmSync(at("removed.txt")); fs.mkdirSync(at("new")); fs.writeFileSync(at("new/made.txt"), lines("made"));
    fs.writeFileSync(at("sub dir/नमस्ते file.txt"), lines("new"));
    const end = state(), { trees } = (await changesSince(sub, before))!, index = sh("ls-files", "-s");
    await restore(sub, trees[1], trees[0]);
    assert.deepEqual(state(), start); assert.equal(sh("ls-files", "-s"), index, "the real index is not touched");
    await restore(sub, trees[0], trees[1]);
    assert.deepEqual(state(), end);

    fs.writeFileSync(at("edited.txt"), lines("1", "TWO  ", "3", "4", "5", "6", "7", "8", "NINE")); // the user, elsewhere in the same file
    await restore(sub, trees[1], trees[0]);
    assert.equal(read("edited.txt"), lines("1", "2", "3", "4", "5", "6", "7", "8", "NINE"));
    await restore(sub, trees[0], trees[1]);
    fs.writeFileSync(at("edited.txt"), lines("1", "two, my way", "3")); // and now on the same lines
    const mine = state();
    await assert.rejects(restore(sub, trees[1], trees[0]), /edited since: edited\.txt$/);
    assert.deepEqual(state(), mine, "nothing changes when an edit is in the way");
    await assert.rejects(restore(sub, "0".repeat(40), trees[0]), /no longer has the saved copy/);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test("an undo that cannot write one file leaves every file as it was", { skip: process.platform !== "win32" }, async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-locked-")), at = (f: string) => path.join(repo, f);
  const state = () => Object.fromEntries(fs.readdirSync(repo).filter((f) => f !== ".git").map((f) => [f, fs.readFileSync(at(f), "utf8")]));
  let holder: ReturnType<typeof spawn> | undefined;
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    for (const f of ["a.txt", "b.txt", "removed.txt", "z.txt"]) fs.writeFileSync(at(f), "old\n");
    const before = (await snapshot(repo))!;
    for (const f of ["a.txt", "b.txt", "z.txt", "made.txt"]) fs.writeFileSync(at(f), "new\n");
    fs.rmSync(at("removed.txt"));
    const { trees } = (await changesSince(repo, before))!, mine = state();
    // Another program reads b.txt and lets nobody write or delete it.
    holder = spawn("powershell", ["-NoProfile", "-Command", `$f = [IO.File]::Open('${at("b.txt")}', 'Open', 'Read', 'Read'); 'held'; Start-Sleep 60`], { stdio: ["ignore", "pipe", "inherit"] });
    await once(holder.stdout!, "data");
    await assert.rejects(restore(repo, trees[1], trees[0]), /left as they were/);
    assert.deepEqual(state(), mine);
  } finally {
    if (holder) { holder.kill(); await once(holder, "exit"); }
    fs.rmSync(repo, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test("undo refuses a change inside a nested repository, which it cannot put back", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-inner-")), inner = path.join(repo, "inner");
  const commit = () => { for (const a of [["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"]]) execFileSync("git", a, { cwd: inner }); };
  try {
    fs.mkdirSync(inner);
    for (const cwd of [repo, inner]) execFileSync("git", ["init", "-q"], { cwd });
    fs.writeFileSync(path.join(inner, "x"), "1\n"); fs.writeFileSync(path.join(repo, "a.txt"), "old\n"); commit();
    const before = (await snapshot(repo))!;
    fs.writeFileSync(path.join(inner, "x"), "2\n"); fs.writeFileSync(path.join(repo, "a.txt"), "new\n"); commit();
    const { trees } = (await changesSince(repo, before))!;
    await assert.rejects(restore(repo, trees[1], trees[0]), /inner is a Git repository of its own/);
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "new\n");
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});
