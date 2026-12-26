import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KeyStore } from "./keys";
import { writeLog } from "./log";

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-keys-"));

test("API keys: saved and removed one at a time, and never written over while they cannot be read", () => {
  const dir = temp(), file = path.join(dir, "keys.bin");
  let locked = false;
  const store = new KeyStore(file, { encryptString: s => Buffer.from(s).reverse() as Buffer, decryptString: b => { if (locked) throw new Error("locked"); return Buffer.from(b).reverse().toString(); } });
  try {
    assert.deepEqual(store.read(), {});
    store.set("A", " one "); store.set("B", "two");
    assert.deepEqual(store.read(), { A: "one", B: "two" });
    locked = true;
    assert.throws(() => store.set("C", "three"), /nothing was changed/);
    locked = false;
    assert.deepEqual(store.read(), { A: "one", B: "two" });
    store.set("A", "");
    assert.deepEqual(store.read(), { B: "two" });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("the log keeps errors with their stack, starts a new file when full, and never throws", () => {
  const dir = temp(), file = path.join(dir, "logs", "crewclip.log");
  try {
    writeLog(file, "main crashed", new Error("boom"));
    assert.match(fs.readFileSync(file, "utf8"), /main crashed: Error: boom\n\s+at /);
    writeLog(file, "next", "x", 10);
    assert.match(fs.readFileSync(`${file}.old`, "utf8"), /boom/); assert.doesNotMatch(fs.readFileSync(file, "utf8"), /boom/);
    writeLog(path.join(file, "not-a-folder"), "k", "v");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
