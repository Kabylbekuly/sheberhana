// Starts the server and the web dev servers together.
// Output lines are prefixed with [server] / [web]. Ctrl+C stops both;
// if one exits, the other is stopped and we exit with the first one's code.
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

type Proc = { label: string; child: ChildProcess };

const procs: Proc[] = [
  start("server", "@sheberhana/server"),
  start("web", "@sheberhana/web"),
];

let stopping = false;
let exitCode = 0;

function start(label: string, workspace: string): Proc {
  // detached: own process group, so we can stop npm together with its children.
  const child = spawn(npm, ["run", "dev", "-w", workspace], {
    cwd: appDir,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    env: { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? "1" },
  });
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    const out = stream === child.stderr ? process.stderr : process.stdout;
    createInterface({ input: stream }).on("line", (line) => out.write(`[${label}] ${line}\n`));
  }
  child.on("exit", (code, signal) => {
    if (!stopping) {
      console.error(`[${label}] exited (${signal ?? `code ${code}`}), stopping the rest`);
      exitCode = code ?? 1;
      stopAll("SIGTERM");
    }
    maybeExit();
  });
  child.on("error", (err) => {
    console.error(`[${label}] failed to start: ${err.message}`);
  });
  return { label, child };
}

function alive(p: Proc): boolean {
  return p.child.exitCode === null && p.child.signalCode === null;
}

function kill(p: Proc, signal: NodeJS.Signals): void {
  if (!alive(p) || p.child.pid === undefined) return;
  try {
    if (process.platform === "win32") p.child.kill(signal);
    else process.kill(-p.child.pid, signal);
  } catch {
    // already gone
  }
}

function stopAll(signal: NodeJS.Signals): void {
  stopping = true;
  for (const p of procs) kill(p, signal);
  // Escalate if something ignores the signal.
  setTimeout(() => {
    for (const p of procs) kill(p, "SIGKILL");
  }, 5000).unref();
}

function maybeExit(): void {
  if (procs.every((p) => !alive(p))) process.exit(exitCode);
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopAll(sig === "SIGINT" ? "SIGTERM" : sig);
  });
}
