import fs from "node:fs";
import path from "node:path";
import { adapters, isToolId, ToolId } from "./adapters";
import { atomicJSON } from "./atomic";
import type { Capabilities, Model } from "./probe";

// Which connected model suits which job, so that a lead can choose a worker without studying hundreds of model names.
export const jobs = {
  plan: "Architecture, plans, hard bugs, final review",
  code: "Write code and tests from a settled plan",
  fast: "Search, look things up, small edits, run tests",
};
export type Job = keyof typeof jobs;
export interface Pick { model: string; label: string; about?: string }
export interface Member { models: number; picks: Partial<Record<Job, Pick>> }
export type Team = Record<ToolId, Member>;
const jobNames = Object.keys(jobs) as Job[];

// Names the vendor itself moves to its newest model of that class. One that is missing is no loss: the rules below take over.
const aliases: Record<ToolId, Record<Job, string>> = {
  claude: { plan: "opus", code: "sonnet", fast: "haiku" },
  gemini: { plan: "gemini-pro-latest", code: "gemini-flash-latest", fast: "gemini-flash-lite-latest" },
};
// Elsewhere only the vendor's own description counts, first one listed first. A model without one is not rated: its name
// would be a guess, and a table of names kept here would be out of date within weeks. A job that no description names goes
// by the vendor's order, strongest first, so that an account with one or two models, or with new ones, still has a full team.
const says: Record<Job, RegExp> = {
  plan: /most capable|toughest|complex/i,
  code: /\bcoding\b/i,
  fast: /fastest|affordable|easier|simpler|lightweight/i,
};
const old = /previous generation|legacy|deprecated/i;

export function member(tool: ToolId, caps: Capabilities): Member {
  const models = caps.models.filter(m => m.value), picks: Member["picks"] = {};
  const described = models.filter(m => m.description), current = described.filter(m => !old.test(m.description!));
  const pool = current.length ? current : described; // an account may have older models only
  const taken = new Set<string>();
  const give = (job: Job, m?: Model) => {
    if (!m) return;
    taken.add(m.value);
    picks[job] = { model: m.value, label: m.label, ...(m.description && { about: about(m) }) };
  };
  for (const job of ["plan", "fast", "code"] as Job[]) { // the plainest descriptions first; "fast" and "coding" can both be said of one model
    const alias = aliases[tool]?.[job];
    give(job, models.find(x => x.value === alias) ?? pool.find(x => !taken.has(x.value) && says[job].test(x.description!)));
  }
  if (!picks.plan) give("plan", pool.find(m => !taken.has(m.value)) ?? pool[0]);
  if (!picks.code) give("code", pool.find(m => !taken.has(m.value)) ?? pool.find(m => m.value === picks.plan?.model));
  if (!picks.fast) give("fast", pool.at(-1));
  return { models: models.length, picks };
}
export const about = (m: Model) => (m.description ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
// These list their models signed out too, so their list alone proves nothing.
export const signedOut = (tool: ToolId, caps: Capabilities) => ["claude", "codex", "gemini"].includes(tool) && !caps.account;
export const usable = (tool: ToolId, caps: Capabilities) => !signedOut(tool, caps) && (caps.models.length > 1 || !caps.error);

// The table a lead reads. For code, agents other than Claude come first: its plan has the strongest planners, and hours of
// typing code would use up the limit they share.
export function teamTable(team: Team): string {
  const tools = Object.keys(team).filter(isToolId);
  const rows = jobNames.map(job => {
    const order = job === "plan" ? tools : [...tools].sort((a, b) => Number(a === "claude") - Number(b === "claude"));
    const picks = order.flatMap(t => { const p = team[t].picks[job]; return p ? [`  - agent=${t} model=${p.model}${p.about || p.label !== p.model ? ` (${[p.label, p.about].filter(Boolean).join(": ")})` : ""}`] : []; });
    return picks.length ? `- ${jobs[job]}:\n${picks.join("\n")}` : "";
  });
  const unrated = tools.filter(t => !Object.keys(team[t].picks).length)
    .map(t => `agent=${t} (${team[t].models ? `${team[t].models} models` : "its own default model"})`);
  return [...rows, unrated.length && `- Also connected, not rated: ${unrated.join(", ")}. See list_models; it takes a search word such as "free".`].filter(Boolean).join("\n");
}

// The last known team, so that the first chat after a start has it before any agent has answered.
export class TeamStore {
  private file: string;
  private team: Team = {};
  constructor(root: string) {
    this.file = path.join(root, "team.json");
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, "utf8"));
      for (const [tool, m] of Object.entries(saved as Team)) if (m && typeof m.models === "number" && m.picks && typeof m.picks === "object") this.team[tool] = m;
    } catch { /* it is filled again as the agents answer */ }
  }
  // An agent that failed to answer keeps its place; one that says it is signed out loses it.
  // Says whether the team changed.
  learn(tool: ToolId, caps: Capabilities): boolean {
    const next = usable(tool, caps) ? member(tool, caps) : undefined;
    if (!next && !(signedOut(tool, caps) && (caps.models.length > 1 || !caps.error))) return false;
    if (JSON.stringify(next) === JSON.stringify(this.team[tool])) return false;
    if (next) this.team[tool] = next; else delete this.team[tool];
    try { atomicJSON(this.file, this.team); } catch { /* only the next start is slower to know it */ }
    return true;
  }
  // In the order the agents are listed in the window, whichever answered first.
  list(): Team { return Object.fromEntries(Object.keys(adapters).filter(t => this.team[t]).map(t => [t, this.team[t]])); }
  brief(lead: ToolId, model?: string): string {
    const table = teamTable(this.list());
    return table && `Which connected model suits which job, by its vendor's own words or, where they do not say, its place in the vendor's list. Choose from it yourself. The user's message and helper rules come before it.\n${table}\nYou are agent=${lead}${model ? `, model=${model}` : ""}.`;
  }
}
