import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TrustStore } from "./trust";
import { spawnCli } from "./probe";
import { git } from "./git";

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-trust-"));

test("a folder is trusted only once the user said so, however its path is typed; a damaged list trusts nothing", () => {
  const root = temp(), file = path.join(root, "trusted.json"), project = path.join(root, "project"), sub = path.join(project, "sub");
  try {
    fs.mkdirSync(sub, { recursive: true });
    const store = new TrustStore(file);
    assert.equal(store.has(project), false);
    store.add(project);
    assert.equal(new TrustStore(file).has(path.join(sub, "..")), true);
    assert.equal(store.has(sub), false);
    fs.symlinkSync(root, path.join(project, "link"), "junction");
    assert.equal(store.has(path.join(project, "link")), false, "a link inside a trusted folder does not carry the trust out of it");
    fs.writeFileSync(file, "{broken");
    assert.equal(store.has(project), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a new or changed command file in a trusted folder, or above it, needs a new yes; the user's own Always allow does not", () => {
  const root = temp(), project = path.join(root, "project"), copy = path.join(root, "copy"), store = new TrustStore(path.join(root, "trusted.json"));
  const write = (file: string, text: unknown) => { const f = path.join(root, file); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof text === "string" ? text : JSON.stringify(text)); };
  const changed = () => store.pending(project)?.changed;
  try {
    write("project/.claude/settings.json", { hooks: { Stop: [] } }); fs.mkdirSync(copy);
    assert.deepEqual(store.pending(project), { known: false, changed: [".claude/settings.json"], commands: store.pending(project)!.commands });
    store.add(project); assert.equal(changed(), undefined);
    write("project/.claude/settings.local.json", { permissions: { allow: ["Bash(npm test)"] } }); assert.equal(changed(), undefined);
    write("project/README.md", "text"); assert.equal(changed(), undefined);
    for (const [file, text] of [["project/.claude/settings.local.json", { permissions: { allow: [] }, hooks: { SessionStart: [] } }], ["project/.claude/settings.json", { hooks: { Stop: [{}] } }],
      ["project/.claude/hooks/a/run.sh", "x"], ["project/.mcp.json", "{}"], ["project/.opencode/plugin/p.js", "x"], ["project/.gemini/settings.json", "{}"], [".mcp.json", "{\"above\": 1}"]] as const) {
      write(file, text);
      assert.deepEqual(changed(), [file.replace("project/", "")], file);
      store.add(project); assert.equal(changed(), undefined);
    }
    const asked = store.pending(copy)!; write("copy/.mcp.json", "{ }"); store.add(copy, asked.commands);
    assert.deepEqual(store.pending(copy)?.changed, [".mcp.json"], "a file that changed while the question was open is not trusted with it");
    write("copy/.mcp.json", "{}"); assert.equal(store.has(copy, project), true, "a copy of the project goes by the project's trust");
    write("copy/opencode.json", "{}"); assert.equal(store.has(copy, project), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a program in the project folder never runs in place of the real one", { skip: process.platform !== "win32" }, async () => {
  const root = temp();
  try {
    fs.writeFileSync(path.join(root, "crewclip-planted.cmd"), "@echo ran> \"%~dp0marker.txt\"\r\n");
    fs.copyFileSync(path.join(process.env.SystemRoot!, "System32", "whoami.exe"), path.join(root, "git.exe"));
    const code = await new Promise(resolve => spawnCli("crewclip-planted", [], { cwd: root }).once("close", resolve));
    assert.notEqual(code, 0); assert.equal(fs.existsSync(path.join(root, "marker.txt")), false);
    assert.match((await git(root, ["--version"])).out, /^git version/);
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); }
});
