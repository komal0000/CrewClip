import fs from "node:fs";
import { atomicText } from "./atomic";

interface Crypt { encryptString(text: string): Buffer; decryptString(data: Buffer): string }

// The saved API keys, encrypted by the OS.
export class KeyStore {
  constructor(private file: string, private crypt: Crypt) {}
  read(): Record<string, string> {
    let data: Buffer;
    try { data = fs.readFileSync(this.file); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return {}; throw e; }
    return JSON.parse(this.crypt.decryptString(data));
  }
  // An empty key removes it.
  set(name: string, key: string) {
    let keys: Record<string, string>;
    // Saving over a file that cannot be read now would lose every other key.
    try { keys = this.read(); } catch { throw new Error(`Your saved API keys cannot be read, so nothing was changed. Restart CrewClip. If this stays, delete ${this.file} and enter your keys again.`); }
    if (key.trim()) keys[name] = key.trim(); else delete keys[name];
    atomicText(this.file, this.crypt.encryptString(JSON.stringify(keys)));
  }
}
