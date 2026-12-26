# Third-party notices

CrewClip's reusable native agent runtimes and persistent lead/worker orchestration are informed by Cindy's implementation:

- Source: https://github.com/makecindy/cindy
- Reviewed revision: `2e1cf6e706fd6340b101953370fdf84e607f5e9d`
- Relevant components: `packages/maker-core/src/agents/claude-code`, `packages/maker-core/src/agents/codex/app-server`, and `packages/orca-workflow`.
- Copyright 2026 XD Inc.; licensed under Apache License 2.0.

CrewClip implements these mechanisms within its existing Electron application. It does not distribute Cindy's desktop client or connect to Cindy's account services.

The upstream [license](licenses/cindy-LICENSE) and [notice](licenses/cindy-NOTICE) are retained here.
