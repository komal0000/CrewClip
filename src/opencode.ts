import path from "node:path";
import { adapters, Usage } from "./adapters";

// What a turn really used. Over ACP, OpenCode reports only its last model call, and 0 for a stopped turn; its own database
// has every call, its subagents' too. Undefined when the database is missing or shaped differently: the reported number stands.
// shortcut: a call cut off by Stop is stored as 0, so a stopped turn misses that one.
export function opencodeUsage(env: NodeJS.ProcessEnv, session: string, since: number): Usage | undefined {
  try {
    const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite"); // here, as an IDE's older Node may lack it
    const db = new DatabaseSync(path.join(env.USERPROFILE ?? env.HOME ?? "", adapters.opencode.credsFile!), { readOnly: true });
    try {
      const n = (key: string) => `coalesce(json_extract(data, '$.tokens.${key}'), 0)`;
      const row = db.prepare(`select sum(${n("input")} + ${n("cache.read")} + ${n("cache.write")}) as input, sum(${n("output")} + ${n("reasoning")}) as output
        from message where (session_id = :session or session_id in (select id from session where parent_id = :session)) and time_created >= :since`).get({ session, since });
      return typeof row?.input === "number" && typeof row.output === "number" && row.input + row.output > 0 ? { input: row.input, output: row.output } : undefined;
    } finally { db.close(); }
  } catch { return; }
}
