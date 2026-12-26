import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RuleStore } from "./rules";

test("helper rules: saved, checked, and told to every lead", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-rules-")), store = new RuleStore(root);
  try {
    assert.deepEqual(store.list(), []); assert.equal(store.brief("claude"), "");
    store.save([{ work: " Write\ntests ", agent: "codex", model: "gpt-x", effort: "low", extra: 1 }, { work: "Search", agent: "opencode", model: "a/free" }, { work: "Plan", agent: "claude" }]);
    assert.deepEqual(new RuleStore(root).list()[0], { work: "Write tests", agent: "codex", model: "gpt-x", effort: "low" });
    assert.match(store.brief("claude"), /- Write tests: agent=codex, model=gpt-x, effort=low\n- Search: agent=opencode, model=a\/free$/, "its own default model needs no worker");
    assert.match(store.brief("codex"), /- Search: agent=opencode, model=a\/free\n- Plan: agent=claude$/, "a lead that needs the user's approval for it is told too");
    for (const bad of [[{ work: "", agent: "codex" }], [{ work: "x", agent: "nobody" }], [{ work: "x", agent: "codex", model: "a & b" }], [{ work: "x", agent: "codex" }, { work: "X", agent: "claude" }], "x"])
      assert.throws(() => store.save(bad));
    assert.equal(store.list().length, 3, "a refused table changes nothing");
    fs.writeFileSync(path.join(root, "helper-rules.json"), JSON.stringify([{ work: "x", agent: "removed-agent" }, { work: "y", agent: "codex" }]));
    assert.deepEqual(store.list(), [{ work: "y", agent: "codex" }]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
