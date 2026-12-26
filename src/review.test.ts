import { test } from "node:test";
import assert from "node:assert/strict";
import { workerInput } from "./workers";
import { ToolId } from "./adapters";

test("reviewer delegation stays read-only across providers even when the lead can edit", () => {
  const lead = { id: "lead", cwd: process.cwd(), threadId: "thread", turnId: "turn", tool: "claude" as const, mode: "auto" };
  for (const agent of ["claude", "codex", "gemini", "opencode"] satisfies ToolId[]) {
    const input = { agent, cwd: process.cwd(), prompt: "Review the delivered work", role: "reviewer", read_only: false };
    const reviewer = workerInput(input, lead);
    assert.equal(reviewer.read_only, true);
    assert.equal(reviewer.mode, agent === "codex" ? "read-only" : "plan");
    assert.throws(() => workerInput({ ...input, worktree: true }, lead), /Read-only/);
  }
});
