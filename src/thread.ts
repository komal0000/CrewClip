import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { RunOpts, ToolId } from "./adapters";
import { atomicJSON } from "./atomic";

type Settings = Partial<Pick<RunOpts, "model" | "effort" | "mode">>;
// One CrewClip session as the renderer saves it: each finished turn, and the CLI session id each agent resumes next.
export type Turn = {
  turnId?: string;
  tool: ToolId; prompt: string; meta: string;
  items: ({ tool: string; detail: string; title?: string } | { text: string })[]; // activity lines and reply markdown, in the order shown
  usage?: { input: number; output: number }; exitCode: number | null; stopped: boolean; ms: number;
  workers?: Partial<Record<ToolId, { input: number; output: number }>>; // tokens used by the agents a lead delegated to
  diff?: string; // what the turn changed in the project folder (unified diff), when it is a git repository
  at?: number; // when it started; older turns have none and count at their session's last update
  settings?: Settings; files?: string[]; // what it was sent with (files: attached paths), so a retry sends the same
  interrupted?: boolean; handoff?: string;
  trees?: [string, string]; // the project folder before and after the turn (git trees), when it changed files
  wake?: boolean; // Claude began it by itself when background work ended; prompt is what Claude reported, not a message
  routed?: { model: string; why: string }; // what Auto picked for it
  undone?: number; // when the user put the files back as they were before the turn
};
// A follow-up typed while its agent was busy; it goes out when that agent's turn ends.
export type Queued = { id: string; tool: ToolId; prompt: string; meta: string; settings?: Settings; files?: string[] };
export type Thread = { title: string; updated: number; sessions: Partial<Record<ToolId, string>>; turns: Turn[]; queue?: Queued[]; pinned?: boolean };
export type SessionInfo = { id: string; title: string; updated: number; pinned?: boolean };

// A folder per project, named by a hash so any path makes a safe name; a file per session inside it.
const projectDir = (root: string, cwd: string) => path.join(root, createHash("sha256").update(cwd).digest("hex"));
// The id comes from the renderer and becomes a file name, so nothing but a plain token gets through.
const file = (root: string, cwd: string, id: string) => {
  if (!/^[\w-]{1,64}$/.test(id)) throw new Error("invalid session id");
  return path.join(projectDir(root, cwd), `${id}.json`);
};

// Lets main serve runs between files. Every 10 ms and not every file: a pause per file made a search three times slower.
let sliceStart = 0;
const turnOfTheLoop = async () => {
  if (performance.now() - sliceStart < 10) return;
  await new Promise((resolve) => setImmediate(resolve));
  sliceStart = performance.now();
};

// Close each reader before yielding: Windows cannot replace a file held by our own async read.
async function* readAll(root: string, cwd: string): AsyncGenerator<{ id: string; thread: Thread }> {
  const dir = projectDir(root, cwd);
  let names: string[];
  try { names = (await fs.promises.readdir(dir)).filter((f) => f.endsWith(".json")); } catch { return; }
  for (const f of names) {
    let thread: Thread;
    try { thread = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); }
    catch { continue; } // a half-written or foreign file shouldn't hide the rest
    yield { id: f.slice(0, -5), thread };
    await turnOfTheLoop();
  }
}

// The sidebar re-lists after every save, so a session's title is read again only when its file changed.
const listed = new Map<string, { stamp: string; info: SessionInfo }>();

// Newest first.
export async function listSessions(root: string, cwd: string): Promise<SessionInfo[]> {
  const dir = projectDir(root, cwd);
  let names: string[];
  try { names = (await fs.promises.readdir(dir)).filter((f) => f.endsWith(".json")); } catch { return []; }
  const stats = await Promise.all(names.map((f) => fs.promises.stat(path.join(dir, f)).catch(() => undefined)));
  const list: SessionInfo[] = [];
  for (const [i, f] of names.entries()) {
    const full = path.join(dir, f), st = stats[i];
    if (!st) continue;
    try {
      const stamp = `${st.mtimeMs}:${st.size}`;
      let hit = listed.get(full);
      if (hit?.stamp !== stamp) {
        const t: Thread = JSON.parse(fs.readFileSync(full, "utf8")); // whole and closed before yielding, as in readAll
        listed.set(full, hit = { stamp, info: { id: f.slice(0, -5), title: t.title, updated: t.updated, ...(t.pinned ? { pinned: true } : {}) } });
        await turnOfTheLoop();
      }
      list.push(hit.info);
    } catch { continue; }
  }
  return list.sort((a, b) => b.updated - a.updated);
}

export function loadThread(root: string, cwd: string, id: string): Thread | null {
  try { return JSON.parse(fs.readFileSync(file(root, cwd, id), "utf8")); } catch { return null; }
}

// null deletes the session.
export function saveThread(root: string, cwd: string, id: string, thread: Thread | null) {
  const f = file(root, cwd, id);
  if (!thread) return fs.rmSync(f, { force: true });
  atomicJSON(f, thread);
}

export type Hit = SessionInfo & { cwd: string; snippet: string };

// Sessions whose title, prompts, replies or activity contain the query (any case), newest first, with the first match.
export async function searchSessions(root: string, cwds: string[], query: string): Promise<Hit[]> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hits: Hit[] = [];
  for (const cwd of cwds) for await (const { id, thread: t } of readAll(root, cwd)) {
    const texts = [t.title, ...(t.turns ?? []).flatMap((u) => [u.prompt, ...u.items.map((i) => "text" in i ? i.text : `${i.tool} ${i.detail}`)])];
    const text = texts.find((x) => typeof x === "string" && x.toLowerCase().includes(q));
    if (text === undefined) continue;
    const at = text.toLowerCase().indexOf(q);
    const snippet = (at > 60 ? "…" : "") + text.slice(Math.max(0, at - 60), at + q.length + 100).replace(/\s+/g, " ");
    hits.push({ cwd, id, title: t.title, updated: t.updated, snippet });
  }
  return hits.sort((a, b) => b.updated - a.updated).slice(0, 100);
}

export type UsageRow = { day: string; cwd: string; agent: string; model?: string; input: number; output: number };
const localDay = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

// Tokens per local day, project, agent and model; a lead's workers count under their own agent.
export async function usageRows(root: string, cwds: string[]): Promise<UsageRow[]> {
  const rows = new Map<string, UsageRow>();
  const add = (day: string, cwd: string, agent: string, u?: { input: number; output: number }, model?: string) => {
    if (!u) return;
    const key = JSON.stringify([day, cwd, agent, model]);
    if (!rows.has(key)) rows.set(key, { day, cwd, agent, ...(model && { model }), input: 0, output: 0 });
    const r = rows.get(key)!;
    r.input += u.input;
    r.output += u.output;
  };
  for (const cwd of cwds) for await (const { thread: t } of readAll(root, cwd)) for (const u of t.turns ?? []) {
    const day = localDay(u.at ?? t.updated);
    add(day, cwd, u.tool, u.usage, u.routed?.model ?? u.settings?.model);
    for (const [agent, w] of Object.entries(u.workers ?? {})) add(day, cwd, agent, w);
  }
  return [...rows.values()];
}
