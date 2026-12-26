# General-purpose delegation

Ask the lead for the result you want. Claude/Codex leads are instructed to delegate independent work when useful, choose reported connected models and combine worker results. Simple tasks can stay local. You can name a particular agent/model or explicitly ask for no delegation. Task types include coding, research, debugging, testing, planning, design and reviews.

ChatGPT/OpenAI refers to the configured **Codex** integration; a request specifically for chatgpt.com is a different workflow. Named agents/models must not be silently replaced. Connection and tool failures should be reported directly.

## Delegate manually

Click **Delegate task…** beneath a completed turn. Enter a task brief, choose an available agent and discovered model/effort, and select a role:

- **General task:** execute the brief under the lead's edit permissions.
- **Scout:** investigate and report findings using read-only/plan mode.
- **Reviewer:** check work and report evidence using read-only/plan mode.

Inspect the context copied from the parent turn before starting. Main rebuilds this bounded context on submission. The form shows the selected access level and provider-native permission mode. Same-provider general workers inherit the lead's mode; cross-provider workers retain their native approval behavior. Read-only leads cannot grant edit access. Codex's existing guarded-worker restrictions remain in place.

Concurrent delegated edits require an explicitly approved isolated Git worktree when the lead holds the folder. A worktree starts at committed HEAD, excluding uncommitted changes and installed dependencies. Otherwise, conflicting writers serialize. The form never creates a worktree implicitly.

Each worker appears beneath its parent turn with purpose, agent/model, selection reason, status, streamed activity/output, usage, Stop and follow-up controls. Follow-ups keep the native conversation and queue while busy. Two workers may run simultaneously; workers cannot delegate again. Runs consume the selected connection's allowance or API credits, with existing budgets and approvals.

## Reliable retries and recovery

Manual submissions have stable request IDs. An identical retry returns its original worker, including after restart or follow-ups. Reusing an ID for a different request is rejected. Separate requests with the same provider and role remain independent. Interrupted work does not replay automatically; use explicit follow-up/resume after reviewing the state.

The existing `list_models`, `start_agent`, `send_agent`, `wait_agents`, `stop_agent` and blocking `run_agent` MCP tools remain available. Optional `request_id` supports idempotent starts, including blocking calls that resume a native session; `message_id` supports idempotent queued follow-ups. Incompatible permission modes require a new runtime, and an active native conversation cannot be started concurrently under a different configuration.

The internal review-only IPC/preload API has been replaced by `delegateTask(request)`. It takes project/session/parent-turn identity, task brief, agent/model/effort, role, explicit worktree choice, request ID and remaining budget. `delegationContext` returns the bounded main-owned preview, and `workerModels` reads the shared early-ready model catalog.

Restart CrewClip after updating so main, preload and renderer share the same version. Saved sessions and existing native conversations remain usable. A compact capability reminder is sent each lead turn because Claude can retain an older system-prompt snapshot across resumes.

## Verification limits

Local fixtures exercise the actual desktop form, main-process worker creation and all four provider transports without model calls. Tests cover task kinds, reported models, permission inheritance, scope, budgets, duplicate starts and recovery. Real-model delegation decisions, quality, cost and performance remain unmeasured. Visual-review claims require inspected rendered evidence; source-only reviews must be labelled accordingly.
