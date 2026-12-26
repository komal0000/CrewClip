# Runtime validation — 2026-10-28

CrewClip continues to launch with `npm start`, using its original folder picker and provider authentication. No dependency was added. Cindy's complete client and launch/build tooling are no longer in the repository. Existing user profiles, including the previous imported preview profile, were preserved.

The unit suite covers real local child-process protocol peers, repeated turns, delayed turn notifications and interrupt replies, permissions, configuration/credential separation, idle expiry, process closure, worker scheduling, shared target locks, live token budgets, restart recovery, native-session follow-ups and project-scoped usage. Desktop integration checks use an isolated temporary profile and local peers; they do not use real accounts or start paid agents.

Manual live provider checks separately exercised Claude and Codex with tiny `OK` replies. These establish native protocol compatibility on this Windows installation; they do not establish a general speedup or throughput improvement.

Final results:

- Build passed; **65/65 unit tests passed**.
- Renderer/preload UI suite passed, including worker follow-ups, stop, orphan results and all four window sizes. Its conversation screenshot was visually inspected.
- Full desktop/main/MCP integration passed and exited cleanly after terminating owned agent processes.
- Live managed workers: Claude and Codex each completed an initial task and follow-up with one native CLI process tree per provider. Local raw smoke record: `.taste-skill/native-managed-smoke.json`.
- Benchmark self-check and Git whitespace check passed. All six independent-review findings were corrected with regression coverage; none were deferred.

The live comparison against legacy per-turn CLI execution failed on a legacy resumed turn after its 120-second timeout. Five alternating successful pairs were therefore unavailable. The performance verdict is **inconclusive**. The rerunnable harness records timing, provider errors, spawn counts, and retained idle process-tree memory on completed comparisons. It excludes Electron rendering and MCP pipe transit.

Platform limit: verification ran on Windows. Other operating systems and a packaged installer were not tested. Provider CLI updates can change their control protocols; failures are surfaced and tasks are never automatically replayed.
