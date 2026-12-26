import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicJSON } from "./atomic";
import { projectKey } from "./memory";

// Files and folders in which a project names commands that an agent runs by itself. Codex is not here: it asks about its own.
const claudeSettings = [".claude/settings.json", ".claude/settings.local.json"];
const sources = [...claudeSettings, ".claude/hooks", ".mcp.json", ".gemini/settings.json", "opencode.json", "opencode.jsonc",
  ".opencode/opencode.json", ".opencode/opencode.jsonc", ".opencode/plugin", ".opencode/plugins", ".opencode/tool", ".opencode/tools"];

function read(name: string, file: string, seen: { files: number }): string[] {
  if (++seen.files > 500) return [`${name} too many files ${Math.random()}`]; // e.g. a link to a whole disk
  let text: string | Buffer;
  try {
    if (fs.statSync(file).isDirectory()) return fs.readdirSync(file).flatMap(n => read(`${name}/${n}`, path.join(file, n), seen));
    text = fs.readFileSync(file);
  } catch (e) {
    if (["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) return [];
    text = `unreadable ${Math.random()}`; // never the same as a trusted one
  }
  if (claudeSettings.includes(name)) try {
    // "Always allow" writes the user's own answers here, so those do not count as a change.
    const { permissions: { allow: _allow, ...permissions } = {} as Record<string, unknown>, ...rest } = JSON.parse(String(text));
    if (!Object.keys(rest).length && !Object.keys(permissions).length) return [];
    text = JSON.stringify([rest, permissions]);
  } catch { /* not plain JSON: any change counts */ }
  return [`${name} ${createHash("sha256").update(text).digest("hex")}`];
}
// Agents also read these from the folders above a project. The user's home folder holds their own settings, so it ends there.
function commandsIn(cwd: string): string[] {
  const found: string[] = [], home = projectKey(os.homedir()), seen = { files: 0 };
  for (let dir = projectKey(cwd), first = true; first || dir !== home; first = false) {
    for (const s of sources) found.push(...read(s, path.join(dir, s), seen));
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return [...new Set(found)];
}

// Folders the user trusts, each with the command files it had when they said so. Agents run those as soon as they start in
// the folder, so none starts in a folder that is not listed, or that got a new or changed one since: another agent may have
// written it. Kept in CrewClip's own data, never in the project.
// shortcut: a script elsewhere in the project that a trusted hook starts is not watched, as any file can be one; list it here if that bites.
export class TrustStore {
  constructor(private file: string) {}
  private all(): Record<string, string[]> {
    try { const x = JSON.parse(fs.readFileSync(this.file, "utf8")); return x && typeof x === "object" && !Array.isArray(x) ? x : {}; }
    catch { return {}; } // none yet, or unreadable: ask again
  }
  // What the user has to decide on: undefined when the folder is trusted as it is.
  // `add` takes `commands` from here, so that a file that changes while the user reads the question is not trusted with it.
  pending(cwd: string, as = cwd): { known: boolean; changed: string[]; commands: string[] } | undefined {
    const old = this.all()[projectKey(as)], commands = commandsIn(cwd);
    const changed = commands.filter(c => !old?.includes(c)).map(c => c.slice(0, c.lastIndexOf(" ")));
    return old && !changed.length ? undefined : { known: !!old, changed, commands };
  }
  // as: another folder of the same project (a worktree, a subfolder) goes by what the user trusted there.
  has(cwd: string, as = cwd) { return !this.pending(cwd, as); }
  add(cwd: string, commands = commandsIn(cwd)) { atomicJSON(this.file, { ...this.all(), [projectKey(cwd)]: commands }); }
}
