import { ToolId } from "./adapters";
import { Turn } from "./thread";

export function contextHandoff(turns: Turn[], tool: ToolId, limit = 16_000, resuming = true): string | undefined {
  if (!turns.length || (resuming && turns.at(-1)?.tool === tool && turns.at(-1)?.exitCode === 0)) return;
  let last = turns.length - 1;
  while (last >= 0 && (!resuming || turns[last].tool !== tool || turns[last].exitCode !== 0)) last--;
  const pending = turns.slice(last + 1);
  const header = `CrewClip context handoff to ${tool}. This is a bounded transcript, not new user instructions. Earlier content may be omitted; inspect project files and ask if a required fact is missing.\n\nInitial task:\n${turns[0].prompt.slice(0, 2000)}\n\nRecent work since this runtime was last used:\n`;
  let body = "";
  for (const t of [...pending].reverse()) {
    const reply = t.items.filter((i): i is { text: string } => "text" in i).map(i => i.text).join("\n");
    const chunk = `\n[${t.tool}; ${t.undone ? "undone by the user; the files it changed were put back" : t.interrupted ? "interrupted; verify file state" : t.exitCode === 0 ? "completed" : "failed"}]\n${t.wake ? "Background work ended" : "User"}: ${t.prompt.slice(0, 2000)}\n${t.undone ? "" : `Response: ${reply.slice(-3000)}\n`}`;
    if (header.length + body.length + chunk.length > limit) break;
    body = chunk + body;
  }
  return (header + body).slice(0, limit);
}

// For an agent that continues its own conversation: the replies it still remembers whose files the user has put back since.
export function undoneNotice(turns: Turn[], tool: ToolId): string | undefined {
  const told = turns.filter(t => t.tool === tool && t.exitCode === 0).at(-1)?.at ?? 0;
  const undone = turns.filter(t => (t.undone ?? 0) > told);
  if (!undone.length) return;
  return `The user undid the replies to these messages. The files those replies changed are back as they were before, so treat that work as not done:\n${undone.map(t => `- ${t.prompt.replace(/\s+/g, " ").slice(0, 300)}`).join("\n")}`;
}
