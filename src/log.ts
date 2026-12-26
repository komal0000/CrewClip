import fs from "node:fs";
import path from "node:path";

// Crashes and errors only, on this computer only. One older file is kept, so the log stays under about 2 MB.
export function writeLog(file: string, kind: string, detail: unknown, max = 1 << 20) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > max) fs.renameSync(file, `${file}.old`);
    const text = detail instanceof Error ? detail.stack ?? detail.message : String(detail);
    fs.appendFileSync(file, `${new Date().toISOString()} ${kind}: ${text.slice(0, 4000)}\n`);
  } catch { /* a full disk must not turn one error into two */ }
}
