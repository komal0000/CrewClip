// Agent Client Protocol (agentclientprotocol.com): JSON-RPC over stdio that most coding agents speak, so one client
// connects them all. Pure helpers; runtime.ts owns the process and probe.ts asks for the models.
import type { Activity } from "./adapters";
import type { Capabilities, Model } from "./probe";

type Json = Record<string, any>;
const list = (x: unknown): Json[] => Array.isArray(x) ? x.filter((v) => v && typeof v === "object") : [];

// No client file system or terminal: the agent works in the folder with its own tools.
export const acpInit = { protocolVersion: 1, clientInfo: { name: "crewclip", version: "0.1.0" },
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } };

export type SettingKind = "model" | "thought_level" | "mode";
export interface Setting { current?: string; choices: { value: string; label: string; description?: string }[]; request(value: string): [string, Json] }

// What a session lets us set. Newer agents list settings in configOptions, older ones in models and modes.
export function acpSetting(session: Json, kind: SettingKind): Setting | undefined {
  const o = list(session.configOptions).find((x) => x.category === kind && x.type === "select");
  if (o) return { current: o.currentValue,
    choices: list(o.options).flatMap((x) => x.options ? list(x.options) : [x]).filter((x) => typeof x.value === "string").map((x) => ({ value: x.value, label: String(x.name ?? x.value), description: x.description ?? undefined })),
    request: (value) => ["session/set_config_option", { configId: o.id, value }] };
  if (kind === "model" && session.models) return { current: session.models.currentModelId,
    choices: list(session.models.availableModels).map((x) => ({ value: String(x.modelId), label: String(x.name ?? x.modelId), description: x.description ?? undefined })),
    request: (modelId) => ["session/set_model", { modelId }] };
  if (kind === "mode" && session.modes) return { current: session.modes.currentModeId,
    choices: list(session.modes.availableModes).map((x) => ({ value: String(x.id), label: String(x.name ?? x.id), description: x.description ?? undefined })),
    request: (modeId) => ["session/set_mode", { modeId }] };
}

// The agent's own mode for one of ours. "plan" must exist there: a read-only worker may not fall back to a writing mode.
export function acpMode(session: Json, mode: string): string | undefined {
  const choices = acpSetting(session, "mode")?.choices ?? [];
  const hit = choices.find((c) => c.value === mode) ?? (mode === "plan" ? choices.find((c) => /plan|read-?only/i.test(c.value)) : undefined);
  if (!hit && mode === "plan") throw new Error("This agent has no plan or read-only mode, so CrewClip cannot run it read-only.");
  return hit?.value;
}

export function acpCaps(session: Json): Capabilities {
  const model = acpSetting(session, "model"), efforts = acpSetting(session, "thought_level")?.choices.map((c) => c.value) ?? [];
  const current = model?.choices.find((c) => c.value === model.current);
  const models: Model[] = [{ value: "", label: current ? `Default · ${current.label}` : "Default model", efforts },
    ...(model?.choices ?? []).map((c) => ({ ...c, efforts: c.value === model!.current ? efforts : [] }))]; // effort levels are only known for the model in use
  return { models, skills: [], mcp: [] };
}

const kinds: Record<string, string> = { execute: "Bash", edit: "Edit", delete: "Delete", move: "Move", read: "Read", search: "Search", fetch: "Fetch" };
export const acpActivity = (call: Json): Activity => ({ tool: kinds[call.kind] ?? "Tool", detail: String(call.title ?? "") });

// Input tokens the way the other agents count them: cached ones included.
export function acpUsage(u: any) {
  const n = (x: unknown) => typeof x === "number" && Number.isFinite(x) ? x : 0;
  if (typeof u?.inputTokens !== "number" || typeof u.outputTokens !== "number") return;
  const output = u.outputTokens + n(u.thoughtTokens);
  return { input: Math.max(n(u.totalTokens) - output, u.inputTokens), output };
}
