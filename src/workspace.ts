import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";

const inside = (a: string, b: string) => { const rel = path.relative(a, b); return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); };
export const overlaps = (a: string, b: string) => inside(a, b) || inside(b, a);

export class WorkspaceCoordinator {
  private writers = new Map<string, { dir: string; holders: number }>();
  private changed = new EventEmitter();
  onRelease(fn: () => void) { this.changed.on("release", fn); }
  owns(owner: string, cwd: string) { const lease = this.writers.get(owner); return !!lease && overlaps(lease.dir, fs.realpathSync(cwd)); }
  covers(owner: string, cwd: string) { const lease = this.writers.get(owner); return !!lease && inside(lease.dir, fs.realpathSync(cwd)); }
  // Shares the owner's folder with its worker. The folder stays taken until both have let go, so a worker that outlives
  // the lead's turn keeps everyone else out.
  lend(owner: string, cwd: string) { return this.covers(owner, cwd) ? this.hold(owner) : undefined; }
  private hold(owner: string) {
    const lease = this.writers.get(owner)!;
    let held = true;
    lease.holders++;
    return () => {
      if (!held) return;
      held = false;
      if (!--lease.holders) { this.writers.delete(owner); this.changed.emit("release"); }
    };
  }
  taken(cwd: string) { const dir = fs.realpathSync(cwd); return [...this.writers.values()].some(lease => overlaps(lease.dir, dir)); }
  tryAcquire(owner: string, cwd: string): (() => void) | undefined {
    if (this.taken(cwd)) return;
    cwd = fs.realpathSync(cwd);
    this.writers.set(owner, { dir: cwd, holders: 0 });
    return this.hold(owner);
  }
  async acquire(owner: string, cwd: string, signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) throw new Error("Stopped before acquiring project");
    const lease = this.tryAcquire(owner, cwd);
    if (lease) return lease;
    return new Promise((resolve, reject) => {
      const clear = () => { this.changed.off("release", check); signal.removeEventListener("abort", abort); };
      const check = () => {
        const release = this.tryAcquire(owner, cwd);
        if (release) { clear(); resolve(release); }
      };
      const abort = () => { clear(); reject(new Error("Stopped while waiting for project")); };
      this.changed.on("release", check); signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort(); else check();
    });
  }
}
