import fs from "node:fs";
import path from "node:path";

// The app was called OpenClip. Someone who used it then keeps their folder: the saved API keys only open with the key beside them.
export function profileFolder(current: string): string {
  const old = path.join(path.dirname(current), "openclip");
  const isDefault = path.basename(current).toLowerCase() === "crewclip";
  return isDefault && fs.existsSync(path.join(old, "threads")) ? old : current; // another program may own a folder of that name
}
