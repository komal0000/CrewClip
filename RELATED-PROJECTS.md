# Related projects (Oct 2026)

What already exists near CrewClip: a single-user desktop app that drives the official
Claude/Codex/Gemini/OpenCode CLIs on the user's own logins, with a lead agent that
delegates to workers. Features below come from each project's README or docs
(fetched 2026-10-21); "not checked" means only a third-party summary was seen.

## At a glance

| Project | Form | License | Agents | Lead → workers | Worktrees | Status |
|---|---|---|---|---|---|---|
| [Paseo](https://github.com/getpaseo/paseo) | Desktop + iOS/Android + web + CLI, local daemon | Apache-2.0 | Claude Code, Codex, Copilot, OpenCode, Pi, Antigravity, Muse Code; 30+ via catalog; any ACP agent | Yes (agents launch and message other agents over MCP) | Yes | Active |
| [Paperclip](https://github.com/paperclipai/paperclip) | Self-hosted server + web UI | MIT | Claude, Codex, Cursor, OpenClaw, more | Yes (org chart, ticket delegation) | — | Active; desktop app on roadmap |
| [Bernstein](https://github.com/sipyourdrink-ltd/bernstein) ([docs](https://docs.bernstein.run/en/latest/architecture/ARCHITECTURE/)) | Python CLI + terminal dashboard + web GUI | Apache-2.0 | Claude, Codex, Gemini, ~30–40 CLI adapters | Yes (one planning call, then deterministic Python) | Yes | Beta |
| [Vibe Kanban](https://github.com/BloopAI/vibe-kanban) | `npx` CLI + local web UI | Apache-2.0 | 10+: Claude Code, Codex, Gemini CLI, Copilot, Amp, Cursor, OpenCode, Droid, Qwen | No (kanban cards per agent) | Yes | **Sunsetting** |
| [Claude Squad](https://github.com/smtg-ai/claude-squad) | Terminal UI (tmux) | AGPL-3.0 | Claude Code, Codex, Gemini, Aider, any command | No | Yes | Active |
| [Sculptor](https://github.com/imbue-ai/sculptor) | Desktop (macOS arm, Linux) | Open source | Claude Code, Pi, any terminal agent | Partial ("complex tasks") | Yes | Research preview |
| [opcode](https://github.com/getAsterisk/opcode) (was Claudia) | Desktop (Tauri) | AGPL | Claude Code only | No (custom background agents) | No | Releases "soon" |
| [Crystal](https://github.com/stravu/crystal) → [Nimbalyst](https://github.com/Nimbalyst/nimbalyst) | Desktop (Electron) | — | Claude Code, Codex | "Code-aware orchestration" | Yes | Crystal deprecated Feb 2026 |
| Conductor (Melty Labs) | Desktop | Closed | Claude Code, Codex, Cursor | No | Yes | macOS only; free tier + $50/mo |
| crystl | Terminal app | Closed, free tier | Any CLI agent | Yes (agents read/drive other agents' screens, paid tier) | Optional | macOS only |
| Claude Code agent teams | Built into Claude Code | — | Claude only | Yes (you see the lead's summary, not workers) | Optional | Built in |
| Ivy Tendril, ToutKit, CodeAgentSwarm, cli-agents (Rust lib) | — | — | Claude/Codex/Gemini | not checked | not checked | Only seen in a search snippet |

## Features per project

**Paseo**: closest match overall.
- A daemon on your machine; desktop, phone, web and CLI clients connect over LAN, Tailscale, SSH or an E2E-encrypted relay. No account, no telemetry.
- Uses each CLI's existing login, skills, MCP servers and project config.
- Agents create worktrees and launch/talk to other agents across providers (MCP server). Skills: `/paseo-handoff` (plan with Claude, hand to Codex), `/paseo-advisor` (second opinion), `/paseo-committee` (two contrasting agents plan together).
- Each worktree gets its own dev-server URL (no port clashes).
- Built-in editor, terminals, split panes, diff viewer whose review comments go to the agent, in-app browser with element picker.
- Git: commit, push, open PRs, watch checks, merge (GitHub, GitLab, Gitea, Forgejo, Codeberg).
- Schedules/heartbeats (cron agent runs), notifications when an agent finishes.
- Voice dictation and realtime voice; speech can run locally.
- Plugins (UI panels, providers, agent lifecycle hooks) that run on every client; TypeScript SDK `@getpaseo/client`.
- Plan usage tracking.

**Paperclip**: what CrewClip was derived from.
- Agents as an "AI company": goals, org chart, roles, delegation, ticket-based tasks with threaded comments.
- Atomic task checkout (one assignee, execution locks), session resume across runs.
- Spend tracking, budget alerts, automatic pause on runaway loops.
- Scheduled routines that create tasks; approval/review gates; plan mode with revisioned plans.
- Skill Studio/store, evals, secrets manager with per-agent access, MCP tool gateway, activity log.
- Cloud sandboxes (e2b, Cloudflare, Daytona, Modal, Kubernetes); multi-user and multi-company (out of scope for CrewClip).

**Bernstein**
- One planning LLM call turns a goal into a task graph (roles, owned files, completion signals); coordination is plain Python, no model in the loop.
- Detects installed CLIs and whether they're logged in.
- Verifies concrete signals (files exist, tests pass), not agent claims; gates for lint, types, tests, PII scan, mutation tests; cross-model reviewer; approval before merge.
- Budget per run, cost history, cost-anomaly detection, token monitor that pauses spawning.
- Sandboxes: worktree (default), Docker, E2B, Modal. Signed audit log. Slack/Discord/webhook triggers.

**Vibe Kanban** (shutting down)
- Kanban issues → workspaces with a branch, terminal and dev server each.
- Inline diff comments sent to the agent; built-in browser with devtools and device emulation.
- PRs with AI-written descriptions, merge from the UI.

**Claude Squad**
- tmux session + git worktree per agent, all in one terminal; background "auto-accept" mode.
- Preview/diff tabs, commit-and-push, pause/resume a session; profiles per agent command.

**Sculptor**
- Workspaces (isolated worktrees + setup), chat with model/plan/effort controls, workspace terminal.
- Review/commit changes, open PRs and track status, Cmd+K palette.
- Bundled workflow skills (spec, mocks, `fix-bug`: repro interview → failing test → fix).
- Experimental Docker/remote container backend.

**opcode**
- Browse `~/.claude/projects`, resume past sessions, search them.
- Custom agents (prompt, model, file/network permissions) run in the background with run history.
- Usage dashboard: cost and tokens by model/project/date, export.
- MCP server manager (add, test, import from Claude Desktop).
- Checkpoints with a branching timeline, restore, fork, diff between checkpoints.
- CLAUDE.md editor.

**Nimbalyst** (Crystal's successor): agents stream edits into open editors; editors for code, markdown, spreadsheets, Excalidraw diagrams, mockups; worktree isolation.

## Where CrewClip stands

Already has: Claude/Codex/Gemini/OpenCode on own logins, Claude lead delegating through
`run_agent` with live worker activity and the worker's own final reply, resuming a
worker's session, `list_models` for cheap-model routing, Auto routing, prewarm, worker
timeouts, in-window permission prompts, account probe (models/skills/MCP), projects and
saved sessions.

Built since (Oct 2026): a git worktree per delegated worker (`worktree: true`), a `check` command run after a worker,
worker approvals in the window, token usage per agent with a per-session budget stop, and a diff of each turn's
changes with line comments sent back to the agent. See ARCHITECTURE.md.

Still missing compared with the above, roughly by fit for a single-user desktop app:
1. Checkpoints/restore of a session (opcode).
2. Commit/PR from the window (Paseo, Claude Squad, Sculptor).
3. Scheduled runs (Paseo, Paperclip). Phone access and voice (Paseo) are larger bets.
4. Cost in dollars (only Claude reports it; CrewClip counts tokens).

Sources: the READMEs linked above; [crystl.dev roundup](https://crystl.dev/blog/best-ai-agent-orchestration-tools/)
(written by a vendor) for Conductor, crystl and Claude Code agent teams;
[Paseo comparison page](https://paseo.sh/alternatives/claude-desktop).
