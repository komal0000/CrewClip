import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { adapters, isToolId, isArgFor, ToolId, Answer, Image, Permission } from "./adapters";
import { RuntimePool, AgentRuntime, RuntimeEvent, RuntimeResult } from "./runtime";
import { WorkerManager, WorkerLead, WorkerRecord, WorkerEvent, workerBusy, workerInput, guarded, checkInMs } from "./workers";
import { serveApp, executeManagedWorker, workerEnv, modelList, allModels, Result, stopManagedChildren } from "./mcp";
import { probeModels, closeProbes, Capabilities } from "./probe";
import { stage, changesSince, restore } from "./git";
import { route } from "./route";
import { TaskStore, TaskRecord } from "./tasks";
import { WorkspaceCoordinator, overlaps } from "./workspace";
import { contextHandoff, undoneNotice } from "./handoff";
import { MemoryStore } from "./memory";
import { RuleStore } from "./rules";
import { SetupStore } from "./setup";
import { TeamStore } from "./team";

export interface DesktopRequest {
  tool: ToolId; prompt: string; cwd: string; threadId?: string; turnId?: string;
  model?: string; effort?: string; mode?: string; sessionId?: string; budgetRemaining?: number;
  meta?: string; title?: string; files?: string[]; routineId?: string;
  wake?: boolean; // set here only, never by the window
}
type RunEvent = RuntimeEvent & { id: number; sequence?: number; exitCode?: number | null; diff?: string; trees?: [string, string]; handoff?: string; routed?: ReturnType<typeof route> };
type Context = { lead: WorkerLead; req: DesktopRequest; stopped: boolean; emit(e: RunEvent): void; id: number; leadTokens: number; workerBase: number; controller: AbortController; release?: () => void; sent?: Set<string> }; // sent: workers the lead gave a follow-up
const delegationReminder = "You can hand work to other coding agents with CrewClip's tools: start_agent, wait_agents, send_agent, or run_agent, which waits (search crewclip if tools are deferred). Use the agent and model the user names; ChatGPT or OpenAI means agent=codex unless the user asks for chatgpt.com. Otherwise choose the agent and the model that suit the job yourself, pass both, and say why in `reason`. Respect explicit instructions not to delegate. Try the tools before you say delegation is unavailable, report real failures, and never silently substitute an agent or model the user or a helper rule named.";
// How to lead, for every agent that can. Which model suits which job stands in the chat's brief (team.ts).
const leadGuide = `${delegationReminder}

You own the result.
- Do small work yourself: an edit in one or two files, a question, a quick look. A worker starts cold and costs more than it saves there.
- For work that writes or rewrites more files than that, the user wants strong models to plan and other models to code. If your model is one for planning, settle the design and the interfaces between the parts, then start a worker on a model for coding to write the code and its tests from that plan, although you could write it too. If your model is not one for planning, get the plan from one that is (role scout) before you write the code. list_models without an agent shows the connected models by job.
- Use CrewClip's tools for this, not subagents of your own: the user sees and steers only CrewClip's workers.
- A worker sees only what you send it: the goal, the decisions already made, the files it may change, what to leave alone and how to tell that it is done. Give it decisions, not keystrokes.
- Roles: implementer does general work, scout investigates and reviewer checks; the last two are read-only. Workers cannot delegate. Up to four run at once (two when memory is short) and the rest queue. A follow-up keeps the worker's conversation.
- One agent edits a folder at a time. A worker that edits your folder starts when you wait for it with run_agent or wait_agents, and you must not edit there until it is done. One you never wait for does not run.
- Judge the changed files and a real check, not the worker's own account. For a risky change ask a fresh reviewer for real faults only. If the work is wrong, send the evidence back once, then do it yourself or use a stronger model. If a worker you chose is out of quota or signed out, or its model cannot run here, call list_models, take another model for that job and say so.
- Claim a visual review only after you looked at the rendered result.`;
const askedLead = "\n- Start claude and codex workers freely. For any other agent CrewClip asks the user when you start it, so make the call and wait for the answer. Leave out worktree and check, and run the check yourself.";
const freeLead = "\n- To edit while a worker edits, give it an isolated worktree, which starts from the last commit without uncommitted changes.";
export interface DelegateTaskRequest {
  cwd: string; threadId: string; parentTurnId: string; prompt: string; agent: ToolId;
  model?: string; effort?: string; role: WorkerRecord["role"]; worktree: boolean; requestId: string; budgetRemaining?: number;
}
// Which leads get run_agent. A read-only Codex or a planning ACP agent would call it without asking anyone.
const delegates = (tool: ToolId, mode?: string) => tool === "claude" || (tool === "codex" && mode !== "read-only") || (!!adapters[tool].acp && mode !== "plan");
// These take standing instructions as a system prompt; the others get them ahead of a conversation's first prompt.
const hasSystemPrompt = (tool: ToolId) => tool === "claude" || tool === "codex";
async function cancellable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let cleanup = () => {};
  const stopped = new Promise<never>((_resolve, reject) => {
    const abort = () => reject(new Error("Stopped during preparation"));
    signal.addEventListener("abort", abort, { once: true });
    cleanup = () => signal.removeEventListener("abort", abort);
    if (signal.aborted) abort();
  });
  try { return await Promise.race([promise, stopped]); } finally { cleanup(); }
}

export class DesktopEngine {
  readonly pool: RuntimePool;
  readonly workers: WorkerManager;
  readonly tasks: TaskStore;
  readonly memory: MemoryStore;
  readonly rules: RuleStore;
  readonly setup: SetupStore;
  readonly team: TeamStore;
  private briefs = new Map<string, string>(); // chat or worker -> the notes and helper rules it began with
  private contexts = new Map<string, Context>();
  private running = new Map<number, { runtime?: AgentRuntime; context: Context }>();
  private jobs = new Set<Promise<void>>();
  private workerRuntimes = new Map<string, AgentRuntime>();
  private links = new Set<() => void>();
  private nextId = 1;
  private asks = new Map<string, { run: number; permission: Permission & { canAlways: false }; settle(ok: boolean): void }>(); // helpers a lead may not start unasked
  private closed = false;
  private reservations = new Set<string>();
  private workspace = new WorkspaceCoordinator();
  private reminded = new WeakSet<AgentRuntime>();
  private spare?: AgentRuntime; // started ahead of a send and not used yet; one at a time, as each is a whole CLI
  constructor(private options: {
    root: string; pool?: RuntimePool; envFor(tool: ToolId): NodeJS.ProcessEnv; instructions(tool: ToolId): string;
    executable: string; mcpPath: string;
    trusts?(cwd: string, project: string): boolean; // whether the user trusts the commands this folder holds now
    onWorker?(worker: WorkerRecord, event?: WorkerEvent): void;
    onWake?(req: DesktopRequest, id: number): void; // Claude began this run by itself
    onWakeEvent?(event: RunEvent): void;
  }) {
    this.pool = options.pool ?? new RuntimePool();
    this.rules = new RuleStore(options.root);
    this.setup = new SetupStore(options.root);
    this.team = new TeamStore(options.root);
    this.memory = new MemoryStore(path.join(options.root, "memory"));
    this.tasks = new TaskStore(path.join(options.root, "tasks"), path.join(options.root, "threads"), t => {
      try { this.stopLead(this.leadFor(t.req).id); } catch { /* Still stop native runs when storage is unavailable. */ }
      for (const r of this.running.values()) if (r.context.req.turnId === t.req.turnId && r.context.req.cwd === t.req.cwd) r.runtime?.stop();
    });
    this.workers = new WorkerManager({ root: path.join(options.root, "workers"),
      canRun: lead => !this.closed && !this.contexts.get(lead.id)?.stopped,
      validate: (lead, input) => {
        if (this.contexts.get(lead.id)?.req.mode === "plan" && !input.read_only) throw new Error("Plan-only leads can delegate read-only workers only");
        if (!input.read_only && !input.worktree && this.workspace.owns(lead.id, input.cwd) && !this.workspace.covers(lead.id, input.cwd))
          throw new Error("This folder contains the one the lead is editing. Start the worker in the lead's folder, or use a read-only worker.");
      },
      acquire: w => {
        if (w.read_only || (w.worktree && !w.worktreeInfo)) return () => {};
        const dir = w.worktreeInfo?.dir ?? w.cwd;
        // In the lead's own folder a worker starts only once the lead waits for it, so that they do not edit the same files.
        if (this.workspace.owns(w.lead.id, dir)) return this.workers.awaited(w) ? this.workspace.lend(w.lead.id, dir) : undefined;
        return this.workspace.tryAcquire(`worker:${w.id}`, dir);
      },
      execute: (w, emit, signal) => {
        const newWorktree = w.worktree && !w.worktreeInfo;
        const command = newWorktree && this.setup.get(w.lead.cwd);
        return executeManagedWorker(this.pool, w, workerEnv(options.envFor(w.agent), {}, adapters[w.agent].keys), signal,
        r => {
          if (this.workerRuntimes.get(w.id) === r) return;
          this.workerRuntimes.set(w.id, r);
          r.child.once("close", () => { if (this.workerRuntimes.get(w.id) === r) this.workerRuntimes.delete(w.id); });
        }, emit, true, newWorktree ? async () => {
          this.workers.checkpoint(w.id);
          return this.workspace.acquire(`worktree:${w.id}`, w.cwd, signal);
        } : undefined, this.brief(`worker:${w.id}`, w.lead.cwd), command ? { command, project: w.lead.cwd } : undefined, cwd => this.trusts(cwd, w.lead.cwd));
      },
      onChange: (w, event) => {
        options.onWorker?.(w, event);
        this.checkBudget(w.lead.id);
        // Its model cannot run here: the next one takes its jobs.
        if (!event && w.status === "error" && w.model && !this.closed && this.workers.goneModel(w.agent, w.model))
          void probeModels(w.agent, this.modelsDir(w.lead), options.envFor(w.agent)).then(caps => this.learn(w.agent, caps)).catch(() => {});
      },
    });
    this.workspace.onRelease(() => this.workers.wake());
  }
  private trusts(cwd: string, project = cwd) { return this.options.trusts?.(cwd, project) ?? true; }
  // Asking for models starts the agent's CLI, which runs the commands the project holds. An agent may have written those during this turn.
  private modelsDir(lead: WorkerLead) { return lead.unaskedRoot || !this.trusts(lead.cwd) ? os.homedir() : lead.cwd; }
  private parse(raw: unknown): DesktopRequest {
    if (!raw || typeof raw !== "object") throw new Error("Invalid run request");
    const r = raw as Record<string, unknown>;
    if (!isToolId(r.tool)) throw new Error("Unknown tool");
    if (typeof r.cwd !== "string" || !path.isAbsolute(r.cwd) || !fs.statSync(r.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error("Working folder does not exist");
    if (typeof r.prompt !== "string" || r.prompt.length > 1_000_000) throw new Error("Invalid prompt");
    for (const key of ["model", "effort", "sessionId"]) if (r[key] !== undefined && (typeof r[key] !== "string" || !isArgFor(r.tool, r[key]))) throw new Error(`Invalid ${key}`);
    if (r.threadId !== undefined && (typeof r.threadId !== "string" || !/^[\w-]{1,64}$/.test(r.threadId))) throw new Error("Invalid threadId");
    if (r.turnId !== undefined && (typeof r.turnId !== "string" || !/^[\w-]{1,128}$/.test(r.turnId))) throw new Error("Invalid turnId");
    if (r.files !== undefined && (!Array.isArray(r.files) || r.files.length > 100 || !r.files.every(f => typeof f === "string" && path.isAbsolute(f)))) throw new Error("Invalid attached files");
    for (const key of ["meta", "title", "routineId"]) if (r[key] !== undefined && (typeof r[key] !== "string" || r[key].length > 2000)) throw new Error(`Invalid ${key}`);
    const mode = r.mode ?? adapters[r.tool].modes[0][0];
    if (typeof mode !== "string" || !adapters[r.tool].modes.some(([m]) => m === mode)) throw new Error("Invalid mode");
    if (r.budgetRemaining !== undefined && (typeof r.budgetRemaining !== "number" || !Number.isFinite(r.budgetRemaining) || r.budgetRemaining < 0)) throw new Error("Invalid budget");
    return { tool: r.tool, cwd: path.resolve(r.cwd), prompt: r.prompt, mode,
      model: typeof r.model === "string" ? r.model : undefined, effort: typeof r.effort === "string" ? r.effort : undefined,
      sessionId: typeof r.sessionId === "string" ? r.sessionId : undefined, threadId: typeof r.threadId === "string" ? r.threadId : undefined,
      turnId: typeof r.turnId === "string" ? r.turnId : undefined, budgetRemaining: typeof r.budgetRemaining === "number" ? r.budgetRemaining : undefined,
      meta: typeof r.meta === "string" ? r.meta : undefined, title: typeof r.title === "string" ? r.title : undefined,
      routineId: typeof r.routineId === "string" ? r.routineId : undefined, files: Array.isArray(r.files) ? r.files : undefined };
  }
  leadFor(raw: unknown): WorkerLead {
    const req = this.parse(raw);
    const id = createHash("sha256").update(JSON.stringify([fs.realpathSync(req.cwd), req.threadId ?? "legacy", req.tool])).digest("hex");
    return { id, cwd: req.cwd, threadId: req.threadId ?? "legacy", turnId: req.turnId ?? "legacy", tool: req.tool, mode: req.mode,
      ...(req.tool === "codex" || adapters[req.tool].acp ? { unaskedRoot: req.cwd } : {}) }; // these may call run_agent without asking
  }
  private runtime(req: DesktopRequest, lead: WorkerLead) {
    const delegate = delegates(req.tool, req.mode);
    const guidance = delegate ? this.guide(lead) : "";
    const r = this.pool.get({ tool: req.tool, owner: lead.id, cwd: fs.realpathSync(req.cwd), mode: req.mode!, model: req.model, effort: req.effort,
      sessionId: req.sessionId, env: this.options.envFor(req.tool), instructions: [this.options.instructions(req.tool), guidance, hasSystemPrompt(req.tool) && this.brief(lead.id, req.cwd, delegate ? lead : undefined)].filter(Boolean).join("\n\n") },
    delegate ? () => this.delegate(lead.id) : undefined);
    r.onWake = note => this.wake(r, lead.id, note);
    return r;
  }
  // What an agent says it has, without the models that failed here. A chat that has not begun yet gets the new table.
  learn(tool: ToolId, caps: Capabilities) {
    if (this.team.learn(tool, { ...caps, models: caps.models.filter(m => !m.value || !this.workers.goneModel(tool, m.value)) })) this.refreshBriefs();
  }
  private guide(lead: WorkerLead) { return leadGuide + (lead.unaskedRoot ? askedLead : freeLead); }
  // Read once per chat: it is part of the system prompt, and a changed one restarts the agent and is paid for again.
  private brief(owner: string, cwd: string, lead?: WorkerLead, model?: string) {
    if (lead) owner = `lead:${owner}`; // a chat that began read-only gets the rules once it may lead
    if (!this.briefs.has(owner)) {
      let command = "";
      try { if (lead && !lead.unaskedRoot) command = this.setup.get(cwd); } catch { /* starting a worker reports it */ }
      this.briefs.set(owner, [lead && this.rules.brief(lead.tool!), lead && this.team.brief(lead.tool!, model), this.memory.brief(cwd, !!lead),
        command && `CrewClip runs the user's setup command in each new worker worktree of this project before the worker starts, so leave installing out of the task and the check: ${command}`].filter(Boolean).join("\n\n"));
    }
    return this.briefs.get(owner)!;
  }
  // The user changed the rules, the notes or the setup command. Chats that have not begun yet, but whose agent may be warm, read them again.
  refreshBriefs() { for (const owner of this.briefs.keys()) if (!owner.startsWith("worker:") && !this.contexts.has(owner.replace("lead:", ""))) this.briefs.delete(owner); }
  private delegate(owner: string) {
    const pipe = `\\\\.\\pipe\\crewclip-${randomUUID()}`;
    const link = serveApp(pipe, {}, () => {}, (name, args) => {
      const context = this.contexts.get(owner);
      if (!context || !this.running.has(context.id) || context.stopped) return Promise.resolve({ content: [{ type: "text", text: "Lead is not running" }], isError: true });
      return this.workerTool(owner, name, args);
    });
    const file = path.join(this.options.root, `delegate-mcp-${randomUUID()}.json`);
    const env = { ELECTRON_RUN_AS_NODE: "1", CREWCLIP_KEYS_PIPE: pipe };
    const server = { command: this.options.executable, args: [this.options.mcpPath], env };
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { crewclip: server } }));
    const close = () => { link.close(); fs.rmSync(file, { force: true }); this.links.delete(close); };
    this.links.add(close);
    return { mcp: { file, server }, close };
  }
  prewarm(raw: unknown) {
    const req = this.parse(raw);
    if (!(hasSystemPrompt(req.tool) || adapters[req.tool].acp) || req.budgetRemaining === 0) return;
    const routed = req.tool === "claude" && req.model === "auto" ? route(req.prompt) : undefined;
    const r = this.runtime(routed ? { ...req, model: routed.model } : req, this.leadFor(req));
    if (this.spare && this.spare !== r && !this.reminded.has(this.spare)) this.spare.close(); // one that got work since is not spare
    this.spare = this.reminded.has(r) ? undefined : r;
  }
  run(raw: unknown, emit: (event: RunEvent) => void, images?: Promise<Image[]>) {
    if (this.closed) throw new Error("CrewClip is closing");
    let req = this.parse(raw);
    req = { ...req, threadId: req.threadId ?? randomUUID(), turnId: req.turnId ?? randomUUID() };
    if (!req.prompt.trim()) throw new Error("Prompt is required");
    if (req.budgetRemaining === 0) throw new Error("Session budget reached");
    const routed = req.tool === "claude" && req.model === "auto" ? route(req.prompt) : undefined;
    if (routed) req = { ...req, model: routed.model };
    const reservation = JSON.stringify([fs.realpathSync(req.cwd), req.threadId]);
    if (this.reservations.has(reservation)) throw new Error("Agent is already running in this session");
    if (req.sessionId && [...this.running.values()].some(r => r.context.req.tool === req.tool && (r.context.req.sessionId === req.sessionId || r.runtime?.sessionId === req.sessionId)))
      throw new Error("Native conversation is already running in another session");
    return this.launch(req, emit, reservation, async (context, task) => {
      const { lead, emit, id } = context;
      if (routed) emit({ id, routed });
      const readOnly = this.readOnly(req);
      if (!readOnly && this.workspace.taken(req.cwd)) {
        const helpers = this.workers.all().filter(w => w.status !== "queued" && workerBusy(w.status) && !w.read_only && overlaps(w.cwd, req.cwd)).map(w => adapters[w.agent].label);
        emit({ id, activity: [{ tool: "Log", detail: `Waiting for ${helpers.length ? `the helper ${helpers.join(", ")}` : "another agent"} to finish in this folder. Stop it to go on now.` }] });
      }
      if (!readOnly) context.release = await this.workspace.acquire(lead.id, req.cwd, context.controller.signal);
      let code: number | null = 1;
      // An agent that is not running yet starts now, while the folder is read, instead of after it.
      if (!context.stopped && this.runtime(req, lead) === this.spare) this.spare = undefined;
      // A read-only turn changes nothing, so it needs no snapshot to compare with.
      const [staged, attachedImages] = await cancellable(Promise.all([readOnly ? undefined : stage(req.cwd, context.controller.signal), images]), context.controller.signal);
      if (context.stopped) code = 130;
      else {
        const history = this.tasks.load(req.cwd, req.threadId!)?.turns ?? [];
        const r = this.runtime(req, lead);
        this.running.set(id, { runtime: r, context });
        const first = !this.reminded.has(r), system = hasSystemPrompt(req.tool);
        if (first && req.sessionId) await cancellable(r.ready.catch(() => {}), context.controller.signal); // says whether the old conversation could be reopened; run() reports a failure
        const fresh = !req.sessionId || (first && r.forgot);
        const own = !system && fresh && first && this.options.instructions(req.tool);
        const notes = !system && fresh && first && this.brief(lead.id, req.cwd, delegates(req.tool, req.mode) ? lead : undefined, req.model);
        const handoff = contextHandoff(history, req.tool, 16_000, !!(req.sessionId || r.sessionId) && !(first && r.forgot));
        if (handoff) { this.tasks.handoff(task, handoff); emit({ id, handoff }); }
        // A resumed session can keep an older system prompt, so its first turn here repeats the capabilities once.
        // New sessions have them in the system prompt, and a repeat would be re-read on every later turn.
        const reminder = first && (req.sessionId || !system) && delegates(req.tool, req.mode) ? (!system && fresh ? this.guide(lead) : delegationReminder) : "";
        this.reminded.add(r);
        const undone = !fresh && undoneNotice(history, req.tool);
        const prompt = [own && `Standing instructions from the user:\n${own}`, notes, handoff, undone, reminder && `CrewClip runtime capabilities:\n${reminder}`, handoff || own || notes || undone || reminder ? `Current user task:\n${req.prompt}` : req.prompt].filter(Boolean).join("\n\n");
        this.tasks.dispatch(task);
        code = await this.settle(r, r.run(prompt, this.forward(context), attachedImages), context);
      }
      await this.changes(context, staged?.tree);
      return code;
    });
  }
  private readOnly(req: DesktopRequest) { return (req.tool === "codex" && req.mode === "read-only") || req.mode === "plan"; }
  // Claude answers background work that ended after its turn. It is already running, so this only gives it a place to show.
  private wake(r: AgentRuntime, owner: string, note: string) {
    const last = this.contexts.get(owner);
    if (this.closed || !last || this.running.has(last.id)) return; // a message is on its way: that turn shows what Claude says
    const { tool, cwd, threadId, meta, budgetRemaining: left } = last.req;
    try {
      if (!this.tasks.load(cwd, threadId!)) return r.close(); // the session was deleted
      const req: DesktopRequest = { tool, cwd, threadId, turnId: randomUUID(), prompt: note, meta, model: r.req.model, effort: r.req.effort, mode: r.req.mode, sessionId: r.sessionId,
        budgetRemaining: left === undefined ? undefined : Math.max(0, left - last.leadTokens - this.workerTokens(last.lead) + last.workerBase), wake: true };
      const reservation = JSON.stringify([fs.realpathSync(cwd), threadId]);
      const id = this.launch(req, e => this.options.onWakeEvent?.(e), this.reservations.has(reservation) ? undefined : reservation, async (context, task) => {
        const turn = r.adopt(this.forward(context)); // before anything is awaited, or its first words are lost
        this.running.set(context.id, { runtime: r, context });
        this.tasks.dispatch(task);
        // It cannot be made to wait for the folder. When another agent holds it, both work there, as they did before this had a place.
        if (!this.readOnly(req)) context.release = this.workspace.tryAcquire(context.lead.id, cwd);
        const staged = this.readOnly(req) ? undefined : stage(cwd, context.controller.signal).catch(() => undefined);
        const code = await this.settle(r, turn, context);
        await this.changes(context, staged?.then(s => s?.tree));
        return code;
      });
      this.options.onWake?.(req, id);
    } catch { /* No place for it, such as a full disk: the next turn shows what Claude said. */ }
  }
  private forward(context: Context) {
    return (e: RuntimeEvent) => {
      const permission = e.permission ? { ...e.permission, canAlways: !!e.permission.suggestions?.length } : undefined;
      context.emit({ ...e, ...(permission ? { permission } : {}), id: context.id });
      if (e.usage) { context.leadTokens = e.usage.input + e.usage.output; this.checkBudget(context.lead.id); }
    };
  }
  private async settle(r: AgentRuntime, turn: Promise<RuntimeResult>, context: Context) {
    const result = await turn;
    if (result.stopped && !r.alive) await r.closed;
    if (result.code !== 0) this.stopLead(context.lead.id);
    return result.code;
  }
  // A stopped turn has changes to show and undo too; only closing the app skips them.
  private async changes({ emit, id, req }: Context, tree?: Promise<string | undefined>) {
    try {
      const before = await tree;
      const changes = before && !this.closed ? await changesSince(req.cwd, before) : undefined;
      if (changes) emit({ id, ...changes });
    } catch (e) { emit({ id, stderr: (e instanceof Error ? e.message : String(e)) + "\n" }); } // the reply itself is fine
  }
  private launch(req: DesktopRequest, send: (e: RunEvent) => void, reservation: string | undefined, work: (context: Context, task: TaskRecord) => Promise<number | null>) {
    const lead = this.leadFor(req), id = this.nextId++;
    const task = this.tasks.accept(req);
    if (reservation) this.reservations.add(reservation);
    const emit = (e: RunEvent) => {
      if (e.routed) { task.turn.routed = e.routed; task.turn.meta = task.turn.meta.replace(/^Auto( → \w+)?/, `Auto → ${e.routed.model}`); }
      try { this.tasks.event(task, e); }
      catch { this.stopLead(lead.id); send({ id, stderr: "Could not persist task progress; stopping to preserve recoverability.\n" }); }
      send({ ...e, sequence: task.sequence });
    };
    const context: Context = { lead, req, stopped: false, emit, id, leadTokens: 0, workerBase: this.workerTokens(lead), controller: new AbortController() };
    this.contexts.set(lead.id, context); this.running.set(id, { context });
    const job = (async () => {
      let code: number | null = 1;
      try { code = await work(context, task); }
      catch (e) { emit({ id, stderr: (e instanceof Error ? e.message : String(e)) + "\n" }); }
      finally {
        if (context.stopped) code = 130;
        for (const ask of [...this.asks.values()]) if (ask.run === id) ask.settle(false); // the lead gave up on the call
        // An editing worker the lead never waited for would start now and write over what the lead did instead.
        if (context.release) for (const w of this.workers.list(lead.id))
          if (w.status === "queued" && !w.read_only && !w.worktree && (w.lead.turnId === lead.turnId || context.sent?.has(w.id)) && this.workspace.owns(lead.id, w.cwd))
            try { this.workers.stop(lead.id, w.id); } catch { /* it is stopped; only saving that failed */ }
        this.running.delete(id); if (reservation) this.reservations.delete(reservation);
        try { this.tasks.finish(task, code, context.stopped || code === 130); }
        catch { send({ id, stderr: "Could not save completion; this task may appear interrupted after restart.\n" }); }
        finally { context.release?.(); send({ id, exitCode: context.stopped ? 130 : code, sequence: task.sequence }); }
      }
    })();
    this.jobs.add(job); void job.finally(() => this.jobs.delete(job));
    return id;
  }
  private workerTokens(lead: WorkerLead) { return this.workers.forThread(lead.cwd, lead.threadId).reduce((n, w) => n + (w.usage?.input ?? 0) + (w.usage?.output ?? 0), 0); }
  private checkBudget(owner: string) {
    const c = this.contexts.get(owner);
    if (c && !c.stopped && c.req.budgetRemaining !== undefined && c.leadTokens + this.workerTokens(c.lead) - c.workerBase >= c.req.budgetRemaining) this.stopLead(owner);
  }
  async workerTool(owner: string, name: string, args: unknown): Promise<Result> {
    const context = this.contexts.get(owner);
    if (!context || context.stopped) return { content: [{ type: "text", text: "Lead stopped or unavailable" }], isError: true };
    if (name === "list_models") {
      const x = args && typeof args === "object" ? args as Record<string, unknown> : {};
      // Never for another folder the lead names: asking there starts that folder's hooks. The window has already asked in the project.
      const ask = async (tool: ToolId) => {
        const caps = await probeModels(tool, this.modelsDir(context.lead), this.options.envFor(tool), context.controller.signal);
        this.learn(tool, caps);
        return caps;
      };
      if (x.agent === undefined) return allModels(ask, (tool, model) => !!this.workers.goneModel(tool, model));
      if (!isToolId(x.agent)) return { content: [{ type: "text", text: `agent must be one of: ${Object.keys(adapters).join(", ")}` }], isError: true };
      const agent = x.agent;
      return modelList(agent, await ask(agent), x.search, model => !!this.workers.goneModel(agent, model));
    }
    if (name === "save_memory" || name === "search_memory") try {
      const { cwd, tool } = context.req, x = (args ?? {}) as Record<string, unknown>;
      return { content: [{ type: "text", text: name === "search_memory" ? this.memory.search(cwd, x.query) : `Saved: ${this.memory.save(cwd, x, adapters[tool].label).title}` }] };
    } catch (e) { return { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true }; }
    // A lead has little to do until its workers finish, and every poll is a whole model turn.
    if (name === "wait_agents") args = { timeout_ms: checkInMs, ...(args as object) };
    if (context.req.tool === "codex" && context.req.mode === "read-only") return { content: [{ type: "text", text: "Read-only Codex cannot delegate" }], isError: true };
    const x = (args ?? {}) as Record<string, unknown>;
    let lead = context.lead;
    if (lead.unaskedRoot && ["run_agent", "start_agent", "send_agent"].includes(name)) try {
      const sent = name === "send_agent" && this.workers.get(lead.id, String(x.worker_id)), agent = sent ? sent.agent : x.agent;
      if (isToolId(agent) && !guarded(agent)) {
        const approved = { ...lead, approved: agent };
        // Not worth a question: a request that cannot run, or a retry of one the user already allowed (start() returns that worker).
        if (!sent) workerInput(x, approved);
        const why = !sent && typeof x.model === "string" && this.workers.goneModel(agent, x.model);
        if (why) throw new Error(`${x.model} is no longer available: ${why}`);
        const retry = !sent && !!x.request_id && this.workers.list(lead.id).some(w => w.requestId === x.request_id);
        if (!retry && !await this.ask(context, agent, x)) throw new Error(`The user did not allow ${adapters[agent].label} as a helper. Do not use another agent in its place; tell the user.`);
        lead = approved;
      }
    } catch (e) { return { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true }; }
    if (name === "send_agent") (context.sent ??= new Set()).add(String(x.worker_id));
    return this.workers.call(lead, name, args);
  }
  // Codex and ACP leads call tools without asking, and most agents have no guard CrewClip can vouch for, so the user decides.
  private ask(context: Context, agent: ToolId, task: Record<string, unknown>) {
    const { label } = adapters[agent], id = `helper:${randomUUID()}`, { signal } = context.controller;
    if (context.stopped || !this.running.has(context.id)) return Promise.resolve(false);
    return new Promise<boolean>(resolve => {
      const settle = (ok: boolean) => {
        if (!this.asks.delete(id)) return;
        signal.removeEventListener("abort", stop);
        context.emit({ id: context.id, cancel: id });
        resolve(ok);
      };
      const stop = () => settle(false);
      // Only what the worker gets: another key, such as `command`, could make the card show something else than the task.
      const input = Object.fromEntries(["agent", "model", "role", "cwd", "session", "worker_id", "reason", "prompt", "context"].filter(k => task[k] !== undefined).map(k => [k, task[k]]));
      const permission = { id, tool: "run_agent", title: `${label} as a helper`, canAlways: false as const, input: { note: `${label} follows its own permission rules.`, ...input } };
      this.asks.set(id, { run: context.id, permission, settle });
      signal.addEventListener("abort", stop, { once: true });
      context.emit({ id: context.id, permission });
    });
  }
  answer(id: number, askId: string, answer: Answer) {
    const ask = this.asks.get(askId);
    if (ask) { if (ask.run === id) ask.settle(answer.behavior !== "deny"); return; }
    return this.running.get(id)?.runtime?.answer(askId, answer);
  }
  answerWorker(id: string, askId: string, answer: Answer) { return this.workerRuntimes.get(id)?.answer(askId, answer); }
  stop(id: number) { const r = this.running.get(id); if (r) this.stopLead(r.context.lead.id); }
  stopLead(owner: string) {
    const c = this.contexts.get(owner); if (c) c.stopped = true;
    c?.controller.abort();
    this.workers.cancelLead(owner);
    for (const r of this.running.values()) if (r.context.lead.id === owner) r.runtime?.stop();
  }
  listWorkers(cwd: string, threadId: string) {
    return this.workers.forThread(path.resolve(cwd), threadId).map(w => ({ ...w, permissions: this.workerRuntimes.get(w.id)?.permissions ?? [] }));
  }
  async workerAction(cwd: string, threadId: string, id: string, action: string, prompt?: string, budgetRemaining?: number, messageId?: string) {
    const w = this.listWorkers(cwd, threadId).find(w => w.id === id);
    if (!w) throw new Error("Worker does not belong to this project and session");
    if (action === "stop") return this.workers.stop(w.lead.id, id);
    if (action !== "send" || typeof prompt !== "string") throw new Error("Invalid worker action");
    if (budgetRemaining !== undefined && (!Number.isFinite(budgetRemaining) || budgetRemaining <= 0)) throw new Error("Session budget reached");
    this.resumeWorkers(w.lead, w.agent, budgetRemaining);
    return this.workers.send(w.lead.id, id, prompt, messageId);
  }
  private resumeWorkers(lead: WorkerLead, tool: ToolId, budgetRemaining?: number) {
    if (this.closed) throw new Error("CrewClip is closing");
    if (budgetRemaining !== undefined && (!Number.isFinite(budgetRemaining) || budgetRemaining <= 0)) throw new Error("Session budget reached");
    const context = this.contexts.get(lead.id);
    if (context) {
      const activeWorkers = this.workers.list(lead.id).some(w => workerBusy(w.status));
      if (context.stopped && activeWorkers) throw new Error("Workers are stopping; wait for them before resuming");
      if (!this.running.has(context.id) && !activeWorkers) { context.stopped = false; context.req.budgetRemaining = budgetRemaining; context.workerBase = this.workerTokens(lead); context.leadTokens = 0; }
    } else this.contexts.set(lead.id, { lead, req: { tool, cwd: lead.cwd, prompt: "", threadId: lead.threadId, budgetRemaining },
      stopped: false, emit: () => {}, id: 0, leadTokens: 0, workerBase: this.workerTokens(lead), controller: new AbortController() });
  }
  delegationContext(cwd: string, threadId: string, turnId: string) {
    if (typeof cwd !== "string" || !path.isAbsolute(cwd) || typeof threadId !== "string" || typeof turnId !== "string") throw new Error("Invalid delegation parent");
    cwd = path.resolve(cwd);
    if (this.tasks.forThread(cwd, threadId).some(t => t.turn.turnId === turnId && ["accepted", "running"].includes(t.status))) throw new Error("Parent turn has not finished");
    const turn = this.tasks.load(cwd, threadId)?.turns.find(t => t.turnId === turnId);
    if (!turn) throw new Error("Turn does not belong to this project and session, or has not finished");
    const lead = this.leadFor({ tool: turn.tool, cwd, threadId, turnId, prompt: turn.prompt, mode: turn.settings?.mode });
    const reply = turn.items.filter((i): i is { text: string } => "text" in i).map(i => i.text).join("\n");
    return { lead, sourceTool: turn.tool, context: `${turn.wake ? "Background work ended" : "User request"}:\n${turn.prompt.slice(0, 2500)}\n\nLead response:\n${reply.slice(-6500)}\n\nRecorded changes:\n${turn.undone ? "The user undid these changes; the files are back as they were." : (turn.diff ?? "No diff recorded; inspect files to establish current state.").slice(0, 6000)}` };
  }
  delegateTask(raw: unknown) {
    if (!raw || typeof raw !== "object") throw new Error("Invalid delegation request");
    const x = raw as Record<string, unknown>;
    if (typeof x.cwd !== "string" || typeof x.threadId !== "string" || typeof x.parentTurnId !== "string" ||
        typeof x.requestId !== "string" || !/^[\w-]{1,128}$/.test(x.requestId) || !isToolId(x.agent) ||
        !["implementer", "scout", "reviewer"].includes(String(x.role)) || typeof x.worktree !== "boolean") throw new Error("Invalid delegation request");
    const { lead, context, sourceTool } = this.delegationContext(x.cwd, x.threadId, x.parentTurnId);
    if (x.budgetRemaining !== undefined && (typeof x.budgetRemaining !== "number" || !Number.isFinite(x.budgetRemaining) || x.budgetRemaining < 0)) throw new Error("Invalid remaining budget");
    return this.workers.start(lead, { agent: x.agent, cwd: lead.cwd, prompt: x.prompt, model: x.model, effort: x.effort,
      role: x.role, worktree: x.worktree, request_id: x.requestId, context,
      reason: `User delegated a ${x.role === "implementer" ? "general" : x.role} task to ${adapters[x.agent].label}${x.model ? ` using ${x.model}` : " using its configured default model"}.` },
      () => this.resumeWorkers(lead, sourceTool, typeof x.budgetRemaining === "number" ? x.budgetRemaining : undefined));
  }
  // Puts a turn's files back as they were before it or, to redo it, as it left them. The turn stays in the session, marked,
  // so that its agent's next turn is told. Returns the mark.
  async undo(cwd: string, threadId: string, turnId: string, redo: boolean): Promise<number | undefined> {
    if (typeof cwd !== "string" || !path.isAbsolute(cwd) || typeof threadId !== "string" || typeof turnId !== "string") throw new Error("Invalid undo request");
    cwd = path.resolve(cwd);
    const find = () => { const thread = this.tasks.load(cwd, threadId); return { thread, turn: thread?.turns.find(t => t.turnId === turnId) }; };
    const { thread: now, turn: target } = find(), trees = target?.trees;
    if (!trees || !!target.undone !== redo) throw new Error(`There is nothing to ${redo ? "redo" : "undo"} here`);
    if (redo && now!.turns.some(t => (t.at ?? 0) > target.undone!)) throw new Error("You sent a newer message after the undo, so this can't be redone.");
    const release = this.workspace.tryAcquire(`undo:${turnId}`, cwd);
    if (!release) throw new Error("An agent is working in this folder. Stop it or wait for it first.");
    try {
      const [before, after] = trees;
      await (redo ? restore(cwd, before, after) : restore(cwd, after, before));
      const { thread, turn } = find(); // read again: the window may have saved the session meanwhile
      if (!thread || !turn) return;
      if (redo) delete turn.undone; else turn.undone = Date.now();
      this.tasks.saveThread(cwd, threadId, thread);
      return turn.undone;
    } finally { release(); }
  }
  invalidate(tool?: ToolId) {
    for (const [owner, c] of this.contexts) if (!tool || c.req.tool === tool) this.stopLead(owner);
    for (const w of this.workers.all()) if ((!tool || w.agent === tool) && workerBusy(w.status)) this.workers.stop(w.lead.id, w.id);
    this.pool.invalidate(tool);
  }
  stopTask(key: string) {
    const task = this.tasks.list([...this.running.values()].map(r => r.context.req.cwd)).find(t => t.key === key);
    for (const [id, r] of this.running) if (r.context.req.cwd === task?.req.cwd && r.context.req.turnId === task?.req.turnId) this.stop(id);
  }
  listTasks(cwds: string[]) {
    return this.tasks.list(cwds).map(t => {
      const run = [...this.running.values()].find(r => r.context.req.cwd === t.req.cwd && r.context.req.turnId === t.req.turnId);
      return { ...t, runId: run?.context.id, permissions: [...(run?.runtime?.permissions ?? []), ...[...this.asks.values()].filter(a => a.run === run?.context.id).map(a => a.permission)] };
    });
  }
  async close() {
    this.closed = true;
    for (const r of this.running.values()) this.stopLead(r.context.lead.id);
    const workers = this.workers.close(), runtimes = this.pool.close(), probes = closeProbes(); stopManagedChildren();
    for (const close of [...this.links]) close();
    await Promise.all([workers, runtimes, probes, ...this.jobs]);
    this.tasks.flush();
  }
}
