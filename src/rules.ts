import fs from "node:fs";
import path from "node:path";
import { isArgFor, isToolId, ToolId } from "./adapters";
import { atomicJSON } from "./atomic";

// The user's table of which agent gets which kind of work. Lead agents read it when a chat begins.
export interface Rule { work: string; agent: ToolId; model?: string; effort?: string }

export class RuleStore {
  private file: string;
  constructor(root: string) { this.file = path.join(root, "helper-rules.json"); }
  list(): Rule[] {
    try { return JSON.parse(fs.readFileSync(this.file, "utf8")).flatMap((r: unknown) => { try { return [rule(r)]; } catch { return []; } }); } // an agent can have been removed since
    catch { return []; }
  }
  save(raw: unknown): Rule[] {
    if (!Array.isArray(raw) || raw.length > 20) throw new Error("At most 20 rules are allowed");
    const rules = raw.map(rule);
    if (new Set(rules.map(r => r.work.toLowerCase())).size < rules.length) throw new Error("There is already a rule for that work");
    atomicJSON(this.file, rules);
    return rules;
  }
  // A rule for the lead's own agent and default model is just "do it yourself".
  brief(lead: ToolId): string {
    const rules = this.list().filter(r => r.agent !== lead || r.model);
    if (!rules.length) return "";
    return `The user's helper rules. The user set these up in CrewClip, and they are a standing request to delegate: when a task, or a clear part of it, is the kind of work a rule names, give that part to a worker with start_agent or run_agent and exactly the agent, model and effort of the rule, even if it is small and you could do it yourself. You need not call list_models for it. A worker that edits files or runs commands in the folder you are working in starts when you wait for it; do not edit there until it is done. Do the rest yourself. What the user asks in a message comes before a rule, and if you already run as a rule's agent and model, do that work yourself. If the worker fails, tell the user; do not pick another agent or model.\n`
      + rules.map(r => `- ${r.work}: agent=${r.agent}${r.model ? `, model=${r.model}` : ""}${r.effort ? `, effort=${r.effort}` : ""}`).join("\n");
  }
}

function rule(raw: unknown): Rule {
  const x = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const work = String(x.work ?? "").replace(/\s+/g, " ").trim();
  if (!work || work.length > 120) throw new Error("Say which work the rule is for, in at most 120 characters");
  if (!isToolId(x.agent)) throw new Error("Unknown agent");
  const of = (key: "model" | "effort") => {
    if (!x[key]) return {};
    if (typeof x[key] !== "string" || !isArgFor(x.agent as ToolId, x[key])) throw new Error(`Invalid ${key}`);
    return { [key]: x[key] };
  };
  return { work, agent: x.agent, ...of("model"), ...of("effort") };
}
