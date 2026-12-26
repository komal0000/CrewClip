// Local stand-in for a Codex app-server that streams a long reply. No accounts, no model calls.
const readline = require("node:readline");
const LINES = ["## A heading", "Some **bold** text with `code` and a [link](https://example.com).", "- item one\n- item two", "```js\nconst x = 1;\nconsole.log(x);\n```", "| a | b |\n|---|---|\n| 1 | 2 |"];
function reply(bytes = 256 * 1024) {
  let s = "", i = 0;
  while (s.length < bytes) s += `${LINES[i++ % LINES.length]} ${i}\n\n`;
  return s;
}
function deltas(count = 2000) {
  const text = reply(), size = Math.ceil(text.length / count);
  return Array.from({ length: count }, (_, i) => text.slice(i * size, (i + 1) * size));
}
module.exports = { reply, deltas };
if (require.main === module) {
  const send = x => process.stdout.write(JSON.stringify(x) + "\n");
  const thread = `session-${process.pid}`;
  let turn = 0;
  readline.createInterface({ input: process.stdin }).on("line", line => {
    const m = JSON.parse(line);
    if (m.method === "initialize") send({ id: m.id, result: {} });
    else if (m.method === "thread/start" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: m.params.threadId || thread } } });
    else if (m.method === "turn/start") {
      const turnId = `t${++turn}`, threadId = m.params.threadId, prompt = m.params.input[0].text.split("Current user task:\n").at(-1);
      const delta = text => send({ method: "item/agentMessage/delta", params: { threadId, turnId, delta: text } });
      const done = () => {
        send({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { last: { inputTokens: 2, outputTokens: 1 } } } });
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
      };
      send({ id: m.id, result: { turn: { id: turnId } } });
      if (prompt !== "STREAM") { delta("ok"); return done(); }
      const all = deltas();
      const burst = i => { // 20 deltas every 10 ms, close to a fast model
        for (const text of all.slice(i, i + 20)) delta(text);
        if (i + 20 < all.length) setTimeout(burst, 10, i + 20); else done();
      };
      burst(0);
    }
  });
}
