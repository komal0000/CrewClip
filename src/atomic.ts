import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const atomicJSON = (file: string, value: unknown) => atomicText(file, JSON.stringify(value));
export function atomicText(file: string, text: string | Uint8Array) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(tmp, "wx", 0o600);
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}
