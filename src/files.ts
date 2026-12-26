// The files of a project, for the @ menu of the composer.
import fs from "node:fs";
import path from "node:path";
import { git } from "./git";

const MAX_FILES = 20_000;

// Paths relative to `cwd`, with forward slashes. Git leaves out what the project ignores; without git, dependencies and hidden folders are left out.
async function listFiles(cwd: string): Promise<string[]> {
  const listed = await git(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"]);
  if (listed.ok) return listed.out.split("\0").filter(Boolean);
  const files: string[] = [], dirs = [""];
  for (const dir of dirs) { // grows as it goes, so files near the top come first
    if (files.length >= MAX_FILES) break;
    for (const e of await fs.promises.readdir(path.join(cwd, dir), { withFileTypes: true }).catch(() => [])) {
      if (e.isFile()) files.push(dir + e.name);
      else if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") dirs.push(`${dir}${e.name}/`);
    }
  }
  return files;
}

// Best first: the name starts with the query, then the name contains it, then the path does. Short paths win ties.
export function matchFiles(files: string[], query: string, limit = 50): string[] {
  const q = query.toLowerCase().replace(/\\/g, "/");
  const rank = (f: string) => {
    const p = f.toLowerCase(), name = p.slice(p.lastIndexOf("/") + 1);
    return name.startsWith(q) ? 0 : name.includes(q) ? 1 : p.includes(q) ? 2 : 3;
  };
  return files.map((f) => ({ f, r: rank(f) })).filter(({ r }) => r < 3)
    .sort((a, b) => a.r - b.r || a.f.length - b.f.length || (a.f < b.f ? -1 : 1)).slice(0, limit).map(({ f }) => f);
}

let last: { cwd: string; at: number; files: Promise<string[]> } | undefined; // one list serves the keystrokes of one search
export async function findFiles(cwd: string, query: string): Promise<string[]> {
  if (last?.cwd !== cwd || Date.now() - last.at > 10_000) last = { cwd, at: Date.now(), files: listFiles(cwd) };
  return matchFiles(await last.files, query).filter((f) => fs.existsSync(path.join(cwd, f))); // git still lists a file deleted since the last commit
}
