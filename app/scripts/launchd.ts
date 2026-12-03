// Служба launchd для сервиса sheberhana (macOS): plist в ~/Library/LaunchAgents и команды launchctl.
// Всё здесь — чистые функции: что записать и что вызвать; запуск команд — в sheberhana.ts.
import path from "node:path";

export const LABEL = "dev.sheberhana.service";

export function plistPath(userHome: string): string {
  return path.join(userHome, "Library", "LaunchAgents", `${LABEL}.plist`);
}

export type PlistOptions = {
  /** Абсолютный путь к node. */
  node: string;
  /** Папка app/ репозитория. */
  appDir: string;
  /** Лог сервиса: stdout и stderr. */
  log: string;
  /** PATH службы: launchd не читает профиль оболочки, а claude/codex ищутся по PATH. */
  path: string;
  /** Необязательные переменные сервиса (SHEBERHANA_PORT, SHEBERHANA_HOME …) — только если заданы. */
  env?: Record<string, string>;
};

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function buildPlist(o: PlistOptions): string {
  const serverDir = path.join(o.appDir, "server");
  const env: Record<string, string> = { NODE_USE_SYSTEM_CA: "1", PATH: o.path, ...(o.env ?? {}) };
  const envXml = Object.keys(env)
    .sort()
    .map((k) => `    <key>${esc(k)}</key>\n    <string>${esc(env[k]!)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(o.node)}</string>
    <string>${esc(path.join(serverDir, "src", "main.ts"))}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${esc(serverDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${esc(o.log)}</string>
  <key>StandardErrorPath</key>
  <string>${esc(o.log)}</string>
</dict>
</plist>
`;
}

/** PATH службы: каталог node первым, затем PATH установки и обычные каталоги, без повторов. */
export function servicePath(node: string, envPath: string | undefined, userHome: string): string {
  const dirs = [
    path.dirname(node),
    ...(envPath ?? "").split(":"),
    path.join(userHome, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  return [...new Set(dirs.filter((d) => d !== "" && path.isAbsolute(d)))].join(":");
}

const domain = (uid: number) => `gui/${uid}`;
const target = (uid: number) => `${domain(uid)}/${LABEL}`;

export const launchctl = {
  bootstrap: (uid: number, plist: string) => ["bootstrap", domain(uid), plist],
  bootout: (uid: number) => ["bootout", target(uid)],
  /** -k: перезапустить, если уже работает. */
  kickstart: (uid: number, kill = false) => ["kickstart", ...(kill ? ["-k"] : []), target(uid)],
  print: (uid: number) => ["print", target(uid)],
};

export type ServiceState = { loaded: boolean; running: boolean; pid?: number; lastExit?: string };

/** Разбор `launchctl print gui/<uid>/<label>`: код ≠ 0 — служба не загружена. */
export function parsePrint(code: number, out: string): ServiceState {
  if (code !== 0) return { loaded: false, running: false };
  const state = /^\s*state = (\S+)/m.exec(out)?.[1];
  const pid = /^\s*pid = (\d+)/m.exec(out)?.[1];
  const lastExit = /^\s*last exit (?:code|reason) = (.+)$/m.exec(out)?.[1]?.trim();
  return {
    loaded: true,
    running: state === "running",
    ...(pid ? { pid: Number(pid) } : {}),
    ...(lastExit ? { lastExit } : {}),
  };
}
