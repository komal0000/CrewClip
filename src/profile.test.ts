import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { profileFolder } from "./profile";

test("an OpenClip user keeps their folder; everyone else, and a chosen folder, is left alone", () => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-profile-"));
  const old = path.join(appData, "openclip"), current = path.join(appData, "CrewClip"), chosen = path.join(appData, "chosen");
  try {
    assert.equal(profileFolder(current), current);
    fs.mkdirSync(old);
    assert.equal(profileFolder(current), current, "a folder without chats is not ours");
    fs.mkdirSync(path.join(old, "threads")); fs.mkdirSync(current);
    assert.equal(profileFolder(current), old, "even after Electron made the new folder");
    assert.equal(profileFolder(chosen), chosen);
  } finally { fs.rmSync(appData, { recursive: true, force: true }); }
});
