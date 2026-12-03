import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function sheberhanaHome(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.SHEBERHANA_HOME;
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), ".sheberhana");
}

export function ensureHome(dir: string): string {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}
