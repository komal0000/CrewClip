import { ChildProcess, SpawnOptionsWithoutStdio } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { adapters, ToolId, RunOpts, Image, Activity, Usage, Permission, Answer, parseLine, permissionReply, controlError, codexMcp, codexServer, codexLogin } from "./adapters";
import { spawnCli, killTree, credentialStamp } from "./probe";
import { opencodeUsage } from "./opencode";
import { acpInit, acpSetting, acpMode, acpActivity, acpUsage, SettingKind } from "./acp";

export interface RuntimeEvent {
  sessionId?: string; text?: string; delta?: boolean; activity?: Activity[]; usage?: Usage;
  permission?: Permission; cancel?: string; stderr?: string;
}
export interface RuntimeResult { code: number | null; reply: string; sessionId?: string; usage?: Usage; stopped: boolean }
export interface RuntimeRequest extends RunOpts { tool: ToolId; owner: string; cwd: string; env: NodeJS.ProcessEnv; instructions?: string }
type SpawnAgent = (tool: ToolId, args: string[], opts: SpawnOptionsWithoutStdio) => ChildProcess;
type Json = Record<string, any>; // Native protocol objects are checked before dispatch below; unknown notifications are ignored.
const record = (x: unknown): Json => x !== null && typeof x === "object" && !Array.isArray(x) ? x : {};
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const codexUsage = (u: any): Usage | undefined => Number.isFinite(u?.inputTokens) && Number.isFinite(u?.outputTokens) ? { input: u.inputTokens, output: u.outputTokens } : undefined;
interface ActiveTurn {
  emit(e: RuntimeEvent): void; resolve(r: RuntimeResult): void; reply: string;
  usage?: Usage; base?: Usage; turnId?: string; started: number; stopped: boolean; asks: Map<string, Permission>;
  responses: Map<string, { id: number | string; method: string; options?: Json[] }>; starting: Json[];
  interruptId?: number; wake?: boolean; // wake: Claude began it by itself, to answer background work that ended
  calls: Map<string, Json>; lastMessage?: string; // ACP: tool calls so far, and the message the last text belonged to
}

export class AgentRuntime {
  private total?: Usage; // Codex: the thread's tokens so far
  static behindMs = 60_000; // the user's prompt hooks run before the next turn shows itself; 16 s was seen on a busy PC
  readonly child: ChildProcess;
  readonly closed: Promise<void>;
  sessionId?: string;
  private live = true;
  private idle?: NodeJS.Timeout;
  private stopTimer?: NodeJS.Timeout;
  private seq = 0;
  private pending = new Map<number, { resolve(x: Json): void; reject(e: Error): void; timer?: NodeJS.Timeout }>();
  readonly ready: Promise<void>;
  forgot = false; // asked to resume a conversation this agent cannot reopen, so it starts without the history
  private active?: ActiveTurn;
  private acp: boolean;
  private session: Json = {}; // ACP: what the session offers and uses now
  private images = false;
  private model?: string; // the model the process uses now; req.model is the one the next turn wants
  private background = false; // Claude has work that outlives a turn, so only ending the process stops it
  private tasks = 0; // how many of those Claude last reported
  onWake?: (note: string) => void; // Claude begins a turn nobody sent; the owner may take it with adopt()
  private note = ""; // what Claude last reported as ended
  private worked = false;
  private waking = false; // such a turn runs and nobody took it, so what it says is kept for the next turn
  private missed: string[] = [];
  private behind?: NodeJS.Timeout;
  private opening = true; // a caller may be waiting for `ready` to send its turn
  used = performance.now(); // when it was last asked for or ended a turn
  constructor(readonly req: RuntimeRequest, spawnAgent: SpawnAgent, private idleMs: number, private backgroundMs: number, private onIdle: () => void = () => {}) {
    const a = adapters[req.tool];
    this.acp = !!a.acp; this.model = req.model;
    const args = req.tool === "codex" ? [...codexServer(req.env), ...(req.mcp ? codexMcp(req.mcp.server) : [])]
      : a.args(req);
    let instructionsDir: string | undefined;
    if (req.tool === "claude" && req.instructions) {
      instructionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "crewclip-instructions-"));
      const file = path.join(instructionsDir, "instructions.md");
      fs.writeFileSync(file, req.instructions, { mode: 0o600 });
      args.push("--append-system-prompt-file", path.isAbsolute(a.bin) ? file : `"${file}"`);
    }
    // Claude's first turn would wait 4-6 s for the delegation server; its tools join that turn once they connect.
    const env = req.tool === "claude" && req.mcp ? { CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "0", ...req.env } : req.env;
    this.child = spawnAgent(req.tool, args, { cwd: req.cwd, env, windowsHide: true });
    this.closed = new Promise(resolve => this.child.once("close", () => resolve()));
    if (instructionsDir) this.child.once("close", () => {
      try { fs.unlinkSync(path.join(instructionsDir, "instructions.md")); fs.rmdirSync(instructionsDir); } catch {}
    });
    let buf = "";
    this.child.stdout?.setEncoding("utf8").on("data", (d: string) => {
      buf += d;
      if (buf.length > 16 * 1024 * 1024) return this.fail("Agent protocol line exceeded 16 MB");
      const lines = buf.split("\n"); buf = lines.pop()!;
      for (const line of lines) {
        let o: unknown;
        try { o = JSON.parse(line); } catch { continue; }
        if (req.tool === "codex") this.codex(record(o)); else if (this.acp) this.acpMessage(record(o)); else this.cli(line, record(o));
      }
    });
    this.child.stdin?.on("error", e => this.fail(message(e)));
    this.child.stderr?.setEncoding("utf8").on("data", (d: string) => this.emit({ stderr: d }));
    this.child.on("error", e => this.fail(message(e)));
    this.child.on("close", code => {
      this.live = false; clearTimeout(this.idle); clearTimeout(this.stopTimer);
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error(`Agent exited (${code})`)); }
      this.pending.clear();
      this.finish(code === 0 && (this.acp || ["claude", "codex"].includes(req.tool)) && this.active ? 1 : code);
    });
    this.ready = req.tool === "codex" ? this.initializeCodex() : this.acp ? this.initializeAcp() : Promise.resolve();
    // A prewarmed server can fail before anyone sends a turn.
    this.ready.catch(e => this.fail(message(e))).finally(() => { this.opening = false; });
    this.armIdle();
  }
  get alive() { return this.live && this.child.exitCode === null && this.child.signalCode === null; }
  get busy() { return !!this.active; }
  get spareable() { return this.alive && !this.active && !this.opening && !this.background; }
  get permissions() { return [...(this.active?.asks.values() ?? [])]; }
  private write(o: object) { if (this.alive) this.child.stdin?.write(JSON.stringify(this.acp ? { jsonrpc: "2.0", ...o } : o) + "\n"); }
  private rpc(method: string, params: object, ms = 60_000): Promise<Json> {
    return this.request(method, id => ({ id, method, params }), ms);
  }
  // Claude's side channel on the same stdin; its reply is a control_response line.
  private control(request: { subtype: string; model?: string }): Promise<Json> {
    return this.request(request.subtype, id => ({ type: "control_request", request_id: `crewclip-${id}`, request }), 60_000);
  }
  private request(name: string, build: (id: number) => object, ms: number): Promise<Json> {
    if (!this.alive) return Promise.reject(new Error("Agent is not running"));
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = ms ? setTimeout(() => { this.pending.delete(id); reject(new Error(`Timed out: ${name}`)); }, ms) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      this.write(build(id));
    });
  }
  private settle(id: number, result: unknown, error?: string) {
    const p = this.pending.get(id); if (!p) return;
    clearTimeout(p.timer); this.pending.delete(id);
    if (error !== undefined) p.reject(new Error(error)); else p.resolve(record(result));
  }
  private async initializeCodex() {
    await this.rpc("initialize", { clientInfo: { name: "crewclip", version: "0.1.0" }, capabilities: null });
    this.write({ method: "initialized" });
    const login = codexLogin(this.req.env);
    if (login) await this.rpc(login.method, login.params);
    const params = { cwd: this.req.cwd, model: this.req.model || undefined, sandbox: this.req.mode,
      approvalPolicy: "on-request", ...(this.req.instructions ? { developerInstructions: this.req.instructions } : {}) };
    const response = await this.rpc(this.req.sessionId ? "thread/resume" : "thread/start",
      { ...params, ...(this.req.sessionId ? { threadId: this.req.sessionId } : {}) });
    if (typeof response.thread?.id !== "string") throw new Error("Codex did not return a thread id");
    this.sessionId = response.thread.id;
  }
  private async initializeAcp() {
    const start = 180_000; // OpenCode takes about 30 s to open its first session on a busy machine
    const agent = record((await this.rpc("initialize", acpInit, start)).agentCapabilities), server = this.req.mcp?.server;
    this.images = agent.promptCapabilities?.image === true;
    const params = { cwd: this.req.cwd, mcpServers: server ? [{ name: "crewclip", command: server.command, args: server.args,
      env: Object.entries(server.env).map(([name, value]) => ({ name, value })) }] : [] };
    const old = this.req.sessionId, resume = agent.sessionCapabilities?.resume ? "session/resume" : agent.loadSession ? "session/load" : undefined;
    this.forgot = !!old && !resume;
    this.session = old && resume ? await this.rpc(resume, { ...params, sessionId: old }, start) : await this.rpc("session/new", params, start);
    this.sessionId = old && resume ? old : this.session.sessionId;
    if (typeof this.sessionId !== "string") throw new Error("The agent did not return a session id");
    this.model = undefined;
    await this.tune();
  }
  // A setting the session does not offer is an error: running on another model or mode would be a silent substitute.
  private async set(kind: SettingKind, value: string) {
    const setting = acpSetting(this.session, kind);
    if (!setting?.choices.some(c => c.value === value)) throw new Error(`This agent does not offer ${kind === "thought_level" ? "effort" : kind} ${value}`);
    if (setting.current === value) return;
    const [method, params] = setting.request(value), r = await this.rpc(method, { sessionId: this.sessionId, ...params });
    if (r.configOptions) this.session.configOptions = r.configOptions; // one choice can change the others, such as a model's effort levels
    else if (kind === "model" && this.session.models) this.session.models.currentModelId = value;
    else if (kind === "mode" && this.session.modes) this.session.modes.currentModeId = value;
  }
  // Give the warm process the model this turn wants. Codex takes it with each turn instead.
  private async tune() {
    const mode = this.acp && acpMode(this.session, this.req.mode); // each turn: an agent can leave plan mode by itself
    if (mode) await this.set("mode", mode);
    if (this.model !== this.req.model && this.req.model) {
      if (this.acp) await this.set("model", this.req.model);
      else if (this.req.tool === "claude") await this.control({ subtype: "set_model", model: this.req.model });
      this.model = this.req.model;
    }
    if (this.acp && this.req.effort) await this.set("thought_level", this.req.effort);
  }
  // Whether this process can serve these settings without the restart that costs an agent's whole start-up. Going back
  // to "the default" restarts, because no agent says what its default was.
  retune(model?: string, effort?: string): boolean {
    if (model === this.req.model && effort === this.req.effort) return true;
    if (this.active || !(this.acp || ["claude", "codex"].includes(this.req.tool)) || (!model && this.req.model) || (!effort && this.req.effort)) return false;
    if (this.req.tool === "claude" && effort !== this.req.effort) return false;
    this.req.model = model; this.req.effort = effort;
    return true;
  }
  async run(prompt: string, emit: (e: RuntimeEvent) => void, images?: Image[]): Promise<RuntimeResult> {
    if (!this.alive || this.active) throw new Error(this.active ? "Agent is already running a turn" : "Agent is not running");
    clearTimeout(this.idle);
    return new Promise(resolve => {
      const active: ActiveTurn = { emit, resolve, base: this.total, started: Date.now(), reply: "", stopped: false, asks: new Map(), responses: new Map(), starting: [], calls: new Map() };
      this.active = active; this.worked = true; this.waking = false;
      for (const line of this.missed.splice(0)) this.cli(line, JSON.parse(line));
      void this.ready.then(async () => {
        if (this.active !== active) return;
        if (this.req.tool === "codex") {
          this.emit({ sessionId: this.sessionId });
          const started = await this.rpc("turn/start", { threadId: this.sessionId, input: [{ type: "text", text: prompt, text_elements: [] }],
            ...(this.req.model ? { model: this.req.model } : {}), ...(this.req.effort ? { effort: this.req.effort } : {}) });
          if (this.active !== active) return;
          if (typeof started.turn?.id !== "string") throw new Error("Codex did not return a turn id");
          active.turnId = started.turn.id;
          for (const notification of active.starting.splice(0)) this.codex(notification);
        } else if (this.acp) {
          let error: string | undefined;
          const result = await this.tune().then(() => {
            if (this.active !== active) return {};
            this.emit({ sessionId: this.sessionId });
            active.turnId = "prompt";
            return this.rpc("session/prompt", { sessionId: this.sessionId, prompt: [
              ...(this.images ? images ?? [] : []).map(i => ({ type: "image", mimeType: i.media_type, data: i.data })), { type: "text", text: prompt }] }, 0);
          }).catch(e => { error = message(e); return {}; });
          if (this.active !== active) return;
          // The agent refused this turn (signed out, over a limit). It still runs, so the next turn needs no new start.
          if (error !== undefined) { this.emit({ stderr: error + "\n" }); return this.finish(active.stopped ? 130 : 1); }
          const { stopReason, usage } = result as Json;
          if (usage) this.emit({ usage: acpUsage(usage) });
          if (stopReason === "refusal") this.emit({ stderr: "The agent refused this request.\n" });
          const cut = stopReason === "max_tokens" || stopReason === "max_turn_requests";
          if (cut) this.emit({ stderr: `The agent hit its limit (${stopReason}) before it finished.\n` });
          this.finish(active.stopped || stopReason === "cancelled" ? 130 : cut || stopReason === "refusal" ? 1 : 0);
        } else {
          if (this.req.tool === "claude") await this.tune();
          if (this.active !== active) return;
          active.turnId = "prompt";
          const a = adapters[this.req.tool];
          if (a.stdin) this.child.stdin?.write(a.stdin(prompt, images)); else this.child.stdin?.end(prompt);
        }
      }).catch(e => this.fail(message(e)));
    });
  }
  // Call from onWake: the turn Claude just began becomes an ordinary one, with its own events, approvals, Stop and result.
  adopt(emit: (e: RuntimeEvent) => void): Promise<RuntimeResult> {
    clearTimeout(this.idle);
    return new Promise(resolve => {
      this.active = { emit, resolve, started: Date.now(), reply: "", stopped: false, asks: new Map(), responses: new Map(), starting: [], calls: new Map(), turnId: "prompt", wake: true };
    });
  }
  private emit(e: RuntimeEvent) {
    const a = this.active; if (!a) return;
    if (e.sessionId) this.sessionId = e.sessionId;
    if (e.text) a.reply = e.delta ? a.reply + e.text : a.reply ? `${a.reply}\n\n${e.text}` : e.text;
    if (e.usage) a.usage = e.usage;
    if (e.permission) a.asks.set(e.permission.id, e.permission);
    if (e.cancel) a.asks.delete(e.cancel);
    a.emit(e);
  }
  private cli(line: string, o: Json) {
    if (o.type === "control_response") {
      const r = record(o.response), id = /^crewclip-(\d+)$/.exec(String(r.request_id));
      if (id) this.settle(Number(id[1]), r.response, r.subtype === "error" ? String(r.error ?? "Claude refused the request") : undefined);
      return;
    }
    if (o.type === "assistant" && Array.isArray(o.message?.content) && o.message.content.some((c: Json) => c?.type === "tool_use" &&
      (["Task", "Agent", "Monitor", "Workflow"].includes(c.name) || c.input?.run_in_background))) this.background = true;
    if (o.type === "system" && o.subtype === "background_tasks_changed" && Array.isArray(o.tasks)) {
      this.tasks = o.tasks.length; this.background = this.tasks > 0;
      if (!this.tasks) this.touch(); // Claude now answers what the work brought, so the idle time starts here
    }
    // A subagent the turn waits for is not background work.
    if (o.type === "system" && o.subtype === "task_started" && o.is_backgrounded === false) this.background = this.tasks > 0;
    if (this.req.tool === "claude" && o.type === "system") {
      if (o.subtype === "task_notification" && typeof o.summary === "string") this.note = o.summary;
      if (o.subtype === "init") { // starts every turn
        clearTimeout(this.behind);
        if (!this.active && this.worked) {
          this.missed = [];
          this.onWake?.(this.note || "Background work ended");
          this.waking = !this.active;
        }
        this.note = "";
      }
    }
    if (this.waking && this.missed.length < 1000 && (o.type === "assistant" || o.request?.subtype === "can_use_tool")) this.missed.push(line);
    const { done, unsupported, error, ...e } = parseLine(line);
    if (unsupported) this.child.stdin?.write(controlError(unsupported));
    if (this.active) this.emit({ ...e, ...(error ? { stderr: error } : {}) });
    if (done && this.req.tool === "claude") {
      this.waking = false;
      const a = this.active;
      if (a && !a.wake && !a.stopped && o.origin?.kind === "task-notification") {
        // The end of a turn Claude began just before the user's message, whose own turn starts next. If Claude took the
        // message into this one instead, no other turn comes, so stop waiting after a while.
        clearTimeout(this.behind);
        this.behind = setTimeout(() => { if (this.active === a) this.finish(0); }, AgentRuntime.behindMs);
        return;
      }
      if (this.active?.stopped) return this.finish(130); // the interrupted turn's own result
      const failed = o.is_error || o.subtype?.startsWith("error");
      if (failed) this.emit({ stderr: typeof o.result === "string" ? o.result : Array.isArray(o.errors) ? o.errors.join("\n") : "Claude turn failed" });
      this.finish(failed ? 1 : 0);
    }
  }
  private codex(o: Json) {
    if (typeof o.id === "number" && !o.method) return this.settle(o.id, o.result, o.error ? String(o.error.message ?? "Codex request failed") : undefined);
    const a = this.active, p = record(o.params);
    const total = o.method === "thread/tokenUsage/updated" && p.threadId === (this.sessionId ?? this.req.sessionId) ? codexUsage(p.tokenUsage?.total) : undefined;
    if (total) this.total = total; // also between turns: a reopened thread starts with what it used before
    if (!a || p.threadId !== this.sessionId) return;
    if (!a.turnId) {
      if (a.starting.length >= 1000) return this.fail("Too many notifications before Codex accepted the turn");
      a.starting.push(o); return;
    }
    if (o.method === "turn/started") return;
    const turnId = p.turnId ?? p.turn?.id;
    if (!a.turnId || (turnId !== undefined && turnId !== a.turnId)) return;
    if (o.id !== undefined && typeof o.method === "string") {
      const id = `codex:${o.id}`;
      if (o.method === "item/commandExecution/requestApproval" || o.method === "item/fileChange/requestApproval" || o.method === "item/tool/requestUserInput") {
        a.responses.set(id, { id: o.id, method: o.method });
        this.emit({ permission: { id, tool: o.method === "item/tool/requestUserInput" ? "AskUserQuestion" : o.method.includes("fileChange") ? "Edit" : "Bash",
          input: p, title: typeof p.command === "string" ? p.command : undefined } });
      } else this.write({ id: o.id, error: { code: -32601, message: "CrewClip does not support this request" } });
      return;
    }
    switch (o.method) {
      case "item/agentMessage/delta": if (typeof p.delta === "string") this.emit({ text: p.delta, delta: true }); break;
      case "item/started": case "item/completed": {
        const item = record(p.item);
        if (a.calls.has(item.id)) break; // shown when it started
        if (item.id) a.calls.set(item.id, item);
        if (item.type === "commandExecution") this.emit({ activity: [{ tool: "Bash", detail: String(item.command ?? "") }] });
        if (item.type === "fileChange" && Array.isArray(item.changes)) this.emit({ activity: item.changes.map((c: Json) => ({ tool: "Edit", detail: String(c.path ?? "") })) });
        break;
      }
      case "thread/tokenUsage/updated": {
        // `last` is one model call and `total` the whole thread, so a turn is what the total grew by since it began.
        const last = codexUsage(p.tokenUsage?.last);
        if (total && last) a.base ??= { input: total.input - last.input, output: total.output - last.output };
        const usage = total && a.base ? { input: total.input - a.base.input, output: total.output - a.base.output } : last;
        if (usage) this.emit({ usage });
        break;
      }
      case "serverRequest/resolved": this.emit({ cancel: `codex:${p.requestId}` }); break;
      case "error": this.emit({ stderr: String(p.error?.message ?? p.message ?? "Codex error") + "\n" }); break;
      case "turn/completed": {
        if (p.turn?.error?.message) this.emit({ stderr: String(p.turn.error.message) + "\n" });
        this.finish(p.turn?.status === "completed" ? 0 : p.turn?.status === "interrupted" ? 130 : 1);
        break;
      }
    }
  }
  private acpMessage(o: Json) {
    if (!o.method) { if (typeof o.id === "number") this.settle(o.id, o.result, o.error ? String(o.error.message ?? "The agent refused the request") + (o.error.code === -32000 ? " (sign in with the agent's own program first)" : "") : undefined); return; }
    const a = this.active, p = record(o.params);
    if (o.id !== undefined) {
      if (o.method !== "session/request_permission") return this.write({ id: o.id, error: { code: -32601, message: "CrewClip does not support this request" } });
      if (!a?.turnId || a.stopped || p.sessionId !== this.sessionId) return this.write({ id: o.id, result: { outcome: { outcome: "cancelled" } } });
      const id = `acp:${o.id}`, options: Json[] = Array.isArray(p.options) ? p.options : [];
      const call = { ...a.calls.get(p.toolCall?.toolCallId), ...record(p.toolCall) }, activity = acpActivity(call);
      a.responses.set(id, { id: o.id, method: o.method, options });
      this.emit({ permission: { id, tool: activity.tool, title: activity.detail || undefined, input: Object.keys(record(call.rawInput)).length ? call.rawInput : { title: call.title, locations: call.locations },
        suggestions: options.filter(x => x.kind === "allow_always") } });
      return;
    }
    if (o.method === "session/update" && p.sessionId === this.sessionId) {
      const u = record(p.update);
      if (u.sessionUpdate === "config_option_update" && Array.isArray(u.configOptions)) this.session.configOptions = u.configOptions;
      if (u.sessionUpdate === "current_mode_update" && this.session.modes) this.session.modes.currentModeId = u.currentModeId;
    }
    // Reopening a conversation replays it, so nothing counts before this turn's prompt is out.
    if (o.method !== "session/update" || !a?.turnId || p.sessionId !== this.sessionId) return;
    const u = record(p.update);
    if (u.sessionUpdate === "agent_message_chunk" && typeof u.content?.text === "string") {
      const same = a.lastMessage !== undefined && a.lastMessage === String(u.messageId ?? "");
      a.lastMessage = String(u.messageId ?? "");
      this.emit({ text: u.content.text, delta: same || undefined });
    } else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
      const call: Json = { ...a.calls.get(u.toolCallId), ...Object.fromEntries(Object.entries(u).filter(([, v]) => v != null)) };
      a.calls.set(u.toolCallId, call);
      if (call.shown || !["in_progress", "completed", "failed"].includes(call.status)) return; // a pending call often has no command yet
      call.shown = true; a.lastMessage = undefined;
      this.emit({ activity: [acpActivity(call)] });
    }
  }
  answer(id: string, answer: Answer): boolean {
    const a = this.active, permission = a?.asks.get(id);
    if (!a || !permission) return false;
    a.asks.delete(id);
    this.emit({ cancel: id });
    if (this.req.tool !== "codex" && !this.acp) this.child.stdin?.write(permissionReply(permission, answer));
    else {
      const request = a.responses.get(id); if (!request) return false;
      a.responses.delete(id);
      if (this.acp) {
        const kind = { allow: "allow_once", always: "allow_always", deny: "reject_once" }[answer.behavior];
        const option = request.options?.find(x => x.kind === kind); // no such choice: cancel the call rather than grant more than was asked
        this.write({ id: request.id, result: { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } } });
        return true;
      }
      const result = request.method === "item/tool/requestUserInput"
        ? { answers: Object.fromEntries(Object.entries(answer.answers ?? {}).map(([k, v]) => [k, { answers: [v] }])) }
        : { decision: answer.behavior === "deny" ? "decline" : "accept" };
      this.write({ id: request.id, result });
    }
    return true;
  }
  // Ends the turn and keeps the process, so the next message does not wait for a new start. Closes it if it won't stop.
  stop() {
    const active = this.active;
    if (!active) return;
    active.stopped = true;
    if (!active.turnId && this.req.tool !== "codex") return this.finish(130); // the prompt was never sent
    if (this.acp) {
      for (const { id } of active.responses.values()) this.write({ id, result: { outcome: { outcome: "cancelled" } } });
      active.responses.clear();
      this.write({ method: "session/cancel", params: { sessionId: this.sessionId } });
    } else if ((this.req.tool === "codex" && active.turnId) || (this.req.tool === "claude" && !this.background)) {
      const sent = this.req.tool === "codex" ? this.rpc("turn/interrupt", { threadId: this.sessionId, turnId: active.turnId }) : this.control({ subtype: "interrupt" });
      active.interruptId = this.seq;
      void sent.catch(() => { if (this.active === active) this.close(); });
    } else return this.close();
    clearTimeout(this.stopTimer);
    this.stopTimer = setTimeout(() => { if (this.active === active) this.close(); }, 5000);
  }
  private finish(code: number | null) {
    const a = this.active; if (!a) return;
    clearTimeout(this.stopTimer); clearTimeout(this.behind);
    if (a.interruptId !== undefined) {
      const pending = this.pending.get(a.interruptId);
      if (pending) { clearTimeout(pending.timer); this.pending.delete(a.interruptId); pending.resolve({}); }
    }
    const used = this.req.tool === "opencode" && a.turnId && this.sessionId ? opencodeUsage(this.req.env, this.sessionId, a.started) : undefined;
    if (used) this.emit({ usage: used });
    for (const id of a.asks.keys()) a.emit({ cancel: id });
    this.active = undefined;
    a.resolve({ code, reply: a.reply, usage: a.usage, sessionId: this.sessionId, stopped: a.stopped });
    this.touch(); this.onIdle();
  }
  private fail(error: string) { this.emit({ stderr: error + "\n" }); this.finish(1); this.close(); }
  touch() { this.used = performance.now(); this.armIdle(); }
  private armIdle() {
    clearTimeout(this.idle);
    if (!this.alive || this.active) return;
    // Closing would kill background work, so that gets longer; not for ever, as a dev server never ends by itself.
    this.idle = setTimeout(() => this.background && performance.now() - this.used < this.backgroundMs ? this.armIdle() : this.close(), this.idleMs);
    this.idle.unref();
  }
  close() {
    if (!this.live) return;
    this.live = false; clearTimeout(this.idle); clearTimeout(this.stopTimer);
    killTree(this.child);
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error("Agent closed")); }
    this.pending.clear(); this.finish(this.active?.stopped ? 130 : 1);
  }
}

const isWorker = (r: RuntimeRequest) => r.owner.startsWith("worker:");
// An idle Claude and its tool servers hold about 360 MB, so three stay open, or only the latest when memory is short.
const idleRoom = () => os.freemem() > 1.5 * 2 ** 30 ? 3 : 1;

export class RuntimePool {
  private entries = new Map<string, { signature: string; runtime: AgentRuntime }>();
  private owned = new Set<AgentRuntime>();
  constructor(private options: { idleMs?: number; spawn?: SpawnAgent; room?: () => number; backgroundMs?: number } = {}) {}
  get(req: RuntimeRequest, configure?: () => { mcp: NonNullable<RunOpts["mcp"]>; close(): void }) {
    const scope = JSON.stringify([req.tool, path.resolve(req.cwd), req.owner]);
    const signature = createHash("sha256").update(JSON.stringify([req.mode, req.instructions, req.mcp, !!configure, Object.entries(req.env).sort(), credentialStamp(req.tool, req.env)])).digest("hex");
    const found = this.entries.get(scope);
    if (found?.runtime.alive && found.signature === signature && (!req.sessionId || found.runtime.sessionId === req.sessionId || found.runtime.req.sessionId === req.sessionId) &&
      found.runtime.retune(req.model, req.effort)) { found.runtime.touch(); return found.runtime; }
    if (found?.runtime.busy) throw new Error("Agent settings changed while its turn is running");
    found?.runtime.close();
    const configured = configure?.();
    const runtime = new AgentRuntime({ ...req, mcp: configured?.mcp ?? req.mcp }, this.options.spawn ?? ((tool, args, opts) => spawnCli(adapters[tool].bin, args, opts)),
      this.options.idleMs ?? (isWorker(req) ? 10 : 60) * 60_000, // Claude's prompt cache lasts an hour on a subscription
      this.options.backgroundMs ?? 4 * 60 * 60_000,
      () => queueMicrotask(() => this.trim()));
    if (configured) runtime.child.once("close", () => configured.close());
    this.entries.set(scope, { signature, runtime });
    this.owned.add(runtime);
    runtime.child.once("close", () => { this.owned.delete(runtime); if (this.entries.get(scope)?.runtime === runtime) this.entries.delete(scope); });
    this.trim(runtime);
    return runtime;
  }
  // Closes the idle agents there is no room for: finished workers first, then the one unused for longest.
  private trim(keep?: AgentRuntime) {
    const idle = [...this.owned].filter(r => r !== keep && r.spareable).sort((a, b) => Number(isWorker(b.req)) - Number(isWorker(a.req)) || a.used - b.used);
    const room = (this.options.room ?? idleRoom)() - (keep ? 1 : 0);
    for (const r of idle.slice(0, Math.max(0, idle.length - room))) r.close();
  }
  invalidate(tool?: ToolId) { for (const [key, e] of this.entries) if (!tool || e.runtime.req.tool === tool) { e.runtime.close(); this.entries.delete(key); } }
  async close() { const all = [...this.owned]; this.invalidate(); for (const r of all) r.close(); await Promise.all(all.map(r => r.closed)); }
}
