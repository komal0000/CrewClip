// Git helpers shared by the window (what a run changed) and the MCP server (worker worktrees). Async, so a slow
// checkout, hook or large repo never stalls other runs' output.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const git = (cwd: string, args: string[], env?: NodeJS.ProcessEnv, signal?: AbortSignal) =>
  new Promise<{ ok: boolean; out: string; err: string }>((resolve) => {
    execFile("git", args, { cwd, env, signal, encoding: "utf8", windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 },
      (e, stdout, stderr) => resolve({ ok: !e, out: (stdout ?? "").trimEnd(), err: (stderr || e?.message || "").trim() }));
  });

const inRepo = (dir: string): boolean => fs.existsSync(path.join(dir, ".git")) || (path.dirname(dir) !== dir && inRepo(path.dirname(dir)));
const indexPaths = new Map<string, { real: string; ownRepo: boolean }>(); // asking git costs a process; a .git appearing or leaving here moves it

// The working tree as a git tree id, untracked files included, without touching the real index: a temporary index
// seeded from the real one, so only files that changed get hashed. Undefined outside a git repository or on any error.
// Resolves once the files are read into the temporary index, so the agent may start editing; `tree` follows without them.
// shortcut: untracked, non-ignored files are hashed into .git/objects each time; skip big untracked trees if that bites.
export async function stage(cwd: string, signal?: AbortSignal): Promise<{ tree: Promise<string | undefined> } | undefined> {
  if (signal?.aborted) return;
  try { if (!inRepo(fs.realpathSync(cwd))) return; } catch { return; } // asking git would cost a process every turn; it follows links too
  const ownRepo = fs.existsSync(path.join(cwd, ".git")), cached = indexPaths.get(cwd);
  let real = cached?.ownRepo === ownRepo ? cached.real : undefined;
  if (!real) {
    const index = await git(cwd, ["rev-parse", "--git-path", "index"], undefined, signal);
    if (!index.ok) return;
    real = path.resolve(cwd, index.out);
    indexPaths.set(cwd, { real, ownRepo });
  }
  const tmp = path.join(os.tmpdir(), `crewclip-index-${crypto.randomUUID()}`);
  const remove = () => { try { fs.rmSync(tmp, { force: true }); fs.rmSync(`${tmp}.lock`, { force: true }); } catch { /* a stray temp file must not fail the run */ } };
  try {
    if (fs.existsSync(real)) fs.copyFileSync(real, tmp);
    const env = { ...process.env, GIT_INDEX_FILE: tmp };
    if (!(await git(cwd, ["add", "-A"], env, signal)).ok) { remove(); return; }
    return { tree: git(cwd, ["write-tree"], env, signal).then((t) => t.ok ? t.out : undefined).finally(remove) };
  } catch {
    remove();
    return; // no Changes for this run rather than a run that never gets its prompt
  }
}
// The whole snapshot, for a caller with no reason to start before the tree id exists.
export const snapshot = async (cwd: string, signal?: AbortSignal) => (await stage(cwd, signal))?.tree;

const MAX_DIFF = 300_000;

// What changed in the working tree since `before` (a snapshot): a unified diff with repo-relative paths, and the two
// snapshots, which `restore` can go back between.
export async function changesSince(cwd: string, before: string, signal?: AbortSignal): Promise<{ diff?: string; trees: [string, string] } | undefined> {
  const after = await snapshot(cwd, signal);
  if (!after || after === before) return;
  const d = await git(cwd, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", before, after], undefined, signal);
  return { trees: [before, after], ...(d.ok ? { diff: d.out.length > MAX_DIFF ? `${d.out.slice(0, MAX_DIFF)}\n[diff cut at ${MAX_DIFF} characters]` : d.out } : {}) };
}

// Takes the working tree from one snapshot to another: undo is after -> before. Only what differs between the two is
// touched, edits made since stay, and when an edit is in the way nothing changes. The real index is not touched.
// shortcut: with core.autocrlf, a file that had LF endings comes back with CRLF, as from a checkout; git sees no change.
export async function restore(cwd: string, from: string, to: string): Promise<void> {
  const patch = path.join(os.tmpdir(), `crewclip-undo-${crypto.randomUUID()}`);
  const diff = (...args: string[]) => git(cwd, ["diff", ...args, "--no-renames", "--no-relative", "--no-ext-diff", "--no-textconv", "--no-color", from, to]);
  const kept: { file: string; copy: string }[] = [];
  try {
    // Through a file, not a string: text that is not UTF-8 has to survive. The options undo what a user's git config may set.
    const [root, made, listed] = await Promise.all([git(cwd, ["rev-parse", "--show-toplevel"]),
      diff("--binary", "-U3", "--src-prefix=a/", "--dst-prefix=b/", `--output=${patch}`), diff("--name-status", "-z")]);
    if (!root.ok || !made.ok || !listed.ok) throw new Error("Git no longer has the saved copy of these files, so they can't be put back.");
    const apply = ["apply", "--whitespace=nowarn"];
    const check = await git(root.out, [...apply, "--check", patch]);
    if (!check.ok) {
      const blocked = [...new Set([...check.err.matchAll(/^error: (?:patch failed: )?(.+?)(?::\d+)?(?:: .*)?$/gm)].map((m) => m[1]))];
      throw new Error(`Nothing was changed, because these files were edited since: ${blocked.slice(0, 5).join(", ")}${blocked.length > 5 ? ` and ${blocked.length - 5} more` : ""}`);
    }
    const added: string[] = []; // the check found none of these on disk
    for (const [, status, name] of listed.out.matchAll(/(\w)\0([^\0]+)\0/g)) {
      const file = path.join(root.out, name);
      if (status === "A") added.push(file);
      else if (fs.lstatSync(file).isDirectory()) throw new Error(`Nothing was changed, because ${name} is a Git repository of its own. Undo its commits there.`);
      else if (fs.lstatSync(file).isFile()) { kept.push({ file, copy: `${patch}.${kept.length}` }); fs.copyFileSync(file, kept.at(-1)!.copy); }
    }
    const done = await git(root.out, [...apply, patch]);
    if (done.ok) return;
    // Git removes the old files before it writes the new ones, so a file another program holds open can leave it half done.
    for (const file of added) fs.rmSync(file, { force: true });
    for (const { file, copy } of kept) try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.copyFileSync(copy, file); } catch { /* the one held open, which git could not touch either */ }
    throw new Error(`Git could not write the files, so they were left as they were. Close the programs that use them and try again. ${done.err.split("\n")[0]}`);
  } finally { for (const f of [patch, ...kept.map((k) => k.copy)]) fs.rmSync(f, { force: true }); }
}
