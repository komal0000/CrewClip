import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { adapters, isToolId, ToolId } from "./adapters";
import { atomicJSON } from "./atomic";
import type { DesktopRequest } from "./engine";
const { lastSlot }: { lastSlot(r: { every: string; at: string }, now: number): number } = require(path.join(__dirname, "../ui/schedule.js"));

export type Routine = {
  id: string; name: string; cwd: string; tool: DesktopRequest["tool"]; prompt: string;
  every: "hour" | "day" | "weekday"; at: string; since: number; enabled: boolean;
  settings: Pick<DesktopRequest, "model" | "effort" | "mode">;
  history: { at: number; id: string; exitCode?: number | null; error?: string; interrupted?: boolean }[];
};
export class RoutineManager {
  private records: Routine[] = [];
  private active = new Set<string>();
  private timer?: NodeJS.Timeout;
  private policy: { projects: string[]; budget?: number } = { projects: [] };
  private initialized: boolean;
  constructor(private file: string, private execute: (req: DesktopRequest, ended: (code: number | null) => void) => void) {
    this.initialized = fs.existsSync(file);
    try { this.records = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
    try { this.policy = JSON.parse(fs.readFileSync(`${file}.policy`, "utf8")); } catch {}
    for (const r of this.records) for (const h of r.history ?? []) if (h.exitCode === undefined && !h.error) { h.interrupted = true; h.exitCode = 130; }
    if (this.initialized) this.save();
  }
  private save() { atomicJSON(this.file, this.records); }
  list() { return structuredClone(this.records); }
  initialize(raw: unknown) { if (!this.initialized) { this.replace(raw); this.initialized = true; } return this.list(); }
  configure(raw: unknown) {
    if (!raw || typeof raw !== "object" || !("projects" in raw) || !Array.isArray(raw.projects) || !raw.projects.every(p => typeof p === "string" && path.isAbsolute(p))) throw new Error("Invalid routine projects");
    const budget = "budget" in raw ? raw.budget : undefined;
    if (budget !== undefined && (typeof budget !== "number" || !Number.isFinite(budget) || budget < 0)) throw new Error("Invalid routine budget");
    this.policy = { projects: raw.projects, budget: typeof budget === "number" && budget > 0 ? budget : undefined };
    atomicJSON(`${this.file}.policy`, this.policy);
  }
  replace(raw: unknown) {
    if (!Array.isArray(raw) || raw.length > 100) throw new Error("At most 100 routines are allowed");
    const ids = new Set<string>();
    const next = raw.map(x => {
      if (!x || typeof x !== "object" || typeof x.id !== "string" || !/^[\w-]{1,64}$/.test(x.id) || ids.has(x.id) ||
          !isToolId(x.tool) || typeof x.cwd !== "string" || !path.isAbsolute(x.cwd) ||
          typeof x.prompt !== "string" || !x.prompt.trim() || x.prompt.length > 1_000_000 || typeof x.name !== "string" || x.name.length > 2000 ||
          !["hour", "day", "weekday"].includes(x.every) || typeof x.at !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(x.at) ||
          typeof x.enabled !== "boolean" || !Number.isFinite(x.since)) throw new Error("Invalid routine");
      ids.add(x.id);
      const tool: ToolId = x.tool;
      const prior = this.records.find(r => r.id === x.id);
      const s = x.settings ?? {};
      for (const key of ["model", "effort", "mode"]) if (s[key] !== undefined && typeof s[key] !== "string") throw new Error("Invalid routine settings");
      if (s.mode && !adapters[tool].modes.some(([m]) => m === s.mode)) throw new Error("Invalid routine mode");
      return { id: x.id, tool, cwd: x.cwd, prompt: x.prompt, name: x.name, every: x.every, at: x.at,
        enabled: x.enabled, since: Math.max(x.since, prior?.since ?? 0), settings: { model: s.model, effort: s.effort, mode: s.mode },
        history: prior?.history ?? (Array.isArray(x.history) ? x.history.filter((h: any) => h && Number.isFinite(h.at) && typeof h.id === "string" && /^[\w-]{1,64}$/.test(h.id)).slice(0, 10).map((h: any) =>
          ({ at: h.at, id: h.id, exitCode: typeof h.exitCode === "number" ? h.exitCode : 130, interrupted: h.exitCode === undefined && !h.error, error: typeof h.error === "string" ? h.error : undefined })) : []) } satisfies Routine;
    });
    if (this.records.some(r => this.active.has(r.id) && !ids.has(r.id))) throw new Error("Stop a routine's active session before deleting it");
    this.records = next; this.save(); this.initialized = true; return this.list();
  }
  start() { this.timer ??= setInterval(() => this.tick(), 30_000); this.timer.unref(); }
  tick(now = Date.now()) {
    for (const r of this.records) if (r.enabled && this.policy.projects.includes(r.cwd) && !this.active.has(r.id) && lastSlot(r, now) > r.since) this.run(r.id, now);
  }
  run(id: string, now = Date.now()) {
    const r = this.records.find(r => r.id === id);
    if (!r) throw new Error("Unknown routine");
    if (!this.policy.projects.includes(r.cwd)) throw new Error("Routine project is not in the sidebar");
    if (this.active.has(id)) return this.list();
    if (this.active.size >= 2) return this.list();
    const entry: Routine["history"][number] = { at: now, id: randomUUID() };
    r.since = now; r.history = [entry, ...r.history].slice(0, 10); this.active.add(id); this.save();
    const ended = (code: number | null) => { entry.exitCode = code; this.active.delete(id); this.save(); };
    try {
      this.execute({ tool: r.tool, cwd: r.cwd, prompt: r.prompt, ...r.settings, threadId: entry.id, turnId: randomUUID(),
        routineId: id, meta: `Routine · ${r.name}`, title: `${r.name} · ${new Date(now).toLocaleString()}`, budgetRemaining: this.policy.budget }, ended);
    } catch (e) { entry.error = e instanceof Error ? e.message : String(e); ended(1); }
    return this.list();
  }
  close() { clearInterval(this.timer); }
}
