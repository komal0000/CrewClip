import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findFiles, matchFiles } from "./files";

test("the @ menu ranks names before paths and short paths first", () => {
  const files = ["src/deep/auth.test.ts", "src/auth.ts", "auth/readme.md", "lib/oauth.ts", "other.md"];
  assert.deepEqual(matchFiles(files, "Auth"), ["src/auth.ts", "src/deep/auth.test.ts", "lib/oauth.ts", "auth/readme.md"]);
  assert.deepEqual(matchFiles(files, "src\\au"), ["src/auth.ts"]);
  assert.deepEqual(matchFiles(files, "", 2), ["other.md", "src/auth.ts"]);
});

test("it lists a project with and without git, without ignored, deleted or dependency files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-files-"));
  const write = (f: string) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), ""); };
  try {
    for (const f of ["plain/a.txt", "plain/sub/b c.txt", "plain/node_modules/x.js", "plain/.hidden/y", "repo/kept.txt", "repo/gone.txt", "repo/skip.log"]) write(f);
    assert.deepEqual(await findFiles(path.join(dir, "plain"), ""), ["a.txt", "sub/b c.txt"]);
    const repo = path.join(dir, "repo"), sh = (...a: string[]) => execFileSync("git", a, { cwd: repo });
    fs.writeFileSync(path.join(repo, ".gitignore"), "*.log\n");
    sh("init", "-q"); sh("add", "-A"); fs.rmSync(path.join(repo, "gone.txt")); write("repo/untracked.txt");
    assert.deepEqual(await findFiles(repo, "t"), ["kept.txt", "untracked.txt", ".gitignore"].sort((a, b) => matchFiles([a, b], "t").indexOf(a) - matchFiles([a, b], "t").indexOf(b)));
    assert.deepEqual(await findFiles(path.join(dir, "missing"), ""), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
