import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { atomicJSON } from "./atomic";
import { Thread, Turn, loadThread, saveThread, listSessions } from "./thread";
import type { DesktopRequest } from "./engine";
import type { RuntimeEvent } from "./runtime";

export type TaskRecord = {
  key: string; req: DesktopRequest; status: "accepted" | "running" | "done" | "error" | "interrupted";
  turn: Turn; nativeSession?: string; updated: number;
  timing: { accepted: number; dispatched?: number; firstText?: number; completed?: number };
  sequence: number;
};

// Separate main-owned records prevent a late renderer save from erasing accepted work.
export class TaskStore {
  private records = new Map<string, TaskRecord>();
  private timers = new Map<string, NodeJS.Timeout>();
  constructor(private root: string, private threads: string, private onError?: (t: TaskRecord) => void) {
    fs.mkdirSync(root, { recursive: true });
    for (const name of fs.readdirSync(root).filter(n => /^[a-f0-9]{64}\.json$/.test(n))) {
      try {
        const t: TaskRecord = JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
        if (name !== `${t.key}.json` || !t.req?.threadId || !t.turn?.turnId) continue;
        t.sequence ??= 0;
        if (t.status === "accepted" || t.status === "running") {
          t.status = "interrupted"; t.turn.interrupted = true; t.turn.stopped = true; t.turn.exitCode = 130;
          t.turn.ms = Math.max(0, t.updated - (t.turn.at ?? t.updated));
          this.save(t);
        }
        this.records.set(t.key, t);
      } catch { /* Keep independent sessions accessible if one journal is damaged. */ }
    }
    this.settle();
  }
  // Once per session at launch: write only what a crash left out, then drop journals of finished turns the session file now holds.
  private settle() {
    const threads = new Map([...this.records.values()].map(t => [JSON.stringify([t.req.cwd, t.req.threadId]), t.req]));
    for (const { cwd, threadId } of threads.values()) {
      try {
        const stored = loadThread(this.threads, cwd, threadId!), merged = this.merge(cwd, threadId!, stored);
        if (!merged) continue;
        if (JSON.stringify(merged) !== JSON.stringify(stored)) saveThread(this.threads, cwd, threadId!, merged);
        for (const t of this.forThread(cwd, threadId!)) if (t.status === "done" && merged.turns.some(u => u.turnId === t.turn.turnId)) {
          fs.rmSync(path.join(this.root, `${t.key}.json`), { force: true });
          this.records.delete(t.key);
        }
      } catch { /* The journals stay, so the next launch tries again. */ }
    }
  }
  private save(t: TaskRecord) { clearTimeout(this.timers.get(t.key)); this.timers.delete(t.key); atomicJSON(path.join(this.root, `${t.key}.json`), t); }
  accept(req: DesktopRequest): TaskRecord {
    const key = createHash("sha256").update(JSON.stringify([req.cwd, req.threadId, req.turnId])).digest("hex");
    if (this.records.has(key)) throw new Error("Task was already accepted; refresh the session before retrying");
    const now = Date.now();
    const t: TaskRecord = { key, req: { ...req }, status: "accepted", updated: now, timing: { accepted: now }, sequence: 0,
      turn: { turnId: req.turnId, tool: req.tool, prompt: req.prompt, meta: req.meta ?? req.model ?? "", items: [],
        settings: { model: req.model, effort: req.effort, mode: req.mode }, files: req.files, wake: req.wake, at: now, ms: 0, exitCode: null, stopped: false } };
    this.save(t); this.records.set(key, t); this.materialize(req.cwd, req.threadId!); return t;
  }
  dispatch(t: TaskRecord) { t.status = "running"; t.timing.dispatched = Date.now(); this.save(t); }
  handoff(t: TaskRecord, text: string) { t.turn.handoff = text; this.save(t); }
  event(t: TaskRecord, e: RuntimeEvent & Pick<Turn, "diff" | "trees">) {
    t.sequence++;
    t.updated = Date.now();
    if (e.sessionId) t.nativeSession = e.sessionId;
    if (e.usage) t.turn.usage = e.usage;
    if (e.diff) t.turn.diff = e.diff;
    if (e.trees) t.turn.trees = e.trees;
    if (e.activity) t.turn.items.push(...e.activity);
    if (e.text) {
      t.timing.firstText ??= t.updated;
      const last = t.turn.items.at(-1);
      if (e.delta && last && "text" in last) last.text += e.text;
      else t.turn.items.push({ text: e.text });
    }
    if (e.stderr) t.turn.items.push({ tool: "Log", detail: e.stderr });
    if (e.sessionId || e.usage) this.save(t);
    else if (!this.timers.has(t.key)) this.timers.set(t.key, setTimeout(() => {
      try { this.save(t); } catch { this.onError?.(t); }
    }, 100));
  }
  finish(t: TaskRecord, code: number | null, stopped: boolean) {
    t.sequence++;
    t.updated = Date.now(); t.timing.completed = t.updated;
    t.status = stopped ? "interrupted" : code === 0 ? "done" : "error";
    Object.assign(t.turn, { exitCode: code, stopped, interrupted: stopped, ms: t.updated - (t.turn.at ?? t.updated) });
    this.save(t); this.materialize(t.req.cwd, t.req.threadId!);
  }
  forThread(cwd: string, threadId: string) { return [...this.records.values()].filter(t => t.req.cwd === cwd && t.req.threadId === threadId).sort((a, b) => a.timing.accepted - b.timing.accepted); }
  list(cwds: string[]) { return structuredClone([...this.records.values()].filter(t => cwds.includes(t.req.cwd))); }
  merge(cwd: string, id: string, input: Thread | null): Thread | null {
    const records = this.forThread(cwd, id);
    if (!records.length) return input;
    const t = structuredClone(input ?? { title: records[0].req.title ?? records[0].req.prompt.replace(/\s+/g, " ").slice(0, 60), updated: 0, sessions: {}, turns: [] });
    for (const r of records) {
      t.updated = Math.max(t.updated, r.updated);
      if (r.nativeSession) t.sessions[r.req.tool] = r.nativeSession;
      t.queue = t.queue?.filter(q => q.id !== r.turn.turnId);
      if (!["accepted", "running"].includes(r.status)) {
        const index = t.turns.findIndex(u => u.turnId === r.turn.turnId);
        if (index < 0) t.turns.push(r.turn);
        else t.turns[index] = { ...t.turns[index], ...r.turn };
      }
    }
    t.turns.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    return t;
  }
  load(cwd: string, id: string) { return this.merge(cwd, id, loadThread(this.threads, cwd, id)); }
  materialize(cwd: string, id: string) { const t = this.load(cwd, id); if (t) saveThread(this.threads, cwd, id, t); }
  saveThread(cwd: string, id: string, thread: Thread | null) {
    if (!thread) {
      if (this.forThread(cwd, id).some(t => ["accepted", "running"].includes(t.status))) throw new Error("Stop the session first");
      for (const t of this.forThread(cwd, id)) { this.records.delete(t.key); fs.rmSync(path.join(this.root, `${t.key}.json`), { force: true }); }
    }
    saveThread(this.threads, cwd, id, thread ? this.merge(cwd, id, thread) : null);
  }
  listSessions(cwd: string) { return listSessions(this.threads, cwd); }
  flush() { for (const t of this.records.values()) if (this.timers.has(t.key)) this.save(t); }
}
