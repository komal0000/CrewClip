# CrewClip architecture (derived from Paperclip)

Source studied: `github.com/paperclipai/paperclip` (open source, shallow clone, Oct 2026).

## What Paperclip actually does

Paperclip never talks to Claude/ChatGPT/Gemini web endpoints and never implements
its own OAuth with those vendors. It **drives each vendor's official CLI** as a
child process. "Browser login" is the CLI's own login flow, run on a PTY:

| Provider | Login (browser) Paperclip drives | Stored credential | API-key path | Run command |
|---|---|---|---|---|
| Claude (Pro/Max) | `claude setup-token` (prints URL, user pastes code back) | `CLAUDE_CODE_OAUTH_TOKEN` | `ANTHROPIC_API_KEY` (wins if set) | `claude --print --output-format stream-json --verbose [--resume id] [--model m] [--mcp-config f --strict-mcp-config]` |
| ChatGPT (Plus/Pro) via Codex | `codex login --device-auth` (URL + device code) | `~/.codex/auth.json` (`CODEX_HOME`) | `OPENAI_API_KEY` (precedence: configured key > host auth.json > sandbox auth.json) | `codex exec --json [-c sandbox_mode=...] [--model m] [resume id -]` |
| Google (Gemini) | `gemini auth login` (Google account) | gemini CLI's own store | `GEMINI_API_KEY` / `GOOGLE_API_KEY` | `gemini --output-format stream-json [--resume id] [--model m] --prompt "..."` |

Preferred transport is **ACP (Agent Client Protocol)** when available:
`claude-agent-acp` (npm `@agentclientprotocol/claude-agent-acp`), `codex-acp`,
`gemini --acp`. Fallback is the stream-json CLI above.

Each provider is an **adapter** implementing one interface
(`packages/adapter-utils/src/types.ts`, `ServerAdapterModule`):
`type`, `execute(ctx)`, `testEnvironment(ctx)`, optional `listModels`,
`sessionCodec` (resume), `getQuotaWindows`, `syncSkills`. Adapters live in a
mutable server registry so third parties can add new ones.

Secret handling in the login runners: parse PTY output in memory only, surface
URL/code once, never log raw output, zero the token after handing it to the store.

**Antigravity:** Paperclip has no Antigravity adapter (zero matches in the repo).
Antigravity is a GUI IDE with no documented headless mode, so it can't be driven
like the CLIs above. Use the Gemini CLI adapter for the same Google models, or
connect Antigravity the other way round: let it call CrewClip as an MCP server.

## CrewClip design

```
           Desktop UI ── connect account / pick model / watch runs
                │
        Local backend (inside the desktop app)
        ├─ Task queue + run log (SQLite)
        ├─ API keys in OS keychain; CLI logins stay in each CLI's own store
        ├─ MCP server  ← Antigravity / any IDE can call CrewClip tools
        └─ Adapter registry
             ├─ claude   (ACP → fallback `claude --print stream-json`)
             ├─ codex    (ACP → fallback `codex exec --json`)
             ├─ gemini   (ACP → fallback `gemini --output-format stream-json`)
             └─ api      (direct HTTP: Anthropic / OpenAI / Gemini keys)
```

Adapter contract (same shape as Paperclip, trimmed):

```ts
interface Adapter {
  type: string;
  login?(onPrompt: (url: string, code?: string) => void,
         provideCode: () => Promise<string>): Promise<void>; // runs vendor CLI login on a PTY
  test(): Promise<{ ok: boolean; auth: "subscription" | "api" | "none" }>;
  execute(task: { prompt: string; cwd: string; model?: string; sessionId?: string },
          onEvent: (e: unknown) => void): Promise<{ sessionId?: string; exitCode: number }>;
}
```

Status (v0.1, Electron + TypeScript): `src/adapters.ts` (claude/codex/gemini
table + JSONL parser), `src/main.ts` (login terminal, run, stop, DPAPI-encrypted
API keys), `ui/` (one window). Login opens a visible terminal running the CLI's
own login instead of Paperclip's PTY scraping, since it's single-user.
Not built yet: direct-HTTP API adapter.

Gemini (Oct 2026): the CLI's Google-account login now fails with `IneligibleTierError`
(`UNSUPPORTED_CLIENT`, "migrate to the Antigravity suite"), so CrewClip runs Gemini
on `GEMINI_API_KEY` only.

UI (v0.2): dark "data-terminal" style. Icon rail with Tasks and Connections; an agent
strip showing each agent's live state, elapsed time and latest command; a thread of
tasks with each agent's commands/file edits, markdown reply and collapsible log;
multiple agents can run at once (one task per agent). Preview harness and inspector
screenshots live in `.taste-skill/` (not shipped).

Account capabilities (v0.3, `src/probe.ts`): models, skills and MCP servers come from
each CLI's own control protocol, never a hand-kept list, and no prompt is sent:
- Claude: `claude --print --input-format stream-json` + control requests `initialize`
  (models with effort levels, commands with `builtin`/plugin flags, skills tagged
  "(claude.ai sync)", account plan) and `mcp_status` (includes the claude.ai connectors,
  `source: "claudeai"`). The connectors load over the network after startup, so the
  probe polls `mcp_status` until they appear.
- Codex: `codex app-server` JSON-RPC `model/list`, `skills/list`, `mcpServerStatus/list`,
  `account/read` (`codex_apps` is the ChatGPT account's connected apps).
- Gemini: the CLI has no model list; the Gemini API `models` endpoint with the saved key.
MCP status is slow (every server starts), so models/skills reach the UI first.
Cost: each probe is a real CLI start, so it runs the user's SessionStart hooks and
launches every configured MCP server. It runs once per agent at launch, on folder
change, after a key change and on "Check again"; window focus asks again only once an
answer is 6 hours old (30 minutes with an error) or after a sign-in, so new models show
up without a restart. The last answer is cached per agent so the pickers fill instantly.

Permissions: plain `claude --print` silently denies MCP calls (`permission_denials`
in the result). Runs pass `--permission-prompt-tool stdio`; the CLI then sends
`control_request {subtype: "can_use_tool"}` on stdout and waits for a `control_response`
on stdin (allow + `updatedInput`, or deny). AskUserQuestion and ExitPlanMode arrive the
same way; answers go back as `updatedInput.answers` keyed by question text. "Always
allow" echoes the CLI's `permission_suggestions`, which it saves to
`.claude/settings.local.json`. Codex `exec` runs MCP tools without asking.

MCP server (`src/mcp.ts`, `node dist/mcp.js`): lets Antigravity or any MCP client hand a
task to an agent. One tool, `run_agent {agent: "claude"|"codex"|"gemini", prompt, cwd,
model?}`, spawns the CLI the way the window's `run` does (same adapters, arg checks,
prompt on stdin, each agent's default mode) and returns the reply after the agent's last
tool call. It speaks MCP's stdio JSON-RPC directly (initialize, ping, tools/list,
tools/call, a few dozen lines), so no SDK dependency. It runs without the app, so:
- Nobody can approve tools. Claude runs in acceptEdits: it reads and edits files in `cwd`,
  and any `can_use_tool` ask (shell commands, web, MCP) is denied with a message saying
  so; the reply lists the denied tools. Allow a tool in the project's `.claude/settings`
  to let it through. Codex runs in its workspace-write sandbox (its MCP tools still run
  without asking, as in the window); Gemini in auto_edit.
- API keys come from the server's own environment (add an `"env"` object to the entry
  below), not the app's saved keys: Electron's `safeStorage` only decrypts inside the
  app. Claude and Codex use their subscription login as usual; Gemini needs
  `GEMINI_API_KEY`.
- Closing the client's stdin kills any agent still running.

Register it in Antigravity: agent panel `…` → MCP Servers → Manage MCP Servers → View raw
config, which edits `~/.gemini/config/mcp_config.json` (or `.agents/mcp_config.json` in a
project). Run `npm run build` first. The same block works in other clients' `mcpServers`
configs:

```json
{
  "mcpServers": {
    "crewclip": {
      "command": "node",
      "args": ["C:\\path\\to\\CrewClip\\dist\\mcp.js"]
    }
  }
}
```

Claude Code: `claude mcp add crewclip -- node C:\path\to\CrewClip\dist\mcp.js`.
The MCP tool's `agent` also accepts `"opencode"`; OpenCode reads DeepSeek/OpenRouter keys
from the server's env the same way.

Projects and sessions (v0.4, `src/thread.ts`): the sidebar lists project folders
(localStorage `projects`) and each one's saved sessions, Claude-desktop style. A session is
`userData/threads/<sha256(folder)>/<id>.json` = {title (first prompt), updated, sessions
(agent -> CLI session id it resumes), turns}. The id becomes a file name, so main only
accepts `[\w-]{1,64}`. A session is written at its first send, so it appears in the
sidebar at once. Each run holds its own session object: switching sessions or projects
mid-run never moves its turn; the sidebar dot shows working / needs-you.

OpenCode (v0.4): the harness for API-key providers. OpenCode Desktop bundles the CLI at
`%LOCALAPPDATA%\Programs\@opencodedesktop\resources\opencode-cli.exe` (not on PATH);
CrewClip uses it, else `opencode` on PATH. `opencode run --standalone --format json
[--agent build|plan] [--model provider/model] [--session id]`, prompt on stdin. Findings
from v2.1.0:
- Without `--standalone` it talks to the shared background service, which never sees
  env vars, so saved `DEEPSEEK_API_KEY` / `OPENROUTER_API_KEY` did nothing (0 models);
  standalone listed 2 DeepSeek and 371 OpenRouter models.
- `run` executes tools without asking (no permission events). Events: `text` (whole
  part), `tool_use` (`part.tool`, `part.state.input`), `step_finish`, `error`
  (`error.message`, e.g. the provider's own 401). Every event carries `sessionID`.
- OpenCode reports only a turn's last model call (0 when stopped), so CrewClip reads the turn's real
  tokens from OpenCode's own database, read-only (`src/opencode.ts`).
- Codex (0.180): `app-server` ignores `OPENAI_API_KEY` in its environment, so CrewClip signs in with the key over the
  protocol, in memory only (`cli_auth_credentials_store=ephemeral`); `~/.codex/auth.json` is not touched. A turn's tokens
  are the growth of the thread's `total`, as `last` is one model call.
- Codex names the same models for every API key, so with a key CrewClip asks OpenAI (`GET /v1/models`, free) and shows only those
  the key may use, plus others of the same name family under "Not in Codex's own list". The family comes from Codex's list, so no model is named in the code. If OpenAI does not answer, the last known list stays, with an error.
- `opencode models --standalone` lists `provider/model` for every reachable provider;
  the picker groups them by provider.
Cline isn't wired up: its CLI isn't installed here, so its output format is unverified.

Delegation (v0.5): every Claude run in the window gets `--mcp-config userData/delegate-mcp.json`, which
starts `dist/mcp.js` with Electron's own binary (`ELECTRON_RUN_AS_NODE=1`). So Claude is a lead that can call
`run_agent` to hand a subtask to OpenCode, Codex or Gemini; each hand-off is an MCP permission prompt in the window
("Always allow" saves it). Saved API keys never enter the lead's env: per run, main opens a one-shot named pipe
(random name, in the config as `CREWCLIP_KEYS_PIPE`); mcp.js reads it at startup (~1.5 s after the lead starts,
before its first turn) and the pipe closes, so nothing the lead runs later can fetch them. Each worker gets only its
own keys, as in the window. Workers run with `CREWCLIP_DELEGATED=1`, and `run_agent` refuses inside one, so delegation is one level
deep. A server the window started that cannot reach it (a client may start it twice; the pipe takes one connection) runs nothing. Verified end to end: Haiku lead → OpenCode wrote the file.
Codex leads get the same server as `-c mcp_servers.crewclip.*` overrides, which must follow `exec` (codex 0.163 shows
ones placed before it in `codex mcp get`, but exec never starts them). `codex exec` has no way to ask the window, so
the server is set to `default_tools_approval_mode='approve'` and a read-only Codex gets no server at all. With no human
approving, a hand-off must not reach past Codex's sandbox: the server gets `CREWCLIP_UNASKED_ROOT` (the lead's cwd), and
run_agent then takes only claude (asks in the window) or codex (sandboxed), cwd inside that folder, and no `check`;
`tool_timeout_sec=14400` covers run_agent's 240-min cap (Codex's default is 60 s). Before this, a Codex lead told to
"use Claude" had no route to it and tried claude.ai in a browser, which its own auto-review declined.
Verified with `LEAD=codex npm run e2e`: Codex lead → Claude Haiku wrote the file, `Claude Code › …` shown.
The pipe stays open as the worker channel: mcp.js writes each worker's activity on it and the window shows it under
the lead's turn as `OpenCode › bash  npm test`, as it happens (seen ~8 s before the lead's reply in the e2e run),
ending with `OpenCode › reply`: the worker's own final words (exit errors included), so the lead's summary can be
checked against them. The
window treats those lines as untrusted (`checkWorkerMsg`): known agent, string fields, capped length, plain numbers,
shown as text.
Worker approvals go to the window too: a Claude worker's `can_use_tool` request crosses the pipe as `{agent, ask}` with
an id `<run no>:<request id>`, shows under the lead's turn as "Claude Code (worker) wants to use Bash", and the answer
goes back over the pipe to that worker's stdin (anything but allow/always is a deny). "Always allow" saves the rule in
the worker's own folder, as its CLI would. A worker that ends or withdraws the request clears the card. Codex, Gemini
and OpenCode workers never ask (sandbox, auto-edit, runs everything), and with no window (an IDE started the server)
asks are still denied and named in the reply.
A second tool, `list_models {agent, cwd}`, runs the window's own probe with that worker's keys and lists ids as
run_agent takes them, so the lead can route to a cheap model (OpenCode: 41 models in ~11 s, free ones included). In
the e2e run Haiku listed them, chose `opencode/beam-free` and delegated with it.

`npm run e2e` (`scripts/e2e-delegate.js`) checks delegation through the real app: Electron loads `dist/main.js`, the
script calls its `run` handler as the window does (Haiku lead), approves only the run_agent ask, and passes when
OpenCode (`opencode/beam-free`) wrote the file and `OpenCode › …` activity reached the window. Costs one short Haiku turn.
`LEAD=codex` swaps in a low-effort Codex lead with a Claude Haiku worker.
Claude Code loads the crewclip tools lazily (a `ToolSearch` line appears before the first call).

Each `run_agent` reply ends with `[session: <id>]` (the worker CLI's own session id); passing it back as `session`
resumes that conversation, so the lead can ask the same worker to fix what its check found without re-briefing it.
Verified with OpenCode `beam-free`: after the file was deleted, the resumed session still named the random word it wrote.

`run_agent` takes `timeout_minutes` (default 30, max 240): a worker still running then is killed with its whole tree
and the call returns at once with the reply so far, marked as stopped, so a worker that never exits can't hold the
lead's tool call forever.

`run_agent` takes `worktree: true` so workers running at the same time don't edit the same files: CrewClip adds a git
worktree on a new branch `crewclip/<agent>-<id>` from cwd's last commit, under `~/.crewclip/worktrees/<repo hash>/`
(outside the repo, and it works without the app), and runs the worker in the same subfolder there. Uncommitted changes
in cwd aren't in it, and nothing is installed (no `node_modules`). When the worker ends CrewClip commits what it left
(not after a timeout: the worker may still be dying, so its changes stay uncommitted), and the reply gives the worktree, branch, diffstat and the `git merge` / `git worktree remove`
commands; the lead merges and cleans up with git itself, so there is no cleanup tool and old worktrees stay until
removed. A worktree session is continued by passing its worktree as cwd (without `worktree`), since a CLI finds its
sessions by folder. Git runs async (`src/git.ts`), so a slow checkout or pre-commit hook doesn't stall other workers.

`run_agent` takes `check` (a shell command, e.g. `npm test`): after the worker ends (not after a timeout), CrewClip runs
it in the worker's folder (its worktree, if any, after the commit) with the worker's time limit and no stdin, and adds
`[check \`npm test\` passed|failed with exit code N: <last 2000 chars>]` to the reply; a failed check marks the result
as an error. The window shows it as `… › check`. The lead chooses the command, so it works without the window; the
run_agent approval card shows it, and it runs with no API keys. A new worktree has no dependencies installed, so the
check there needs the install step too (`npm ci && npm test`).

Usage and budget (window): each turn keeps the lead's tokens and, per agent, its workers' (`workers`, reported over
the pipe when each worker ends). The header sums them per agent for the open session. A budget (k tokens per session,
saved in localStorage) stops the session's live runs once crossed and refuses new sends until raised. Usage arrives
when a run or worker ends, so one long turn can overshoot before it is counted; worker usage lands mid-turn, which is
what catches a lead that keeps delegating. Input counts cache reads, as the per-turn numbers do.

Changes (window): at send, main snapshots the folder as a git tree (a temporary index seeded from the real one, `git
add -A`, `write-tree`; the real index is untouched, untracked files included). The prompt waits for `add -A`, which reads
the files; `write-tree` reads only the temporary index, so it finishes while the agent starts. Main then diffs against a new snapshot when the run exits (`git diff <tree> <tree>`, cut at 300k chars). The turn shows
"Changes · N files · +a −d", built on first open; a line number opens a comment, and "Send N comments to <agent>"
puts them in the composer as one follow-up to that agent and sends it (busy and budget checks apply). The diff is saved
with the turn. Edits made in the same folder by anything else during the run (another agent, the user) are included;
workers in worktrees aren't, their reply has the diffstat. Not a git repo: no Changes.

Undo: a turn that changed files keeps both tree ids (`trees`), and `restore()` in `src/git.ts` applies the diff between
them to the folder: after → before to undo, before → after to redo. Files the turn did not touch, and edits made
elsewhere in the same files since, stay. An edit in the way stops the undo before anything changes. The engine refuses
while an agent works in the folder. The turn stays in the session, marked `undone`; the next prompt of each agent that
knew the reply says so once (`undoneNotice`), and handoffs leave the undone reply out. Redo ends with the next message.
The trees are loose git objects, so `git gc` can drop them after about two weeks; then Undo says it can't.

Branch chat: a new session with a copy of the turns so far, without native session ids, so its first message carries the
chat as a handoff (at most 16k characters). Tokens and `trees` stay with the first chat. The files are not branched.

Composer menu: `@` asks main for project files (`src/files.ts`, `git ls-files` or a folder walk) and puts the relative
path in the message. `/` offers saved prompts (localStorage), whose text replaces the word, so any agent can take them.

Startup speed (prewarm): a Claude run spends most of its wait starting the CLI, not on the model. Measured, Haiku,
"reply ok": the bare CLI reaches init in 5.7–7.8 s; any `--mcp-config` (CrewClip's, or a trivial stub server)
pushes that to 14–25 s; a cold first launch of the day took 18.7 s for the probe alone. The probe's picker data was
already cached in localStorage, so the model list itself wasn't the slow part. Since Claude reads its prompt as a
stdin message after it starts, main keeps one spare process (`prewarm` IPC): the window starts it on the first
keystroke and again right after a turn ends (the likely next send is a follow-up), keyed by
tool/cwd/model/effort/mode/session. `run` adopts it on an exact match, else drops it and starts fresh; an unused
spare is killed after an hour, or sooner when another needs its place. Events the spare prints before a turn binds to it are buffered, not lost. The spare
runs the user's SessionStart hooks even if never used. `npm run bench` (real app): cold 37.5 s → prewarmed 8.5 s
to first text, and a run whose settings changed after the prewarm still worked (28 s, cold). Only Claude: the other
CLIs read the prompt to EOF.

Auto model routing (`src/route.ts`): Claude's model picker has "Auto"; main turns `model: "auto"` into haiku,
sonnet or opus for each message before the prewarm key, the CLI args and the turn see it, and sends a `routed`
event the turn shows as `Auto → Sonnet` (the reason on hover). Fixed keyword/length rules, no model call: >1500
chars or planning/design/refactor/migrate/investigate/root cause/trade-offs/across → opus; ≤160 chars and a question
(what/where/which/how do/explain/list) or a one-step edit (typo/rename/unused import/format) → haiku; else sonnet.
Judged on a labelled set written before the rules: 20/20 dev, 9/9 held-out (same author for both, so treat it as a
floor, and add real misroutes to `route.test.ts`). Real app: the CLI ran with `--model haiku` / `--model opus` as
routed, including through a prewarmed spare. The prewarm routes the draft; after a turn the draft is empty, so the
spare is sonnet and an Auto send that routes elsewhere starts cold. The window now holds events for a run id it
doesn't know yet and replays them once `api.run` returns (a spare's buffered output and the route arrive first).

Paperclip features, single-user versions (v0.6). A review of Paperclip found 191 capabilities;
most are multi-user (companies, invites, org charts, gateways, chat channels, plugins) and stay out. These came in:
- Queue and steering: a send to a busy agent queues in the session (saved with it, `queue`), editable, reorderable and
  discardable above the composer. The agent's next queued item goes out when its turn ends with exit 0; after a failure
  or a Stop they wait. "Send now" on a busy agent stops its turn and sends that item when the stop lands
  (`sendNext`). A new send to an idle agent with items still waiting joins the end of the queue and releases the first
  one, so order holds. Runs between send and `api.run`'s reply sit in `pending` and count as busy.
- Drafts: composer text and attachments are kept per session (localStorage `drafts`); drafts of sessions that no
  longer exist are dropped at startup.
- Desktop notifications (main's `Notification`, works unpackaged on Windows) when a run finishes, fails or asks while
  the window isn't focused; clicking one opens that session. A user's own Stop doesn't notify; a budget stop does.
- Needs you: every pending ask across sessions, each with its own copy of the card (`askCard`); answering either copy
  settles both. Asks live with their run, so they don't survive a restart (neither does the run).
- Search and Usage read every saved session file of the sidebar's projects in main (`searchSessions`, `usageRows`).
  Turns now record `at`; older ones count on their session's last update.
- Command palette: Ctrl+K, a `<dialog>` over commands, agents and all sessions.
- Routines (localStorage `routines`): a prompt, project, agent and schedule (`ui/schedule.js`: hourly at :MM, daily or
  weekdays at HH:MM, local time). Checked every 30 s while the window is open; each run starts a new session. A slot
  missed while closed runs once (slots count from `since`: creation, last run, resume or edit). The model and mode
  are the agent's saved picks for that project when the routine was saved.
- Retry on a failed or stopped turn resends it with the settings and images it was sent with (saved on the turn).
- Standing instructions per agent (`userData/instructions/<tool>.md`): an adapter with `instructionsFlag` (Claude:
  `--append-system-prompt-file`) gets the file on every run; the others get the text ahead of the first prompt of a
  conversation. Window runs only, not delegated workers.
- Per-project defaults: each project remembers its agent and pickers (localStorage `projectPrefs`); the latest choice
  stays the default for a project without its own.
- Attachments: picked or dropped files are listed in the prompt as paths and sent as `files`; for an adapter with
  `stdin` (Claude), main also reads png/jpg/gif/webp up to 3.75 MB into the message as image blocks, while the folder
  snapshot is taken. Verified: Claude answered from the image with no Read call.
- Search, Usage and the sidebar list read session files one at a time, async, so main keeps serving runs meanwhile.
- Export: a session as Markdown through a save dialog (`sessionMarkdown`).

Tried and dropped (Oct 2026): MCP `instructions` in the initialize result (they do reach Claude Code's system prompt,
under "MCP Server Instructions") telling the lead to delegate substantial work to a free worker by default. A/B with
Write/Bash allowed: Haiku (tiny file, FizzBuzz + tests, todo CLI + 19 tests, two wordings) and Sonnet (todo CLI) all
wrote the code themselves and never called run_agent, so the guidance changed nothing; the lead delegates only when
asked. Also seen: told "have opencode build this" with Bash allowed, Haiku skipped run_agent and ran the npm
`opencode run` from its shell, which never exited (and the npm build failed on the Desktop build's shared
`~/.local/share/opencode/opencode.db`: "Database is not empty and has no session table"). So a lead that should
delegate needs its shell kept away from agent CLIs (e.g. a deny rule for `Bash(opencode:*)`), not more prompt text.

Efficiency rules (Nov 2026), each measured by `npm run scorecard` (local fixtures, no accounts, no model calls;
`node scripts/scorecard.js --compare <folder with an older build>` prints old against new):
- At launch a session is rewritten only if a crash left a turn out of it, and the journal of a `done` turn its session
  file holds is deleted. Failed and interrupted journals stay, because the Work view lists them.
- A worker's streamed text reaches the window as only the new part (`replyAdded`, at most 5 times a second); the record
  sent with it has an empty reply. Any other publish carries the whole record and cancels the pending text.
- The delegation reminder goes in the system prompt. It joins a prompt only on a resumed session's first turn in a new
  runtime, since each copy in a conversation is re-read on every later turn.
- The window parses a streaming reply's finished blocks once and only the tail again; `finish` parses the whole reply.
  A reopened session parses its last 10 turns at once and older ones as they near the screen.

Any agent, any model (Dec 2026, `src/acp.ts` + the ACP client in `src/runtime.ts`): Connections → "Connect another agent"
takes a name, a command (`goose acp`, `qwen --acp`, `kimi acp`, …) and the names of the API keys it reads. Any agent that
speaks the Agent Client Protocol works, as a session's agent, as a lead and as a worker; it brings its own models, efforts
and modes, which the pickers read from the session it opens. The list is `~/.crewclip/agents.json` (never a key value),
read by the window and by `mcp.js`.
- The npm OpenCode runs this way too. Its 1.19 `run` rejects the `--standalone` the Desktop build needs, so before this it
  listed no models and ran nothing. The Desktop build and Gemini keep one process per turn.
- Nothing is substituted: a model, effort or read-only mode the agent does not offer fails the turn. A scout or reviewer
  on an agent with no plan or read-only mode does not run.
- An approval answers with one of the agent's own choices; when it has no matching one the call is cancelled.
- An agent that cannot reopen a conversation gets the transcript as text on its first turn (`forgot`).
- An ACP lead may call `run_agent` without asking, so it gets the guard Codex leads have (`unaskedRoot`).
- In the window a guarded lead may also ask for another agent (Dec 2026): CrewClip shows "Codex wants to use OpenCode as a
  helper" with Allow and Deny, once per task, follow-ups included. The folder limit and the ban on `worktree` and `check`
  stay. The yes is kept on the worker (`lead.approved`), so it is still listed after a restart. With no window
  (`CREWCLIP_UNASKED_ROOT`) and in the Delegate task dialog the old limit to Claude and Codex holds.

A worker in the lead's folder (Dec 2026): the lead holds its folder for the whole turn, so an editing worker there used to be
refused, and a lead could not have one built without a worktree. Now the worker is queued, starts once the lead waits for it
(`run_agent`, or `wait_agents` that names it) and shares the lead's lease, one such worker at a time. One the lead never waited
for is stopped when the turn ends, or it would write over what the lead did instead. The folder is free only
when both are done, so a worker that outlives the turn keeps other sessions out. Real runs: OpenCode lead → Claude worker,
OpenCode lead → approved OpenCode worker, Claude lead → OpenCode plan → Claude worker; each made the page in one message.
- shortcut: the lead is told not to edit while it runs, not stopped; a `wait_agents` that ends after 5 minutes leaves the
  worker running beside a lead that can edit. Enforce it if leads are seen doing that.
- The command is an argv, never a shell line: a name on PATH or a full `.exe` path, no shell characters.

Warm processes (Dec 2026): starting an agent is the slow part (Claude 8–35 s, OpenCode 25–50 s on this PC), so a process
is ended only when it has to be.
- Stop interrupts the turn and keeps the process (Claude `interrupt`, Codex `turn/interrupt`, ACP `session/cancel`): real
  Claude CLI, next answer 1.6 s after a Stop. It is ended if it has not stopped in 5 s, or if Claude started background
  work, which an interrupt leaves running.
- A new model goes to the warm process (`retune`, `tune`). Going back to "Default" restarts, as does a Claude effort change.
- The agent also starts when a session has been open for a second, before anything is typed. One unused agent is kept: opening
  another session closes the last one, unless it has worked or a message is on its way to it.
- OpenCode's login is `auth.json`; its database changes with every message and must not decide whether to restart.
- The agent starts while the folder is still being read, and read-only turns read nothing.
- One probe serves the window and the workers, and a model name is checked against a list up to a day old.
- An idle agent stays for 60 minutes (Claude's prompt cache lasts an hour on a subscription), a finished worker for 10. Ten
  minutes was too short: a message sent 11 minutes after the last reply waited 34 s for a restart and 1 s for the model.
- At most three idle agents stay open, or one with less than 1.5 GB of memory free (each holds about 360 MB with its tool
  servers). Finished workers are closed first, then the agent unused longest. One that is working, or that started
  background work, is never closed for room. Memory is checked when an agent is asked for or ends a turn.
- Claude reports its background work (`background_tasks_changed`), and the idle timer leaves a Claude with such work open for
  up to 4 hours, as a dev server never ends by itself. When the work ends the 60 minutes start again. A subagent the turn
  waits for (`task_started` with `is_backgrounded: false`) is not background work, so Stop keeps the process then too.
- When background work ends Claude begins a turn nobody sent (`init` with no turn running). It gets a turn of its own
  (`wake`, `DesktopEngine.wake`): what Claude reported stands above the reply, and approvals, Stop, Changes, budget and
  notifications work as usual. It cannot wait for the folder as other turns do, since Claude is already at it.
- Such a turn can also begin just before a message is read. Its result carries `origin.kind: "task-notification"`; before
  this was checked, that result ended the user's turn with the wrong text and the real answer was dropped. If Claude answers
  both in one turn, no second result comes, so the user's turn ends 60 s after the first.
- One CrewClip per profile: a second start brings the first window forward and quits (`npm start` and the installed app share
  a profile). Started while the first is still closing, it opens once that is gone.
- Coming back to the window starts the open session's agent again if it was closed.
- A Claude lead does not wait for the delegation server at start (`CLAUDE_CODE_MCP_STARTUP_WAIT_MS=0`, 4-6 s). Its tools
  join the first turn once connected: a cold first message called `list_models` in 2 of 2 real runs.
- Up to four workers run at once with more than 3 GB of memory free, else two. `wait_agents` returns after 5 minutes at most
  with what each busy worker has done, so a lead can stop one that polishes or hangs. Tool replies leave out the prompt and context the lead wrote itself.

Project memory (Dec 2026, `src/memory.ts`): facts about a project that every agent shares, one Markdown file per note in
`userData/memory/<folder name>-<hash>/`, outside the project. No embeddings and no reading of old chats: published results
favour short, checked notes over many, and automatic summaries cost tokens and store mistakes.
- A new chat gets the titles only (at most 4,000 characters, newest first), so a title is the whole fact. Claude and Codex
  get them in the system prompt, the others ahead of the first prompt, workers with their role.
- The list is read once per chat (`briefs`), again if it changes before the chat's first message. It is part of the runtime's signature, so re-reading it would restart the
  agent after every saved note. An open chat finds newer notes with `search_memory`.
- Leads have `save_memory` and `search_memory` on the delegation server. A note needs a proof, and `replaces` corrects one.
  Claude asks before saving, as for any MCP tool, and searches without asking (`--allowedTools`); a Codex lead saves without
  asking, as it calls all of the server's tools. Workers and agents without the server only read the list.
- The brief calls notes reference data, not instructions, since a note can come from a web page an agent read. Text that
  looks like a key is refused.
- Memory page: see, edit and delete notes.
- shortcut: a project is its folder, so a second worktree or a subfolder opened as a project has its own notes.

Helper rules (Dec 2026, `src/rules.ts`, Connections → "Who does what"): the user's table of work → agent, model, effort, in
`userData/helper-rules.json`. A lead reads it with the notes when a chat begins, so an open chat keeps its rules and its
agent is not restarted (that could end background work).
- This is what the dropped Oct 2026 guidance lacked: a named kind of work and a named agent. Real Claude, "add a function,
  write tests, run them", rule "Write and run tests: claude haiku": no rule 0 of 1 runs delegated, with it 5 of 5 (Sonnet 4,
  Opus 1). A task that matched no rule: 0 of 1. It is not faster: about 65 s against 32 s on this small task.
- Every lead is told all the rules. A guarded lead (Codex, ACP) needs the user's yes for each task it gives to an agent other
  than Claude and Codex.

Which model for which job (Dec 2026, `src/team.ts`, shown under Connections → "Who does what"): every lead, whichever agent
it is, gets a table of three jobs (plan and architecture; code from a settled plan; quick work) with the connected models that
suit each, and chooses from it. The user's message comes first, then the helper rules, then this table.
- Why a table: general advice to delegate changed nothing in our tests (above), and in one study a strong model that chose
  without guidance did no better than chance (arxiv.org/abs/2606.22902). Claude Code's `opusplan`, Gemini CLI and Factory also fix the job first and
  let the harness map it to a model.
- Where the ratings come from: `opus`/`sonnet`/`haiku` and Gemini's `-latest` names, which the vendor moves itself, else the
  description the agent reports for a model ("Our most capable…", "for coding…", "affordable…"; "legacy" is skipped). A model
  without a description (all of OpenCode's) is listed as not rated; its name would be a guess. A rule gives it a job.
- A job that no description names goes by the vendor's order, strongest first, so any account has a full team without a rule.
- A model that fails because it is gone (7 days) or not for this account (1 day) leaves the table, and the next one takes its jobs.
- Claude comes last for code, so that its plan limits are left for planning.
- The last known table is in `userData/team.json`, so the first chat after a start has it without waiting for an agent. An agent
  that says it is signed out leaves it.
- `list_models` without an agent returns the same table, asked live; with one, that agent's models with descriptions, at most 60, and `search`.
- An ACP lead gets the whole guide ahead of its first prompt. A client outside the window gets a short one as MCP `instructions`.
- Not built on purpose: a model-made router, a benchmark table, scores learned from past runs (too few on one computer).

Worker setup (Dec 2026, `src/setup.ts`, Connections → "Worker setup"): one shell command per project, in
`userData/worker-setup.json`, that runs in each new worker worktree before the worker starts (e.g. `npm ci`).
- It is never read from the repository, so a cloned project cannot run commands here. It gets no API keys, and
  `CREWCLIP_PROJECT` is the original folder, for files Git leaves out: `copy "%CREWCLIP_PROJECT%\.env" .env`.
- It runs once per worktree, in the copy of the project's own folder, with the worker's time limit counted separately. If it
  fails, the worker does not start and the reply has the end of its output. The worktree stays, as others do.
- A worker sent to another repository goes without it, as do workers of a server an IDE started.
- What it creates must be ignored by Git, or it is committed with the worker's changes.

## Scope: personal desktop app, single user

- Runs only on the owner's machine with the owner's own logins, the same way
  Paperclip uses them. Subscription auth is fine for that.
- So: no multi-user accounts and no hosted server. Credentials stay where each CLI
  already keeps them (`~/.claude`, `~/.codex`, gemini's store); API keys go in the
  OS keychain (Windows Credential Manager).
- The "orchestrator server" is just the desktop app's local backend process.

Saved keys and errors (Dec 2026): `src/keys.ts` writes `userData/keys.bin` in one step and refuses to save over a file it cannot
read, which used to erase the other keys. `src/log.ts` keeps crashes and window errors in `userData/logs/crewclip.log`, on this
computer only, with one older file (about 2 MB in all).

Installer (Dec 2026): `npm run installer` makes a per-user NSIS setup with electron-builder (settings in `package.json`).
- The app loads only from `app.asar` (a fuse). Electron looks at `resources/app` first, so an older copy there would run instead.
- The `runAsNode` fuse must stay on: agents start `dist/mcp.js` with CrewClip's own executable.
- Not signed and no automatic updates yet: a new version is installed over the old one.

Untrusted projects (Dec 2026): a cloned project can hold hooks, plugins and tool servers that an agent runs as soon as it starts there.
- `src/trust.ts` lists the folders the user trusts (`userData/trusted.json`), with a hash of each file that can hold such commands, also in the folders above.
  A new or changed one means a new question, as another agent may have written it: after a turn, on window focus, or at a send. Until then helpers
  of a running lead start without the project's settings (Claude) or not at all (OpenCode, Gemini, ACP). A new kind of command file goes into `sources`.
  Not watched: a script elsewhere in the project that a trusted hook starts.
- `main.ts` starts no agent and no git in another folder;
  every new handler that does must call `trusted(cwd)` first. Until then models are asked from the home folder.
- `src/probe.ts` sets `NoDefaultCurrentDirectoryInExePath`, or Windows would run a project's own `codex.cmd` or `git.exe`. Setup and check commands do without it.
- Codex and ACP leads start workers unasked, so their workers' folder is checked again right before the start (`stayInside`), and
  their Claude workers get `--setting-sources user`: a hook the lead wrote would run outside its sandbox. For the same reason their model lists are asked from the home folder.
- An approval card shows only the command for a shell tool, and every field for any other.
