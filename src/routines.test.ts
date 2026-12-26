import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RoutineManager } from "./routines";
test("main routines never overlap themselves, cap execution and persist interruption without replay", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-routines-"));
  const callbacks: ((code: number | null) => void)[] = [];
  try {
    const file = path.join(root, "routines.json");
    const budgets: (number | undefined)[] = [];
    const manager = new RoutineManager(file, (req, done) => { budgets.push(req.budgetRemaining); callbacks.push(done); });
    manager.configure({ projects: [root], budget: 5000 });
    const r = { id: "one", name: "test", cwd: root, tool: "claude", prompt: "work", every: "hour", at: "00:00", enabled: true, since: 0, settings: {}, history: [] };
    manager.replace([r, { ...r, id: "two" }, { ...r, id: "three" }]);
    manager.run("one"); manager.run("one"); manager.run("two"); manager.run("three");
    assert.equal(callbacks.length, 2);
    assert.deepEqual(budgets, [5000, 5000]);
    manager.replace(manager.list()); callbacks[0](0);
    assert.equal(manager.list()[0].history[0].exitCode, 0);
    manager.run("one"); assert.equal(callbacks.length, 3);
    let replay = 0;
    const restart = new RoutineManager(file, () => { replay++; });
    assert.equal(replay, 0); assert.equal(restart.list()[0].history[0].interrupted, true);
    assert.throws(() => restart.replace([{ ...r, at: "25:65" }]), /Invalid routine/);
    restart.configure({ projects: [], budget: 5000 });
    assert.throws(() => restart.run("one"), /sidebar/);
    restart.tick(Date.now() + 3600_000); assert.equal(replay, 0);
    restart.replace([]); restart.initialize([r]); assert.deepEqual(restart.list(), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
