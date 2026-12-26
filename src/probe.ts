// Ask each CLI what this account and folder can use: models, skills, MCP servers, plan.
// Every answer comes from the CLI's own control protocol; no prompt is sent, so no model call is made.
import { spawn, execFile, ChildProcess, SpawnOptionsWithoutStdio } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { adapters, codexLogin, codexServer, opencodeIsDesktop, ToolId } from "./adapters";
import { acpInit, acpCaps } from "./acp";

// Windows looks for a program in the current folder before PATH, so a project's own codex.cmd or git.exe would run instead
// of the real one. This turns that off for every process CrewClip starts; the app and the MCP server both load this file.
process.env.NoDefaultCurrentDirectoryInExePath = "1";

// A name on PATH needs shell: true to resolve npm .cmd shims on Windows; a full path runs directly, so spaces in it are
// safe. Callers keep args fixed or validated and send prompts on stdin, so the shell never sees user text.
// OpenCode works in $PWD, not the process cwd, so an inherited PWD (app started from a terminal) sends it to the wrong folder.
export const spawnCli = (bin: string, args: string[], opts: SpawnOptionsWithoutStdio) =>
  spawn(bin, args, { ...opts, env: opts.cwd ? { ...(opts.env ?? process.env), PWD: String(opts.cwd) } : opts.env, shell: !path.isAbsolute(bin) });

// `group` sorts a long list under its provider (OpenCode lists every provider it can reach).
export interface Model { value: string; label: string; description?: string; efforts: string[]; group?: string }
export interface Skill { name: string; description: string; hint?: string; source: "account" | "local" | "builtin" }
export interface Server { name: string; status: "connected" | "needs-auth" | "failed" | "pending"; tools?: number; account?: boolean; error?: string }
// models[0] is always the CLI's default, with value "" so no --model flag is passed. mcp is undefined while still being checked.
export interface Capabilities { account?: string; models: Model[]; skills: Skill[]; mcp?: Server[]; error?: string }
let probeEpoch = 0;

export function credentialStamp(tool: ToolId, env: NodeJS.ProcessEnv) {
  // OpenCode's credsFile is its database, which every message changes; its logins are in auth.json.
  const file = tool === "opencode" ? ".local/share/opencode/auth.json" : adapters[tool]?.credsFile;
  const home = env.USERPROFILE ?? env.HOME ?? "";
  try {
    if (!file) return "";
    const full = path.join(home, file), stat = fs.statSync(full);
    let identity: unknown;
    if (tool === "claude") {
      const auth = JSON.parse(fs.readFileSync(full, "utf8"));
      let account;
      try { account = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8")).oauthAccount; } catch {}
      const oauth = auth.claudeAiOauth;
      identity = oauth && account?.accountUuid
        ? [account.accountUuid, account.organizationUuid, oauth.scopes, oauth.subscriptionType, oauth.rateLimitTier]
        : auth;
    } else if (tool === "codex") {
      const auth = JSON.parse(fs.readFileSync(full, "utf8"));
      identity = auth.tokens?.account_id ? [auth.auth_mode, auth.OPENAI_API_KEY, auth.tokens.account_id] : auth;
    } else return `${stat.mtimeMs}:${stat.size}`;
    return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  } catch { return ""; }
}
export class CapabilityCache {
  private entries = new Map<string, { promise: Promise<Capabilities>; partial?: Capabilities; value?: Capabilities; at: number; subscribers: Set<(c: Capabilities) => void> }>();
  constructor(private discover = probeUncached, private ttl = 5 * 60_000) {}
  clear() { this.entries.clear(); }
  // A worker's env differs only by its marker, which changes nothing an agent reports.
  private key(tool: ToolId, cwd: string, env: NodeJS.ProcessEnv) {
    return createHash("sha256").update(JSON.stringify([tool, path.resolve(cwd), Object.entries(env).filter(([k]) => k !== "CREWCLIP_DELEGATED").sort(), credentialStamp(tool, env)])).digest("hex");
  }
  // For checking a model name. A good answer does for a day: a new login or key makes a new entry, and asking
  // again would hold the worker for a whole CLI start.
  models(tool: ToolId, cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Capabilities> {
    const entry = this.entries.get(this.key(tool, cwd, env)), known = entry && Date.now() - entry.at < 24 * 3600_000 ? entry.value : undefined;
    if (known && (!known.error || (known.account && known.models.length > 1)) && !signal?.aborted) return Promise.resolve(known);
    return new Promise((resolve, reject) => {
      const cleanup = () => signal?.removeEventListener("abort", abort);
      const abort = () => { cleanup(); reject(new Error("Capability discovery cancelled")); };
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      const ready = (caps: Capabilities) => { cleanup(); resolve(caps); };
      this.get(tool, cwd, env, ready).then(ready, error => { cleanup(); reject(error); });
    });
  }
  get(tool: ToolId, cwd: string, env: NodeJS.ProcessEnv, early: (c: Capabilities) => void = () => {}, force = false): Promise<Capabilities> {
    const key = this.key(tool, cwd, env);
    const entry = this.entries.get(key);
    if (entry && (!entry.value || (!force && Date.now() - entry.at < (entry.value.error ? 10_000 : this.ttl)))) {
      if (entry.partial) early(entry.partial);
      if (!entry.value) entry.subscribers.add(early);
      return entry.promise;
    }
    if (this.entries.size >= 128) this.entries.delete(this.entries.keys().next().value!);
    const subscribers = new Set([early]);
    const current: NonNullable<typeof entry> = { subscribers, at: Date.now(), promise: Promise.resolve({ models: [], skills: [] }) };
    this.entries.set(key, current);
    const epoch = probeEpoch;
    current.promise = Promise.resolve().then(() => {
      if (epoch !== probeEpoch) throw new Error("Capability probe cancelled during shutdown");
      return this.discover(tool, cwd, env, caps => {
        current.partial = caps;
        for (const subscriber of subscribers) subscriber(caps);
      });
    }).then(value => { current.value = value; current.at = Date.now(); subscribers.clear(); return value; }, e => {
      subscribers.clear(); this.entries.delete(key); throw e;
    });
    return current.promise;
  }
}
export const capabilityCache = new CapabilityCache();
export const probe = (tool: ToolId, cwd: string, env: NodeJS.ProcessEnv, early?: (c: Capabilities) => void, force = false) => capabilityCache.get(tool, cwd, env, early, force);
export const probeModels = (tool: ToolId, cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) => capabilityCache.models(tool, cwd, env, signal);

// shell: true puts cmd.exe between us and the agent, so kill() alone leaves the agent running; end the whole tree.
// Only while it runs: an exited process's pid can already belong to something else.
export const killTree = (c: ChildProcess) => {
  if (c.pid && c.exitCode === null && c.signalCode === null) spawn("taskkill", ["/pid", String(c.pid), "/T", "/F"], { stdio: "ignore" });
};
const probeProcesses = new Set<ChildProcess>();
function trackProbe<T extends ChildProcess>(child: T): T {
  probeProcesses.add(child); child.once("close", () => probeProcesses.delete(child)); return child;
}
export async function closeProbes() {
  probeEpoch++; capabilityCache.clear();
  await Promise.all([...probeProcesses].map(child => new Promise<void>(resolve => {
    child.once("close", () => resolve()); killTree(child);
  })));
}

// Send JSON requests to a CLI and collect the replies `reply` keeps, until `done` says it has enough or time runs out.
function ask(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, requests: object[],
  reply: (o: any, write: (o: object) => void) => [string, any] | undefined,
  done: (got: Record<string, any>) => boolean, ms = 60000): Promise<Record<string, any>> {
  return new Promise((resolve) => {
    const child = trackProbe(spawnCli(bin, args, { cwd, env }));
    const got: Record<string, any> = {};
    let buf = "", ended = false;
    const write = (o: object) => { if (!ended) child.stdin.write(JSON.stringify(o) + "\n"); };
    const end = () => { if (ended) return; ended = true; clearTimeout(timer); killTree(child); resolve(got); };
    const timer = setTimeout(end, ms);
    child.stdout.on("data", (d) => {
      buf += d;
      const lines = buf.split("\n");
      buf = lines.pop()!;
      for (const line of lines) {
        // A reply shaped differently than expected must not throw inside this stream handler (it would crash main).
        try { const r = reply(JSON.parse(line), write); if (r) got[r[0]] = r[1]; } catch {}
      }
      if (done(got)) end();
    });
    child.stdin.on("error", () => {});
    child.on("error", end);
    child.on("close", end);
    requests.forEach(write);
  });
}

const accountSkill = / \(claude\.ai sync\)$/;

export function claudeCaps(init: any, status: any): Capabilities {
  const all: any[] = init?.models ?? [];
  const def = all.find((m) => m.value === "default");
  const same = all.find((m) => m !== def && m.resolvedModel === def?.resolvedModel);
  const efforts = (m: any): string[] => m?.supportedEffortLevels ?? [];
  return {
    account: init?.account?.subscriptionType ?? (init?.account?.apiKeySource ? "API key" : undefined),
    models: [
      { value: "", label: same ? `Default · ${same.displayName}` : "Default model", efforts: efforts(def) },
      ...all.filter((m) => m !== def).map((m) => ({ value: m.value, label: m.displayName, description: m.description, efforts: efforts(m) })),
    ],
    skills: (init?.commands ?? []).map((c: any) => ({
      name: c.name,
      description: (c.description ?? "").replace(/ \((?:user|claude\.ai sync)\)$/, ""),
      hint: c.argumentHint || undefined,
      source: c.builtin ? "builtin" : accountSkill.test(c.description ?? "") ? "account" : "local",
    })),
    mcp: (status?.mcpServers ?? []).map((s: any) => ({
      name: s.name,
      status: s.status === "connected" || s.status === "needs-auth" || s.status === "failed" ? s.status : "pending",
      tools: s.tools?.length,
      account: s.source === "claudeai" || undefined,
      error: s.error,
    })),
  };
}

export function codexCaps(models: any, skills: any, status: any, account: any): Capabilities {
  const list: any[] = (models?.data ?? []).filter((m: any) => !m.hidden);
  const def = list.find((m) => m.isDefault);
  const efforts = (m: any): string[] => (m?.supportedReasoningEfforts ?? []).map((e: any) => e.reasoningEffort);
  const a = account?.account;
  return {
    account: a?.type === "chatgpt" ? `ChatGPT ${a.planType}` : a?.type === "apiKey" ? "API key" : undefined,
    models: [
      { value: "", label: def ? `Default · ${def.displayName}` : "Default model", efforts: efforts(def) },
      ...list.map((m) => ({ value: m.model, label: m.displayName, description: m.description, efforts: efforts(m) })),
    ],
    skills: (skills?.data ?? []).flatMap((e: any) => e.skills ?? []).filter((s: any) => s.enabled)
      .map((s: any) => ({ name: s.name, description: s.shortDescription ?? s.description, source: "local" })),
    mcp: (status?.data ?? []).map((s: any) => ({
      name: s.name,
      status: s.toolsError || s.runtimeStatus === "failed" ? "failed" : s.authStatus === "notLoggedIn" ? "needs-auth" : "connected",
      tools: Object.keys(s.tools ?? {}).length,
      account: s.name === "codex_apps" || undefined, // the server Codex uses for the ChatGPT account's connected apps
      error: s.toolsError ?? undefined,
    })),
  };
}

// Codex lists the models it shipped with, whatever the API key may use. OpenAI names the ones it may: the others go, and
// ones Codex does not list come in under a heading of their own. Asking is free. No model is named here, so new ones need
// no change: what counts as a chat model is taken from the names Codex lists ("gpt-" and a number, today).
export function codexKeyModels(caps: Capabilities, ids: string[]): Capabilities {
  const [def, ...listed] = caps.models, may = new Set(ids);
  const models = listed.filter(m => may.has(m.value));
  const family = (id: string) => id.match(/^\D+(?=\d)/)?.[0], families = new Set(listed.map(m => family(m.value)));
  const others = ids.filter(id => family(id) && families.has(family(id)) && !/-\d{4}-\d\d-\d\d$/.test(id) && !listed.some(m => m.value === id));
  const known = models.some(m => def.label === `Default · ${m.label}`);
  return { ...caps, models: [known ? def : { ...def, label: "Default model" }, ...models, ...others.map(id => ({ value: id, label: id, efforts: [], group: "Not in Codex's own list, may not work" }))] };
}
async function openaiModels(key: string): Promise<{ ids?: string[]; error?: string }> {
  try {
    const res = await fetch("https://api.openai.com/v1/models", { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return { error: `OpenAI answered ${res.status} for the saved API key. Check the key.` };
    return { ids: ((await res.json()) as any).data.sort((a: any, b: any) => (b.created ?? 0) - (a.created ?? 0)).map((m: any) => String(m.id)) }; // newest first
  } catch { return { error: "OpenAI did not say which models the API key can use. Check the internet connection and the key." }; } // the error itself can quote the key
}

export function geminiModels(list: any): Model[] {
  return [{ value: "", label: "Default model", efforts: [] },
    ...(list?.models ?? [])
      .filter((m: any) => m.supportedGenerationMethods?.includes("generateContent") && /^models\/gemini/.test(m.name))
      .map((m: any) => ({ value: m.name.slice("models/".length), label: m.displayName, description: m.description, efforts: [] }))];
}

export function opencodeModels(out: string): Model[] {
  return [{ value: "", label: "Default model", efforts: [] },
    ...out.split(/\r?\n/).filter((l) => /^[\w.-]+\/\S+$/.test(l))
      .map((l) => ({ value: l, label: l.slice(l.indexOf("/") + 1), group: l.slice(0, l.indexOf("/")), efforts: [] }))];
}

// MCP status is slow (every server has to start), so `early` gets models, skills and the account as soon as they arrive.
async function probeUncached(tool: ToolId, cwd: string, env: NodeJS.ProcessEnv, early: (c: Capabilities) => void = () => {}): Promise<Capabilities> {
  const epoch = probeEpoch;
  const late = "MCP servers did not report in time.";
  if (tool === "claude") {
    const mcpStatus = { type: "control_request", request_id: "mcp", request: { subtype: "mcp_status" } };
    let polls = 0;
    const r = await ask("claude",
      ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence"],
      cwd, env,
      [{ type: "control_request", request_id: "init", request: { subtype: "initialize" } }],
      (o, write) => {
        if (o.type !== "control_response") return;
        const { request_id: id, response: body } = o.response;
        if (id === "init") {
          if (body) { write(mcpStatus); early({ ...claudeCaps(body, {}), mcp: undefined }); }
          return ["init", body ?? null];
        }
        // claude.ai connectors load over the network after startup, so ask again until they show up (8 s at most).
        if (!body?.mcpServers?.some((s: any) => s.source === "claudeai") && ++polls < 8) { setTimeout(() => write(mcpStatus), 1000); return; }
        return ["mcp", body];
      },
      (got) => got.init === null || "mcp" in got);
    if (!r.init) return { models: claudeCaps({}, {}).models, skills: [], mcp: [], error: "Claude Code did not answer." };
    return { ...claudeCaps(r.init, r.mcp), ...(r.mcp ? {} : { error: late }) };
  }
  if (tool === "codex") {
    const parts: Record<number, any> = {};
    const login = codexLogin(env), access = login && openaiModels(env.OPENAI_API_KEY!);
    const allowed = async (caps: Capabilities): Promise<Capabilities> => {
      const a = await access;
      if (!a) return caps;
      // Without OpenAI's answer only the default is sure, and with an error the last known list stays in use.
      return a.ids ? codexKeyModels(caps, a.ids) : { ...codexKeyModels(caps, []), error: a.error };
    };
    const r = await ask("codex", codexServer(env), cwd, env,
      [{ id: 0, method: "initialize", params: { clientInfo: { name: "crewclip", version: "0.1.0" }, capabilities: null } },
       { method: "initialized" },
       ...(login ? [{ id: 5, ...login }] : []),
       { id: 1, method: "model/list", params: {} },
       { id: 2, method: "skills/list", params: { cwds: [cwd] } },
       { id: 3, method: "mcpServerStatus/list", params: { detail: "toolsAndAuthOnly" } },
       { id: 4, method: "account/read", params: {} }],
      (o) => {
        if (typeof o.id !== "number" || o.id < 1 || "method" in o) return; // requests from the server carry an id too
        parts[o.id] = o.result;
        if (o.id !== 3 && [1, 2, 4].every((i) => i in parts)) void allowed({ ...codexCaps(parts[1], parts[2], {}, parts[4]), mcp: undefined }).then(early);
        return [String(o.id), o.result];
      },
      (got) => ["1", "2", "3", "4"].every((id) => id in got));
    if (!r["1"]) return { ...codexCaps({}, {}, {}, {}), error: "Codex did not answer." };
    // An expired login still leaves its file behind, and Codex then lists only the models it shipped with.
    const signedOut = r["4"]?.requiresOpenaiAuth && !r["4"].account && !env.OPENAI_API_KEY;
    const error = signedOut ? "Codex is not signed in, so this is its built-in model list. Sign in again to get the newest models." : r["3"] ? undefined : late;
    return allowed({ ...codexCaps(r["1"], r["2"], r["3"], r["4"]), ...(error ? { error } : {}) });
  }
  if (tool === "opencode") {
    // `models` lists provider/model for every provider OpenCode can reach with this env (keys included).
    const list = () => new Promise<[string, string]>((resolve) => trackProbe(execFile(adapters.opencode.bin, ["models", ...(opencodeIsDesktop ? ["--standalone"] : [])],
      { cwd, env, timeout: 60000, maxBuffer: 4 << 20, shell: !path.isAbsolute(adapters.opencode.bin) },
      (_err, stdout, stderr) => resolve([stdout ?? "", stderr ?? ""]))));
    let [out, err] = await list();
    // OpenCode 2.1 sometimes fails at startup ("Location plugins did not finish activating"); a second try clears it.
    if (epoch === probeEpoch && opencodeModels(out).length < 2) [out, err] = await list();
    const models = opencodeModels(out);
    return { models, skills: [], mcp: [], ...(models.length > 1 ? {} : { error: `OpenCode listed no models: ${err.trim().split("\n")[0] || "no output"}` }) };
  }
  if (adapters[tool].acp) {
    // Models belong to a session here, so this opens one and leaves it unused.
    const rpc = (id: number, method: string, params: object) => ({ jsonrpc: "2.0", id, method, params });
    const r = await ask(adapters[tool].bin, adapters[tool].args({ mode: "" }), cwd, env, [rpc(1, "initialize", acpInit)],
      (o, write) => {
        if (o.method) return;
        if (o.error) return ["error", String(o.error.message ?? "The agent refused the request")];
        if (o.id === 1) write(rpc(2, "session/new", { cwd, mcpServers: [] }));
        else if (o.id === 2) return ["session", o.result];
      },
      (got) => "session" in got || "error" in got, 180_000);
    return r.session ? acpCaps(r.session) : { ...acpCaps({}), error: r.error ?? `${adapters[tool].label} did not answer over ACP. Check its command.` };
  }
  // The Gemini CLI has no model list of its own; ask the Gemini API with the same key the CLI will use.
  const key = env.GEMINI_API_KEY;
  if (!key) return { models: geminiModels({}), skills: [], mcp: [] };
  try {
    const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000", { headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return { models: geminiModels({}), skills: [], mcp: [], account: "API key", error: `Gemini API answered ${res.status}.` };
    return { account: "API key", models: geminiModels(await res.json()), skills: [], mcp: [] };
  } catch (err) {
    return { models: geminiModels({}), skills: [], mcp: [], account: "API key", error: String(err) };
  }
}
