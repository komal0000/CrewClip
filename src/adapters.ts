// One entry per agent CLI. Mirrors Paperclip's adapters: the vendor CLI owns the
// browser login and its credential store; CrewClip only spawns it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicJSON } from "./atomic";

export type ToolId = string; // a built-in agent below, or one the user connected (agents.json)
export const isToolId = (x: unknown): x is ToolId => typeof x === "string" && Object.hasOwn(adapters, x);

export interface RunOpts { model?: string; effort?: string; mode: string; sessionId?: string; mcp?: Delegation; userSettingsOnly?: boolean }
// CrewClip's delegation server (mcp.ts) for a lead, so it can call run_agent: its launch command, and a config file naming it.
export interface Delegation { server: { command: string; args: string[]; env: Record<string, string> }; file: string }
// An attached image as Claude's message takes it.
export interface Image { media_type: string; data: string }

// API keys CrewClip can save, by the env var the CLIs read them from.
export const keyNames: Record<string, string> = {
  ANTHROPIC_API_KEY: "Anthropic", OPENAI_API_KEY: "OpenAI", GEMINI_API_KEY: "Gemini",
  DEEPSEEK_API_KEY: "DeepSeek", OPENROUTER_API_KEY: "OpenRouter",
};

// Another connected agent's key is a name too; keyNames labels only the ones CrewClip knows.
export const isKeyName = (name: string) => Object.hasOwn(keyNames, name) || Object.values(adapters).some((a) => a.keys.includes(name));

// OpenCode Desktop ships its CLI inside the app instead of putting `opencode` on PATH. That build (2.1) needs
// `--standalone`, which the npm one (1.19) rejects; the npm one is driven over ACP.
const opencodeDesktop = path.join(process.env.LOCALAPPDATA ?? "", "Programs", "@opencodedesktop", "resources", "opencode-cli.exe");
export const opencodeIsDesktop = fs.existsSync(opencodeDesktop);

export interface Adapter {
  label: string;
  bin: string; // a name on PATH, or a full path to the executable
  install?: string; // how to get it, shown while it is missing
  loginCmd?: string; // opened in a visible terminal; the CLI opens the browser itself
  credsFile?: string; // under the home folder; written by the CLI's own login
  keys: string[]; // saved API keys passed to it (keyNames); for the vendor CLIs a key replaces the subscription login
  modes: [string, string][]; // [CLI value, label] for its permission or sandbox mode; the first is the default
  skillPrefix?: string; // typed before a skill name in a prompt to invoke it
  // The prompt is always sent on stdin, so args never carry user text.
  args(opts: RunOpts): string[];
  // Set when the CLI takes the prompt as a JSON message and keeps stdin open for permission answers.
  stdin?(prompt: string, images?: Image[]): string;
  // A flag taking a file whose text joins the system prompt; without one, standing instructions go ahead of the prompt.
  instructionsFlag?: string;
  acp?: boolean; // speaks the Agent Client Protocol: one warm process, live model changes, approvals in the window
  command?: string; // set for an agent the user connected: the command line as typed
}

// Codex's app-server ignores OPENAI_API_KEY in its environment, so a key has to sign in. In memory only: the user's own `codex login` stays.
export const codexServer = (env: NodeJS.ProcessEnv) => ["app-server", ...(env.OPENAI_API_KEY ? ["-c", "cli_auth_credentials_store=ephemeral"] : [])];
export const codexLogin = (env: NodeJS.ProcessEnv) => env.OPENAI_API_KEY ? { method: "account/login/start", params: { type: "apiKey", apiKey: env.OPENAI_API_KEY } } : undefined;
// Codex takes the delegation server as config overrides, parsed as TOML: '...' literals keep Windows backslashes, and the
// outer quotes keep a path with spaces whole through cmd.exe. `codex exec` can't ask the window first, so run_agent runs
// unasked (the worker's own commands still ask there); a worker may run 240 min, far past Codex's 60 s tool timeout.
// shortcut: a path containing ' breaks the literal; switch to a config file under CODEX_HOME if that ever happens.
export const codexMcp = ({ command, args, env }: Delegation["server"]) => [
  `command='${command}'`,
  `args=[${args.map((x) => `'${x}'`).join(",")}]`,
  `env={${Object.entries(env).map(([k, v]) => `${k}='${v}'`).join(",")}}`,
  "default_tools_approval_mode='approve'",
  "tool_timeout_sec=14400",
].flatMap((kv) => ["-c", `"mcp_servers.crewclip.${kv}"`]);

export const adapters: Record<ToolId, Adapter> = {
  claude: {
    label: "Claude Code",
    bin: "claude",
    install: "npm install -g @anthropic-ai/claude-code",
    loginCmd: "claude login",
    credsFile: ".claude/.credentials.json",
    keys: ["ANTHROPIC_API_KEY"],
    modes: [["acceptEdits", "Accept edits"], ["default", "Ask first"], ["plan", "Plan only"], ["auto", "Auto"]],
    skillPrefix: "/",
    // `--permission-prompt-tool stdio` sends tool approvals (MCP calls, commands) to us instead of denying them.
    args: ({ model, effort, mode, sessionId, mcp, userSettingsOnly }) => [
      "--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      ...(userSettingsOnly ? ["--setting-sources", "user"] : []), // also leaves out the project's hooks and .mcp.json
      "--permission-prompt-tool", "stdio", "--permission-mode", mode,
      ...(model ? ["--model", model] : []),
      ...(effort ? ["--effort", effort] : []),
      ...(sessionId ? ["--resume", sessionId] : []),
      ...(mcp ? ["--allowedTools", "mcp__crewclip__search_memory", "--mcp-config", `"${mcp.file}"`] : []), // quoted: the bare-name bin runs through cmd.exe, which splits a path with spaces
    ],
    stdin: (prompt, images = []) => {
      const content = images.length
        ? [...images.map((source) => ({ type: "image", source: { type: "base64", ...source } })), { type: "text", text: prompt }]
        : prompt;
      return JSON.stringify({ type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: "" }) + "\n";
    },
    instructionsFlag: "--append-system-prompt-file",
  },
  codex: {
    label: "Codex (ChatGPT)",
    bin: "codex",
    install: "npm install -g @openai/codex",
    loginCmd: "codex login",
    credsFile: ".codex/auth.json",
    keys: ["OPENAI_API_KEY"],
    modes: [["workspace-write", "Workspace write"], ["read-only", "Read only"]],
    skillPrefix: "$",
    // -c goes after `exec`: codex 0.163 lists MCP servers set before it (`codex mcp get`) but exec never starts them.
    args: ({ model, effort, mode, sessionId, mcp }) => [
      "exec", "--json", "--skip-git-repo-check", "--sandbox", mode,
      ...(model ? ["--model", model] : []),
      ...(effort ? ["-c", `model_reasoning_effort=${effort}`] : []),
      ...(mcp ? codexMcp(mcp.server) : []),
      ...(sessionId ? ["resume", sessionId] : []),
      "-",
    ],
  },
  // No browser login: Google rejects the CLI's personal-account login (IneligibleTierError
  // "UNSUPPORTED_CLIENT", Oct 2026) and points users to Antigravity. API key still works.
  gemini: {
    label: "Gemini",
    bin: "gemini",
    install: "npm install -g @google/gemini-cli",
    keys: ["GEMINI_API_KEY"],
    modes: [["auto_edit", "Accept edits"], ["plan", "Plan only"]],
    args: ({ model, mode, sessionId }) => [
      "--output-format", "stream-json", "--approval-mode", mode,
      ...(model ? ["--model", model] : []),
      ...(sessionId ? ["--resume", sessionId] : []),
    ],
  },
  // The harness for API-key providers: OpenCode reads DEEPSEEK_API_KEY / OPENROUTER_API_KEY itself. Desktop's `run` executes
  // tools without asking; --standalone gives it a private server with our env, as its shared background service never sees the keys.
  opencode: {
    label: "OpenCode",
    bin: opencodeIsDesktop ? opencodeDesktop : "opencode",
    install: "npm install -g opencode-ai",
    acp: !opencodeIsDesktop,
    credsFile: ".local/share/opencode/opencode.db", // shortcut: proves OpenCode has run here, not that an account is signed in; a failed run says so in its log
    keys: ["DEEPSEEK_API_KEY", "OPENROUTER_API_KEY"],
    modes: [["build", "Build"], ["plan", "Plan only"]], // its two built-in agents
    args: ({ model, mode, sessionId }) => !opencodeIsDesktop ? ["acp"] : [
      "run", "--standalone", "--format", "json", "--agent", mode,
      ...(model ? ["--model", model] : []),
      ...(sessionId ? ["--session", sessionId] : []),
    ],
  },
};

// Agents the user connected: any program that speaks ACP. The window and the MCP server read the same file.
export interface AgentConfig { id: ToolId; label: string; command: string; keys: string[] }
const agentsFile = () => path.join(os.homedir(), ".crewclip", "agents.json");

export function addAgent(raw: any): AgentConfig {
  const label: string = typeof raw?.label === "string" ? raw.label.trim() : "", command: string = typeof raw?.command === "string" ? raw.command.trim() : "";
  const id = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!id || label.length > 40) throw new Error("Give the agent a name of at most 40 letters and digits");
  if (isToolId(id) && !adapters[id].command) throw new Error(`${adapters[id].label} is built in; choose another name`);
  const [bin, ...args] = (command.match(/"[^"]*"|[^\s"]+/g) ?? []).map((part) => part.replace(/^"|"$/g, ""));
  if (!bin || command.length > 500) throw new Error("Enter the command that starts the agent, for example: goose acp");
  // A bare name runs through cmd.exe (npm shims need it), so nothing cmd would act on gets in. A relative path would
  // resolve inside whichever project is open.
  const direct = path.isAbsolute(bin);
  if (!direct && !/^[\w.@-]+$/.test(bin)) throw new Error("Start the command with a program name on PATH, or the full path to an .exe");
  if (direct && /\.(cmd|bat|ps1)$/i.test(bin)) throw new Error("Use the program's name on PATH, or the full path to an .exe");
  if (/[\r\n]/.test(command) || (!direct && /[&|<>^%!()]/.test(command))) throw new Error("The command cannot contain & | < > ^ % ! or brackets");
  const keys: string[] = Array.isArray(raw.keys) ? raw.keys : [];
  if (keys.length > 10 || !keys.every((k) => typeof k === "string" && /^[A-Z][A-Z0-9_]{0,60}_(KEY|TOKEN)$/.test(k))) throw new Error("API key names look like GROQ_API_KEY");
  adapters[id] = { label, bin, command, keys, acp: true, modes: [["default", "Agent's own default"], ["plan", "Plan only"]],
    args: () => direct ? args : args.map((a) => /\s/.test(a) ? `"${a}"` : a) };
  return { id, label, command, keys };
}
export function loadAgents() {
  let saved: unknown;
  try { saved = JSON.parse(fs.readFileSync(agentsFile(), "utf8")); } catch { return; }
  for (const raw of Array.isArray(saved) ? saved : []) try { addAgent(raw); } catch { /* One bad entry must not hide the others. */ }
}
export const saveAgents = () => atomicJSON(agentsFile(), Object.entries(adapters).filter(([, a]) => a.command)
  .map(([id, { label, command, keys }]) => ({ id, label, command, keys })));

export interface Activity { tool: string; detail: string; title?: string } // title: the agent's own words for what a command does
export interface Usage { input: number; output: number }
// A tool call the CLI is holding until the user answers. `suggestions` are the CLI's own "don't ask again" rules.
export interface Permission { id: string; tool: string; title?: string; server?: string; input: any; suggestions?: unknown[] }
export interface Answer { behavior: "allow" | "always" | "deny"; answers?: Record<string, string> }

// The most telling field of a tool call's input, for a one-line summary.
const pick = (i: any = {}): string =>
  String(i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? i.skill ?? i.description ?? "") ||
  (Object.keys(i).length ? JSON.stringify(i) : "");

// Codex wraps every command in `"...\powershell.exe" -Command "..."` or `bash -lc '...'`; show the inner command.
const innerCommand = (cmd: string) =>
  cmd.replace(/^"?[^"]*powershell(?:\.exe)?"?\s+(?:-NoProfile\s+)?-Command\s+|^(?:\/bin\/)?(?:ba)?sh\s+-lc\s+/i, "")
    .replace(/^(["'])([\s\S]*)\1$/, "$2");

// Claude names MCP tools `mcp__<server>__<tool>`; show them like Codex's server/tool pairs.
const toolActivity = (name: string, input: any): Activity => {
  const m = name.match(/^mcp__(.+?)__(.+)$/);
  return m ? { tool: "MCP", detail: `${m[1]}.${m[2]} ${pick(input)}`.trim() } : { tool: name, detail: pick(input), ...(input?.command && typeof input.description === "string" && input.description && { title: input.description }) };
};

// Pull the session id, assistant text, tool activity, usage and permission requests out of one JSONL line from any stream-JSON CLI.
export function parseLine(line: string): {
  sessionId?: string; text?: string; delta?: boolean; activity?: Activity[];
  usage?: Usage; permission?: Permission; cancel?: string; done?: boolean; unsupported?: string; error?: string;
} {
  let o: any;
  try { o = JSON.parse(line); } catch { return {}; }
  const sessionId = o.session_id ?? o.thread_id ?? o.sessionID;
  let text: string | undefined;
  let activity: Activity[] = [];
  let usage: Usage | undefined;
  let permission: Permission | undefined;
  let unsupported: string | undefined; // a host request CrewClip can't serve; answered with an error so the CLI doesn't wait forever
  if (o.type === "assistant") { // claude
    const content: any[] = o.message?.content ?? [];
    text = content.filter((c) => c.type === "text").map((c) => c.text).join("");
    activity = content.filter((c) => c.type === "tool_use").map((c) => toolActivity(c.name, c.input));
  } else if (o.type === "control_request" && o.request?.subtype === "can_use_tool") {
    const r = o.request;
    permission = { id: o.request_id, tool: r.tool_name, title: r.display_name, server: r.mcp_server?.name, input: r.input ?? {}, suggestions: r.permission_suggestions };
  } else if (o.type === "control_request") {
    unsupported = o.request_id;
  } else if (o.type === "item.completed" && o.item?.type === "agent_message") text = o.item.text; // codex
  else if (o.type === "item.started" && o.item?.type === "command_execution")
    activity = [{ tool: "Shell", detail: innerCommand(o.item.command ?? "") }];
  else if (o.type === "item.started" && o.item?.type === "mcp_tool_call")
    activity = [{ tool: "MCP", detail: `${o.item.server}.${o.item.tool} ${pick(o.item.arguments)}`.trim() }];
  else if (o.type === "item.completed" && o.item?.type === "file_change")
    activity = (o.item.changes ?? []).map((c: any) => ({ tool: "Edit", detail: c.path }));
  else if (o.type === "message" && o.role === "assistant") text = o.content; // gemini
  else if (o.type === "text" && o.part) text = o.part.text; // opencode: each text part arrives whole
  else if (o.type === "tool_use" && o.part) activity = [{ tool: o.part.tool, detail: pick(o.part.state?.input) }];
  else if (o.type === "tool_use") activity = [{ tool: o.tool_name, detail: pick(o.parameters) }];
  // claude and gemini end with `result`, codex with `turn.completed`; claude counts cached input separately.
  const u = (o.type === "result" || o.type === "turn.completed") && (o.usage ?? o.stats);
  if (u && typeof u.output_tokens === "number")
    usage = { input: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), output: u.output_tokens };
  // opencode's step_finish usage is left out: `run` skips it for the final step, so a sum would undercount.
  return {
    sessionId,
    text: text || undefined,
    delta: o.delta === true || undefined,
    activity: activity.length ? activity : undefined,
    usage,
    permission,
    cancel: o.type === "control_cancel_request" ? o.request_id : undefined,
    done: o.type === "result" || undefined,
    unsupported,
    error: o.type === "error" ? String(o.error?.message ?? o.message ?? o.error ?? "error") : undefined, // opencode nests the message, codex doesn't
  };
}

export const controlError = (id: string) =>
  JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: id, error: "CrewClip does not support this request." } }) + "\n";

// The line written back to Claude's stdin for a permission request. "always" applies the CLI's own suggested rule,
// which it saves where it would from its own prompt (the project's .claude/settings.local.json).
export function permissionReply(p: Permission, a: Answer, denyMessage = "The user declined this in CrewClip."): string {
  const response = a.behavior === "deny"
    ? { behavior: "deny", message: denyMessage }
    : {
        behavior: "allow",
        updatedInput: a.answers ? { ...p.input, answers: a.answers } : p.input,
        ...(a.behavior === "always" && p.suggestions?.length ? { updatedPermissions: p.suggestions } : {}),
      };
  return JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: p.id, response } }) + "\n";
}

// No leading "-", so a value can't pass as a flag. "/" and "~" appear in OpenCode model ids (openrouter/~anthropic/...).
export const isSafeArg = (s: string) => /^\w[\w./:~-]*$/.test(s);
// ACP values travel as JSON, never on a command line, and agents name their models freely (gpt-5[low]).
export const isArgFor = (tool: ToolId, s: string) => adapters[tool].acp ? s.length <= 300 && !/[\x00-\x1f]/.test(s) : isSafeArg(s);
