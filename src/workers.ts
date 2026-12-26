import { randomUUID, createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { adapters, ToolId, isArgFor, isToolId, Usage } from "./adapters";
import { RuntimeEvent, RuntimeResult } from "./runtime";
import { atomicJSON } from "./atomic";

export interface WorkerLead { id: string; cwd: string; threadId: string; turnId: string; unaskedRoot?: string; approved?: ToolId; tool?: ToolId; mode?: string }
export interface WorkerInput {
  agent: ToolId; cwd: string; prompt: string; model?: string; effort?: string; session?: string;
  timeout_minutes: number; worktree: boolean; read_only: boolean; check?: string;
  role: "scout" | "implementer" | "reviewer"; reason?: string; context?: string;
  mode?: string;
}
export type WorkerStatus = "queued" | "running" | "waiting" | "done" | "error" | "interrupted";
// replyAdded: the record comes with an empty reply, and this text extends the reply the receiver already has.
export type WorkerEvent = RuntimeEvent & { replyAdded?: string };
export interface WorkerRecord extends WorkerInput {
  id: string; lead: WorkerLead; status: WorkerStatus; purpose: string; reply: string; error?: string;
  usage?: Usage; lastUsage?: Usage; updated: number;
  progress?: { since: number; steps: number; doing?: string }; // of the current run
  usageHistory?: (Usage & { at: number })[];
  pendingInputs?: { id: string; prompt: string }[];
  currentInput?: { id: string; prompt: string };
  deliveredInputs?: string[];
  messageDigests?: Record<string, string>;
  requestId?: string; requestDigest?: string;
  worktreeInfo?: { dir: string; cwd: string; branch: string; base: string; setup?: { command: string; cwd: string; project: string; done?: boolean } };
}
const obj = (x: unknown): Record<string, any> => x !== null && typeof x === "object" && !Array.isArray(x) ? x : {};
const inside = (root: string, dir: string) => { const rel = path.relative(root, dir); return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); };
// A lead that starts workers unasked keeps them in its project, and out of folders its own sandbox protects: a file written there can become a command.
export function stayInside(lead: WorkerLead, cwd: string) {
  if (!lead.unaskedRoot) return;
  const root = fs.realpathSync.native(lead.unaskedRoot), dir = fs.realpathSync.native(cwd); // native: also expands short names such as GIT~1
  if (!inside(root, dir)) throw new Error("Worker cwd must stay inside the lead's project");
  if (path.relative(root, dir).split(path.sep).some(p => /^\.(git|claude|codex|agents)$/i.test(p))) throw new Error("Worker cwd cannot be in .git, .claude, .codex or .agents");
}
// Agents that keep a guard of their own: Claude asks in the window, Codex is sandboxed.
export const guarded = (agent: ToolId) => agent === "claude" || agent === "codex";
export const workerBusy = (s: WorkerStatus) => s === "queued" || s === "running" || s === "waiting";
export function workerInput(raw: unknown, lead: WorkerLead): WorkerInput {
  const x = obj(raw);
  if (!isToolId(x.agent)) throw new Error("Unknown worker agent");
  const agent: ToolId = x.agent;
  const role = x.role ?? (x.read_only ? "scout" : "implementer");
  if (!["scout", "implementer", "reviewer"].includes(role)) throw new Error("role must be scout, implementer or reviewer");
  const readOnly = x.read_only === true || role !== "implementer" || lead.mode === "plan" || lead.mode === "read-only";
  const mode = readOnly ? (agent === "codex" ? "read-only" : "plan") : lead.tool === agent && lead.mode ? lead.mode : adapters[agent].modes[0][0];
  if (!adapters[agent].modes.some(([value]) => value === mode)) throw new Error("Invalid inherited worker permission mode");
  for (const key of ["reason", "context"]) if (x[key] !== undefined && (typeof x[key] !== "string" || x[key].length > (key === "reason" ? 2000 : 16_000))) throw new Error(`Invalid worker ${key}`);
  if (typeof x.prompt !== "string" || !x.prompt.trim() || x.prompt.length > 1_000_000) throw new Error("prompt is required (at most 1 MB)");
  if (typeof x.cwd !== "string" || !path.isAbsolute(x.cwd) || !fs.statSync(x.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error("cwd must be an absolute existing folder");
  const cwd = fs.realpathSync(x.cwd);
  for (const key of ["model", "effort", "session"]) if (x[key] !== undefined && (typeof x[key] !== "string" || !isArgFor(agent, x[key]))) throw new Error(`Invalid ${key}`);
  const minutes = x.timeout_minutes ?? 30;
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0 || minutes > 240) throw new Error("timeout_minutes must be above 0 and at most 240");
  for (const key of ["worktree", "read_only"]) if (x[key] !== undefined && typeof x[key] !== "boolean") throw new Error(`${key} must be true or false`);
  if (x.check !== undefined && (typeof x.check !== "string" || !x.check.trim() || x.check.length > 1000)) throw new Error("check must be a command of at most 1000 characters");
  if (x.session && x.worktree) throw new Error("To resume, use the existing worktree's cwd without worktree=true");
  if (readOnly && (x.worktree || x.check)) throw new Error("Read-only workers cannot create worktrees or run check commands");
  if (lead.unaskedRoot) {
    if (!guarded(agent) && lead.approved !== agent) throw new Error("This lead can use guarded Claude/Codex workers only, unless the user approves another agent");
    if (x.worktree || x.check) throw new Error("This lead cannot give a worker a worktree or a check");
    stayInside(lead, cwd);
  }
  return { agent, cwd, prompt: x.prompt, model: x.model, effort: x.effort, session: x.session,
    timeout_minutes: minutes, worktree: x.worktree === true, read_only: readOnly, check: x.check, role, reason: x.reason, context: x.context, mode };
}

// The longest a lead waits before it looks at a worker: one model turn each time, against a worker that polishes or hangs for half an hour.
export const checkInMs = 5 * 60_000;
// A provider that has withdrawn the model says so; anything else may work on the next try.
const gone = /\bmodel\b[\s\S]{0,160}\b(?:no longer (?:available|supported)|(?:been|was|is) (?:retired|discontinued|decommissioned))/i;
const goneMs = 7 * 24 * 3600_000; // then it may be tried again, in case it came back
// This account may not use it, or there is no such model. Each vendor has its own words for that.
const barred = /model_not_found|\bmodels?\b[^\n]{0,120}\b(?:(?:does|may) not exist|not have access|not supported (?:when|with|for|by))|\bmodels\/\S+ is not found|not a valid model|no endpoints found/i;
const barredMs = 24 * 3600_000; // access can be bought or granted any day

// What a lead reads back. Every token here is read again on each of its later turns, so it leaves out the prompt and
// context the lead wrote itself, and a reply that is still being written.
const brief = (w: WorkerRecord) => ({ id: w.id, agent: w.agent, model: w.model, role: w.role, read_only: w.read_only, mode: w.mode, task: w.purpose.slice(0, 120), status: w.status,
  ...(workerBusy(w.status) ? { queued: w.pendingInputs?.length || undefined, ...(w.progress && { minutes: Math.round((Date.now() - w.progress.since) / 6000) / 10, steps: w.progress.steps, doing: w.progress.doing }) } : { reply: w.reply }), error: w.status === "done" ? undefined : w.error, usage: w.usage, session: w.session, worktree: w.worktreeInfo });
// Two agent CLIs always run; four when there is memory for them, since swapping would slow all of them.
const roomFor = () => os.freemem() > 3 * 2 ** 30 ? 4 : 2;

export class WorkerManager {
  private records = new Map<string, WorkerRecord>();
  private active = new Map<string, AbortController>();
  private changed = new EventEmitter();
  private waits = new Set<{ lead: string; ids: string[] }>(); // no ids: all of the lead's workers
  private batches = new Map<string, string>(); // worker id -> reply text not published yet
  constructor(private options: {
    root?: string; limit?: number;
    execute(w: WorkerRecord, emit: (e: RuntimeEvent) => void, signal: AbortSignal): Promise<RuntimeResult>;
    onChange?(w: WorkerRecord, event?: WorkerEvent): void;
    canRun?(lead: WorkerLead): boolean;
    validate?(lead: WorkerLead, input: WorkerInput): void;
    acquire?(w: WorkerRecord): (() => void) | undefined;
  }) {
    if (!options.root) return;
    fs.mkdirSync(options.root, { recursive: true });
    for (const f of fs.readdirSync(options.root).filter(f => /^[\w-]+\.json$/.test(f))) {
      try {
        const x = obj(JSON.parse(fs.readFileSync(path.join(options.root, f), "utf8")));
        if (typeof x.id !== "string" || f !== `${x.id}.json` || !/^[\w-]+$/.test(x.id)) continue;
        const l = obj(x.lead);
        if (![l.id, l.cwd, l.threadId, l.turnId].every(v => typeof v === "string") || (l.unaskedRoot !== undefined && typeof l.unaskedRoot !== "string")) continue;
        const lead: WorkerLead = { id: l.id, cwd: l.cwd, threadId: l.threadId, turnId: l.turnId, unaskedRoot: l.unaskedRoot, ...(isToolId(l.approved) && { approved: l.approved }) };
        if (l.tool !== undefined) {
          if (!isToolId(l.tool) || typeof l.mode !== "string" || !adapters[l.tool].modes.some(([m]) => m === l.mode)) continue;
          lead.tool = l.tool; lead.mode = l.mode;
        }
        const input = workerInput({ ...x, worktree: x.session ? false : x.worktree }, lead);
        const status: WorkerStatus = ["done", "error", "interrupted"].includes(x.status) ? x.status : "interrupted";
        const w: WorkerRecord = { ...input, id: x.id, lead, status, purpose: typeof x.purpose === "string" ? x.purpose : input.prompt,
          reply: typeof x.reply === "string" ? x.reply.slice(-64 * 1024) : "", updated: Date.now() };
        if (typeof x.error === "string") w.error = x.error.slice(-2000);
        if (Number.isFinite(x.usage?.input) && Number.isFinite(x.usage?.output)) w.usage = { input: x.usage.input, output: x.usage.output };
        if (Array.isArray(x.usageHistory)) w.usageHistory = x.usageHistory.filter((u: any) => Number.isFinite(u?.at) && Number.isFinite(u.input) && Number.isFinite(u.output) && u.input >= 0 && u.output >= 0)
          .map((u: any) => ({ at: u.at, input: u.input, output: u.output }));
        if (x.worktreeInfo && [x.worktreeInfo.dir, x.worktreeInfo.cwd, x.worktreeInfo.branch, x.worktreeInfo.base].every(v => typeof v === "string")) w.worktreeInfo = x.worktreeInfo;
        const validInput = (m: any) => m && typeof m.id === "string" && /^[\w-]{1,128}$/.test(m.id) && typeof m.prompt === "string" && m.prompt.length <= 1_000_000;
        w.pendingInputs = Array.isArray(x.pendingInputs) ? x.pendingInputs.filter(validInput).slice(0, 20) : [];
        if (validInput(x.currentInput)) w.currentInput = x.currentInput;
        w.deliveredInputs = Array.isArray(x.deliveredInputs) ? x.deliveredInputs.filter((id: unknown) => typeof id === "string") : [];
        w.messageDigests = Object.fromEntries(Object.entries(obj(x.messageDigests)).filter(([id, digest]) => /^[\w-]{1,128}$/.test(id) && typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)));
        if (typeof x.requestId === "string" && /^[\w-]{1,128}$/.test(x.requestId) && typeof x.requestDigest === "string" && /^[a-f0-9]{64}$/.test(x.requestDigest)) {
          w.requestId = x.requestId; w.requestDigest = x.requestDigest;
        }
        this.records.set(w.id, w);
        if (x.status !== status) this.save(w);
      } catch { /* A deleted project or damaged worker file must not hide the remaining records. */ }
    }
  }
  private save(w: WorkerRecord) {
    if (!this.options.root) return;
    atomicJSON(path.join(this.options.root, `${w.id}.json`), w);
  }
  private publish(w: WorkerRecord, event?: WorkerEvent) {
    w.updated = Date.now();
    if (!event || event.sessionId || event.permission || event.cancel || event.usage) this.save(w);
    this.batches.delete(w.id); // this publish covers them
    this.options.onChange?.(structuredClone(event?.replyAdded ? { ...w, reply: "" } : w), event);
    this.changed.emit("change");
  }
  // Why this model cannot run, when its provider told a recent worker that it is gone or not for this account.
  goneModel(agent: ToolId, model: string): string | undefined {
    const at = (w: WorkerRecord) => w.usageHistory?.at(-1)?.at ?? 0; // when it ran; `updated` is reset by a restart
    const last = [...this.records.values()].filter(w => w.agent === agent && w.model === model && !workerBusy(w.status)).sort((a, b) => at(b) - at(a))[0];
    const error = last?.status === "error" ? last.error ?? "" : "", age = last ? Date.now() - at(last) : 0;
    return (gone.test(error) && age < goneMs) || (barred.test(error) && age < barredMs) ? error.trim() : undefined;
  }
  start(lead: WorkerLead, raw: unknown, beforeStart?: () => void) {
    const input = workerInput(raw, lead);
    const requestId: unknown = obj(raw).request_id;
    if (requestId !== undefined && (typeof requestId !== "string" || !/^[\w-]{1,128}$/.test(requestId))) throw new Error("Invalid request_id");
    const requestDigest = typeof requestId === "string" ? createHash("sha256").update(JSON.stringify([lead.id, lead.cwd, lead.threadId, lead.turnId, lead.unaskedRoot, lead.tool, lead.mode, input])).digest("hex") : undefined;
    if (requestId) {
      const previous = [...this.records.values()].find(w => w.lead.id === lead.id && w.requestId === requestId);
      if (previous) {
        if (previous.requestDigest !== requestDigest) throw new Error("request_id already belongs to a different task");
        return structuredClone(previous);
      }
    }
    if (input.session && [...this.records.values()].some(w => w.agent === input.agent && w.cwd === input.cwd && w.session === input.session && workerBusy(w.status)))
      throw new Error("Native worker conversation is busy; wait or send a follow-up before changing its configuration");
    const why = input.model && this.goneModel(input.agent, input.model);
    if (why) throw new Error(`${input.model} did not run last time, so it was not tried again: ${why}`);
    beforeStart?.();
    this.options.validate?.(lead, input);
    if (this.options.canRun && !this.options.canRun(lead)) throw new Error("Session budget reached or lead stopped");
    const w: WorkerRecord = { ...input, id: randomUUID(), lead: { ...lead }, purpose: input.prompt.slice(0, 2000),
      status: "queued", reply: "", updated: Date.now(), requestId: typeof requestId === "string" ? requestId : undefined, requestDigest };
    this.records.set(w.id, w);
    try { this.publish(w); } catch (e) { this.records.delete(w.id); throw e; }
    this.drain();
    return structuredClone(w);
  }
  get(lead: string, id: string) {
    const w = this.records.get(id);
    if (!w || w.lead.id !== lead) throw new Error("Unknown worker or worker belongs to another lead");
    return structuredClone(w);
  }
  list(lead: string) { return [...this.records.values()].filter(w => w.lead.id === lead).map(w => structuredClone(w)); }
  all() { return [...this.records.values()].map(w => structuredClone(w)); }
  usageRows(cwds: string[]) {
    return [...this.records.values()].filter(w => cwds.includes(w.lead.cwd)).flatMap(w => (w.usageHistory ?? (w.usage ? [{ ...w.usage, at: w.updated }] : [])).map(u => {
      const d = new Date(u.at), day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      return { day, cwd: w.lead.cwd, agent: w.agent, ...(w.model && { model: w.model }), input: u.input, output: u.output };
    }));
  }
  // The chat was deleted, and the tasks and replies of its workers with it.
  forget(cwd: string, threadId: string) {
    for (const w of this.records.values()) if (w.lead.cwd === cwd && w.lead.threadId === threadId && !workerBusy(w.status)) {
      this.records.delete(w.id);
      if (this.options.root) fs.rmSync(path.join(this.options.root, `${w.id}.json`), { force: true });
    }
  }
  forThread(cwd: string, threadId: string) { return [...this.records.values()].filter(w => w.lead.cwd === cwd && w.lead.threadId === threadId).map(w => structuredClone(w)); }
  send(lead: string, id: string, prompt: string, messageId: string = randomUUID()) {
    const w = this.records.get(this.get(lead, id).id)!;
    if (typeof messageId !== "string" || !/^[\w-]{1,128}$/.test(messageId)) throw new Error("Invalid message_id");
    if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 1_000_000) throw new Error("Follow-up prompt is required (at most 1 MB)");
    const digest = createHash("sha256").update(prompt).digest("hex");
    const priorInput = w.currentInput?.id === messageId ? w.currentInput : w.pendingInputs?.find(m => m.id === messageId);
    if (priorInput || w.deliveredInputs?.includes(messageId)) {
      const priorDigest = w.messageDigests?.[messageId];
      if ((typeof priorDigest === "string" && priorDigest !== digest) || (priorInput && priorInput.prompt !== prompt)) throw new Error("message_id already belongs to a different task");
      return structuredClone(w);
    }
    if (!isToolId(w.agent)) throw new Error("This worker's agent is no longer connected");
    this.options.validate?.(w.lead, w);
    if (this.options.canRun && !this.options.canRun(w.lead)) throw new Error("Session budget reached or lead stopped");
    const queue = w.pendingInputs ??= [];
    if (queue.length >= 20 || queue.reduce((n, m) => n + m.prompt.length, 0) + prompt.length > 2_000_000) throw new Error("Worker follow-up queue is full");
    const previous = structuredClone(w);
    w.messageDigests = { ...w.messageDigests, [messageId]: digest };
    queue.push({ id: messageId, prompt });
    if (!workerBusy(w.status)) this.nextInput(w);
    try { this.publish(w); }
    catch (e) {
      for (const key of Object.keys(w)) Reflect.deleteProperty(w, key);
      Object.assign(w, previous); throw e;
    }
    this.drain(); return structuredClone(w);
  }
  private nextInput(w: WorkerRecord) {
    if (w.currentInput) (w.deliveredInputs ??= []).push(w.currentInput.id);
    w.currentInput = w.pendingInputs?.shift();
    if (!w.currentInput) return;
    w.prompt = w.currentInput.prompt; w.reply = ""; w.error = undefined; w.status = "queued"; w.lastUsage = undefined; w.progress = undefined;
  }
  stop(lead: string, id: string) {
    const w = this.records.get(this.get(lead, id).id)!;
    (w.deliveredInputs ??= []).push(...(w.pendingInputs ?? []).map(m => m.id));
    w.pendingInputs = [];
    if (w.status === "queued") w.status = "interrupted";
    this.active.get(id)?.abort();
    try { this.publish(w); }
    catch (e) { w.error = "Stopped, but cancellation could not be saved. Review pending inputs after restart."; this.options.onChange?.(structuredClone(w)); throw e; }
    return structuredClone(w);
  }
  cancelLead(lead: string) {
    for (const w of this.list(lead)) if (workerBusy(w.status)) {
      try { this.stop(lead, w.id); } catch { /* Cancel all descendants even when one journal cannot be saved. */ }
    }
  }
  async wait(lead: string, ids: string[], timeoutMs = 30_000) {
    if (!Array.isArray(ids) || ids.length > 100 || !ids.every(id => typeof id === "string")) throw new Error("worker_ids must contain at most 100 worker ids");
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 3_600_000) throw new Error("timeout_ms must be between 0 and 3600000");
    const read = () => (ids.length ? ids.map(id => this.get(lead, id)) : this.list(lead));
    read(); // rejects an unknown id
    const busy = () => [...this.records.values()].some(w => w.lead.id === lead && workerBusy(w.status) && (!ids.length || ids.includes(w.id)));
    if (timeoutMs && busy()) {
      const wait = { lead, ids };
      this.waits.add(wait);
      try {
        this.drain(); // a worker in the lead's folder may start now
        await new Promise<void>(resolve => {
          const finish = () => { clearTimeout(timer); this.changed.off("change", check); resolve(); };
          const check = () => { if (!busy()) finish(); };
          const timer = setTimeout(finish, timeoutMs);
          this.changed.on("change", check); check();
        });
      } finally { this.waits.delete(wait); }
    }
    return read();
  }
  awaited(w: WorkerRecord) { return [...this.waits].some(({ lead, ids }) => lead === w.lead.id && (!ids.length || ids.includes(w.id))); }
  wake() { this.drain(); }
  checkpoint(id: string) { const w = this.records.get(id); if (w) this.publish(w); }
  private drain() {
    for (const w of this.records.values()) {
      if (this.active.size >= (this.options.limit ?? roomFor())) break;
      if (w.status !== "queued") continue;
      if (this.options.canRun && !this.options.canRun(w.lead)) { w.status = "interrupted"; this.publish(w); continue; }
      const conflict = [...this.active.keys()].some(id => {
        const other = this.records.get(id)!;
        const lock = (record: WorkerRecord) => {
          if (record.worktreeInfo) return record.worktreeInfo.dir;
          let root = record.lead.cwd;
          try { root = fs.realpathSync(root); } catch { /* Deleted source folders must not interrupt other workers. */ }
          return inside(root, record.cwd) ? root : record.cwd;
        };
        const left = lock(w), right = lock(other);
        return !w.read_only && !other.read_only && !(w.worktree && !w.worktreeInfo) && !(other.worktree && !other.worktreeInfo) &&
          (inside(right, left) || inside(left, right));
      });
      if (conflict) continue;
      let release: (() => void) | undefined;
      try { release = this.options.acquire?.(w); }
      catch (e) {
        w.status = "error"; w.error = e instanceof Error ? e.message : String(e);
        try { this.publish(w); } catch { this.options.onChange?.(structuredClone(w)); }
        continue;
      }
      if (this.options.acquire && !release) continue;
      const baseline = { input: w.usage?.input ?? 0, output: w.usage?.output ?? 0 };
      const historyIndex = (w.usageHistory ??= []).length;
      w.usageHistory.push({ at: Date.now(), input: 0, output: 0 });
      const usage = (u: Usage) => {
        w.lastUsage = u; w.usage = { input: baseline.input + u.input, output: baseline.output + u.output };
        w.usageHistory![historyIndex] = { ...u, at: Date.now() };
      };
      const controller = new AbortController(); this.active.set(w.id, controller); w.status = "running";
      w.progress = { since: Date.now(), steps: 0 };
      try { this.publish(w); }
      catch {
        this.active.delete(w.id); w.status = "error"; w.error = "Could not save worker dispatch; no task was sent.";
        this.options.onChange?.(structuredClone(w)); release?.(); continue;
      }
      let textTimer: NodeJS.Timeout | undefined;
      const progress = (e: WorkerEvent) => {
        try { this.publish(w, e); }
        catch {
          w.error = "Could not persist worker progress; stopping before further work.";
          controller.abort(); this.options.onChange?.(structuredClone(w));
        }
      };
      const emit = (e: RuntimeEvent) => {
        if (!this.active.has(w.id)) return;
        const sameSession = !e.sessionId || e.sessionId === w.session;
        if (e.sessionId) w.session = e.sessionId;
        const added = e.text && (!e.delta && w.reply ? "\n\n" : "") + e.text;
        if (e.text) w.reply = (w.reply + added).slice(-64 * 1024);
        // Streamed text goes out as just the new part, at most 5 times a second; the end always publishes the whole record.
        if (added && sameSession && !e.activity && !e.usage && !e.permission && !e.cancel && !e.stderr) {
          this.batches.set(w.id, (this.batches.get(w.id) ?? "") + added);
          textTimer ??= setTimeout(() => {
            textTimer = undefined;
            const replyAdded = this.batches.get(w.id);
            if (replyAdded && this.active.has(w.id)) progress({ replyAdded });
          }, 200);
          return;
        }
        if (e.activity?.length) {
          const { tool, detail, title } = e.activity.at(-1)!;
          w.progress!.steps += e.activity.length; w.progress!.doing = `${tool}: ${title ?? detail}`.slice(0, 160);
        }
        if (e.permission) w.status = "waiting";
        if (e.cancel && w.status === "waiting") w.status = "running";
        if (e.stderr) w.error = ((w.error ?? "") + e.stderr).slice(-2000);
        if (e.usage) usage(e.usage);
        progress(e);
      };
      void Promise.resolve().then(() => controller.signal.aborted
        ? { code: 130, reply: w.reply, stopped: true, sessionId: w.session, usage: undefined }
        : this.options.execute(w, emit, controller.signal)).then(r => {
        w.status = controller.signal.aborted || r.stopped ? "interrupted" : r.code === 0 ? "done" : "error";
        w.reply = r.reply.slice(-64 * 1024); w.session = r.sessionId ?? w.session;
        if (r.usage) usage(r.usage);
      }, e => { w.status = controller.signal.aborted ? "interrupted" : "error"; w.error = (e instanceof Error ? e.message : String(e)).slice(-2000); })
        .finally(() => {
          clearTimeout(textTimer);
          this.active.delete(w.id);
          if (w.status === "done" && w.pendingInputs?.length && (!this.options.canRun || this.options.canRun(w.lead))) this.nextInput(w);
          try { this.publish(w); }
          catch { w.status = "error"; w.error = "Could not persist worker completion; review before resuming."; this.options.onChange?.(structuredClone(w)); }
          finally { release?.(); this.drain(); }
        });
    }
  }
  async close() {
    const all = [...this.records.values()].filter(w => workerBusy(w.status));
    for (const w of all) this.stop(w.lead.id, w.id);
    await Promise.all(all.map(w => this.wait(w.lead.id, [w.id], 5000)));
  }
  async call(lead: WorkerLead, name: string, raw: unknown) {
    const x = obj(raw);
    const reply = (text: string, error = false) => ({ content: [{ type: "text" as const, text }], ...(error ? { isError: true } : {}) });
    try {
      switch (name) {
        case "run_agent": {
          const input = workerInput(x, lead);
          const previous = input.session && this.list(lead.id).find(w => w.session === input.session && w.cwd === input.cwd && w.agent === input.agent &&
            w.model === input.model && w.effort === input.effort && w.mode === input.mode && w.role === input.role && w.context === input.context && w.read_only === input.read_only && w.check === input.check && w.timeout_minutes === input.timeout_minutes);
          const started = previous && !x.request_id ? this.send(lead.id, previous.id, input.prompt) : this.start(lead, { ...input, request_id: x.request_id });
          let w = this.get(lead.id, started.id);
          while (workerBusy(w.status)) [w] = await this.wait(lead.id, [w.id], 60_000);
          const session = w.session ? `\n\n[session: ${w.session}. Pass it as session${w.worktreeInfo ? `, with cwd ${w.cwd},` : ""} to continue this conversation with ${w.agent}.]` : "";
          return reply(([w.reply, w.status !== "done" && w.error].filter(Boolean).join("\n\n") || w.error || "(no reply)") + session, w.status !== "done");
        }
        case "start_agent": return reply(JSON.stringify(brief(this.start(lead, x))));
        case "send_agent": return reply(JSON.stringify(brief(this.send(lead.id, x.worker_id, x.prompt, x.message_id))));
        case "wait_agents": return reply(JSON.stringify((await this.wait(lead.id, x.worker_ids ?? [], Math.min(x.timeout_ms ?? 30_000, checkInMs))).map(brief)));
        case "stop_agent": return reply(JSON.stringify(brief(this.stop(lead.id, x.worker_id))));
        default: return reply("Unknown worker tool", true);
      }
    } catch (e) { return reply(e instanceof Error ? e.message : String(e), true); }
  }
}
