import fs from "node:fs";
import path from "node:path";
import { atomicJSON } from "./atomic";
import { projectKey } from "./memory";

// One shell command per project, run in each new worker worktree before the worker starts (e.g. npm ci). Kept in
// CrewClip's own data, never read from the repository: a cloned project must not be able to run commands here.
export class SetupStore {
  private file: string;
  constructor(root: string) { this.file = path.join(root, "worker-setup.json"); }
  private all(): Record<string, string> {
    try { return JSON.parse(fs.readFileSync(this.file, "utf8")); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return {}; throw e; } // saving over a damaged file would lose the other projects
  }
  get(cwd: string): string { return this.all()[projectKey(cwd)] ?? ""; }
  save(cwd: string, raw: unknown): string {
    const command = typeof raw === "string" ? raw.trim() : "";
    if (typeof raw !== "string" || command.length > 1000 || /[\r\n]/.test(command)) throw new Error("The setup command must be one line of at most 1000 characters");
    const { [projectKey(cwd)]: _old, ...rest } = this.all();
    atomicJSON(this.file, command ? { ...rest, [projectKey(cwd)]: command } : rest);
    return command;
  }
}
