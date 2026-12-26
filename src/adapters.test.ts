import { test } from "node:test";
import assert from "node:assert/strict";
import { adapters, parseLine, permissionReply, controlError, isSafeArg, Answer } from "./adapters";

// Shapes trimmed from real runs (claude 2.1.304, codex-cli 0.163.0).
test("claude stream-json", () => {
  assert.equal(parseLine('{"type":"system","subtype":"init","session_id":"s1"}').sessionId, "s1");
  assert.equal(parseLine('{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}]}}').text, "hi");
  assert.deepEqual(
    parseLine('{"type":"assistant","message":{"content":[{"type":"tool_use","name":"PowerShell","input":{"command":"Get-ChildItem","description":"List files"}}]}}').activity,
    [{ tool: "PowerShell", detail: "Get-ChildItem", title: "List files" }]);
  assert.deepEqual(parseLine('{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Write","input":{"file_path":"C:\\\\a\\\\notes.txt","content":"ok"}}]}}').activity,
    [{ tool: "Write", detail: "C:\\a\\notes.txt" }]);
});

test("codex exec --json", () => {
  assert.equal(parseLine('{"type":"thread.started","thread_id":"t1"}').sessionId, "t1");
  assert.equal(parseLine('{"type":"item.completed","item":{"type":"agent_message","text":"done"}}').text, "done");
  const cmd = JSON.stringify({ type: "item.started", item: { type: "command_execution",
    command: '"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "Get-ChildItem -Force"' } });
  assert.deepEqual(parseLine(cmd).activity, [{ tool: "Shell", detail: "Get-ChildItem -Force" }]);
  assert.deepEqual(parseLine('{"type":"item.started","item":{"type":"command_execution","command":"bash -lc \'ls -la\'"}}').activity,
    [{ tool: "Shell", detail: "ls -la" }]);
  assert.equal(parseLine('{"type":"item.completed","item":{"type":"command_execution","command":"x"}}').activity, undefined);
});

test("gemini stream-json", () => {
  assert.equal(parseLine('{"type":"init","session_id":"g1"}').sessionId, "g1");
  const msg = parseLine('{"type":"message","role":"assistant","content":"yo","delta":true}');
  assert.equal(msg.text, "yo");
  assert.equal(msg.delta, true);
  assert.deepEqual(parseLine('{"type":"tool_use","tool_name":"run_shell_command","parameters":{"command":"dir"}}').activity,
    [{ tool: "run_shell_command", detail: "dir" }]);
});

test("junk and unsafe args", () => {
  assert.deepEqual(parseLine("not json"), {});
  assert.ok(isSafeArg("claude-sonnet-5-5"));
  assert.ok(!isSafeArg("x & del *"));
  assert.ok(!isSafeArg("--dangerously-skip-permissions"));
});

// From claude 2.1.304 with --permission-prompt-tool stdio, and codex-cli 0.163.0 calling an MCP tool.
test("claude permission request, cancel and result", () => {
  const req = parseLine(JSON.stringify({ type: "control_request", request_id: "r9", request: {
    subtype: "can_use_tool", tool_name: "mcp__claude_ai_Claude_Docs__guide", mcp_server: { name: "claude.ai Claude Docs", source: "claudeai" },
    display_name: "Guide", input: { items: ["topic.index"] },
    permission_suggestions: [{ type: "addRules", rules: [{ toolName: "mcp__claude_ai_Claude_Docs__guide" }], behavior: "allow", destination: "localSettings" }] } }));
  assert.deepEqual(req.permission && { ...req.permission, suggestions: req.permission.suggestions?.length },
    { id: "r9", tool: "mcp__claude_ai_Claude_Docs__guide", title: "Guide", server: "claude.ai Claude Docs", input: { items: ["topic.index"] }, suggestions: 1 });
  assert.equal(parseLine('{"type":"control_cancel_request","request_id":"r9"}').cancel, "r9");
  const end = parseLine('{"type":"result","subtype":"success","session_id":"s1","usage":{"input_tokens":4,"cache_creation_input_tokens":27932,"cache_read_input_tokens":76328,"output_tokens":543}}');
  assert.deepEqual([end.done, end.usage], [true, { input: 104264, output: 543 }]);
  assert.deepEqual(parseLine('{"type":"assistant","message":{"content":[{"type":"tool_use","name":"mcp__claude_ai_Claude_Docs__guide","input":{"items":["topic.index"]}}]}}').activity,
    [{ tool: "MCP", detail: 'claude_ai_Claude_Docs.guide {"items":["topic.index"]}' }]);
});

test("codex MCP call and usage", () => {
  assert.deepEqual(parseLine('{"type":"item.started","item":{"id":"item_0","type":"mcp_tool_call","server":"node_repl","tool":"js","arguments":{"code":"nodeRepl.write(6*7)"},"result":null,"error":null,"status":"in_progress"}}').activity,
    [{ tool: "MCP", detail: 'node_repl.js {"code":"nodeRepl.write(6*7)"}' }]);
  assert.deepEqual(parseLine('{"type":"turn.completed","usage":{"input_tokens":64806,"cached_input_tokens":46592,"output_tokens":91}}').usage, { input: 64806, output: 91 });
});

test("leads get the delegation server: codex as TOML overrides after exec, claude as a config file", () => {
  const server = { command: "C:\\Program Files\\CrewClip\\electron.exe", args: ["C:\\app\\dist\\mcp.js"], env: { ELECTRON_RUN_AS_NODE: "1", CREWCLIP_KEYS_PIPE: "\\\\.\\pipe\\crewclip-1" } };
  const mcp = { server, file: "C:\\data\\delegate-mcp-1.json" };
  assert.deepEqual(adapters.codex.args({ mode: "workspace-write", sessionId: "t1", mcp }), [
    "exec", "--json", "--skip-git-repo-check", "--sandbox", "workspace-write",
    "-c", `"mcp_servers.crewclip.command='C:\\Program Files\\CrewClip\\electron.exe'"`,
    "-c", `"mcp_servers.crewclip.args=['C:\\app\\dist\\mcp.js']"`,
    "-c", `"mcp_servers.crewclip.env={ELECTRON_RUN_AS_NODE='1',CREWCLIP_KEYS_PIPE='\\\\.\\pipe\\crewclip-1'}"`,
    "-c", `"mcp_servers.crewclip.default_tools_approval_mode='approve'"`,
    "-c", `"mcp_servers.crewclip.tool_timeout_sec=14400"`,
    "resume", "t1", "-",
  ]);
  assert.deepEqual(adapters.claude.args({ mode: "acceptEdits", mcp }).slice(-2), ["--mcp-config", '"C:\\data\\delegate-mcp-1.json"']);
});

test("permission replies", () => {
  const p = { id: "r9", tool: "AskUserQuestion", input: { questions: [] }, suggestions: [{ type: "addRules" }] };
  const reply = (a: Answer) => JSON.parse(permissionReply(p, a)).response;
  assert.deepEqual(reply({ behavior: "allow" }), { subtype: "success", request_id: "r9", response: { behavior: "allow", updatedInput: { questions: [] } } });
  assert.deepEqual(reply({ behavior: "always" }).response.updatedPermissions, [{ type: "addRules" }]);
  assert.deepEqual(reply({ behavior: "allow", answers: { "Which?": "A" } }).response.updatedInput, { questions: [], answers: { "Which?": "A" } });
  assert.equal(reply({ behavior: "deny" }).response.behavior, "deny");
});

test("other host requests are refused, not left waiting", () => {
  const id = parseLine('{"type":"control_request","request_id":"e1","request":{"subtype":"elicitation"}}').unsupported;
  assert.equal(id, "e1");
  assert.deepEqual(JSON.parse(controlError(id!)).response, { subtype: "error", request_id: "e1", error: "CrewClip does not support this request." });
  assert.equal(parseLine('{"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{}}}').unsupported, undefined);
});

// Trimmed from opencode v2.1.0 `run --standalone --format json`.
test("opencode run --format json", () => {
  const sid = "ses_ea680a202ffeDQEJxFxprL5XwM";
  assert.equal(parseLine(`{"type":"step_start","sessionID":"${sid}","part":{"type":"step-start"}}`).sessionId, sid);
  assert.equal(parseLine(`{"type":"text","sessionID":"${sid}","part":{"type":"text","text":"pong"}}`).text, "pong");
  assert.deepEqual(parseLine(`{"type":"tool_use","sessionID":"${sid}","part":{"type":"tool","tool":"shell","state":{"status":"completed","input":{"command":"echo crewclip-probe"}}}}`).activity,
    [{ tool: "shell", detail: "echo crewclip-probe" }]);
  assert.deepEqual(parseLine('{"type":"tool_use","part":{"tool":"write","state":{"input":{"path":"C:/p/oc.txt","content":"ok"}}}}').activity,
    [{ tool: "write", detail: "C:/p/oc.txt" }]);
  assert.equal(parseLine(`{"type":"step_finish","part":{"type":"step-finish","tokens":{"input":8426,"output":142,"reasoning":0,"cache":{"read":3200,"write":0}}}}`).usage,
    undefined); // partial per-step counts would undercount the turn
  assert.equal(parseLine('{"type":"error","error":{"type":"provider.auth","message":"Authentication Fails, Your api key: ****fake is invalid"}}').error,
    "Authentication Fails, Your api key: ****fake is invalid");
  assert.ok(isSafeArg("openrouter/~anthropic/claude-opus-latest") && isSafeArg("deepseek/deepseek-v4-pro") && isSafeArg(sid));
  assert.ok(!isSafeArg("/etc/passwd") && !isSafeArg("a b"));
});

test("claude's message carries attached images ahead of the text", () => {
  const plain = JSON.parse(adapters.claude.stdin!("hi"));
  assert.equal(plain.message.content, "hi");
  const withImage = JSON.parse(adapters.claude.stdin!("what is this?", [{ media_type: "image/png", data: "iVBORw0KGgo=" }]));
  assert.deepEqual(withImage.message.content, [
    { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
    { type: "text", text: "what is this?" },
  ]);
});
