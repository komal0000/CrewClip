# Runtime and delegation implementation

Approved plan: Improve CrewClip's agent runtime and delegation (2026-10-28).

- Restore: complete. Moved the previous wholesale import and its documentation/tooling out of the repository; restored only its three tracked configuration changes. No application profile was touched.
- Runtime: complete. Native Claude streaming input and Codex app-server survive completed turns; Gemini/OpenCode retain isolated one-shot execution. Idle expiry (now 60 minutes, 10 for workers; see ARCHITECTURE.md, "Warm processes") and shutdown release owned runtimes and capability probes. OAuth refresh preserves identity; account, key, permission, model, effort, instruction and delegation changes invalidate reuse.
- Workers: complete. Main owns desktop execution. Desktop and standalone MCP share the managed scheduler, two-worker cap, target-folder locks and six tools: `run_agent`, `list_models`, `start_agent`, `send_agent`, `wait_agents`, `stop_agent`. Worker records use a separate atomic JSON store under the existing profile's `workers` directory. Unfinished records become interrupted on restart without replay.
- UI: complete. Existing project picker and preferences remain; worker cards provide model/status/output/activity/usage, follow-ups, stop and approval controls. Orphan workers remain visible when their lead turn was never saved. Worker usage participates in session budgets and the Usage view.

Pre-flight: main and MCP currently each spawn agents; both must use the runtime pool. Renderer treats process exit as turn completion; keep its completion event while decoupling process lifetime. Worker persistence must not share the renderer's thread file writer.

Ruling: use the existing feature branch and workspace, preserving its uncommitted work, rather than creating another checkout.

## Review and verification

Independent review found six material issues. Each was reproduced and fixed: standalone read-only handling; conflicting outside target folders; live budget usage without double counting; late interrupt replies affecting another turn; orphan worker cards; and holding cancelled writer locks until process closure. The last two tests were also run with their fixes temporarily removed and failed as expected, then restored. No review findings were deferred.

Verification commands:

- `npm test` — protocol, persistence, scheduler, credential isolation, cache and existing application tests.
- `npm run test:ui` — actual renderer/preload with fixtures; original project flow, worker controls/orphans, saved conversations, keyboard/navigation and four window sizes.
- `npm run test:runtime` — actual Electron main/preload/renderer and MCP pipe against local protocol peers; worker and lead process reuse, approvals/inbox, follow-up, cancellation, persistence and reload. Fixture profiles stay in the system temp directory because Chromium locks them until exit.
- `node scripts/bench-runtime.js --self-test` — benchmark aggregation without provider calls.
- `npm run bench:runtime -- --live` — explicit live provider benchmark; uses small provider calls and native authentication, not a Cindy account.

Final verification: build and 65/65 unit tests passed, both UI and full desktop/MCP integration suites passed, and the app exited cleanly. Real Claude and Codex managed workers each completed two turns with valid replies while reusing one native CLI process tree per provider. See `runtime-validation.md` for final results and limits.

The attempted alternating performance comparison is **inconclusive**: the legacy CLI resume path timed out after 120 seconds before the five paired trials completed. No speedup is claimed. Raw local report: `.taste-skill/runtime-benchmark.json`. Concurrent local verification and provider/network variation were not isolated.
