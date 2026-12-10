import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineAccountRef, EngineEvent } from "@sheberhana/shared";
import { codexDeniedPaths, createCodexAdapter, prepareCodexHome } from "../src/engines/codex.ts";
import type { EngineJob } from "../src/engines/types.ts";

// Подменный codex: пишет CODEX_HOME и аргументы в файлы рядом с STUB_OUT и кладёт запись в sessions выбранного CODEX_HOME.
const STUB = `#!/usr/bin/env bash
cat > /dev/null
if [ "$(basename "$CODEX_HOME")" = state ]; then n="$(basename "$(dirname "$CODEX_HOME")")"; else n=default; fi
out="$STUB_OUT.$n"
printf "%s" "$CODEX_HOME" > "$out.home"
printf "%s\\n" "$@" > "$out.args"
mkdir -p "$CODEX_HOME/sessions"
echo "session of $(cat "$CODEX_HOME/auth.json")" > "$CODEX_HOME/sessions/s.jsonl"
sleep 0.3
echo '{"type":"thread.started","thread_id":"t"}'
echo '{"type":"item.completed","item":{"id":"i","type":"agent_message","text":"ok"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1}}'
`;

interface Fx {
  root: string;
  bin: string;
  userHome: string;
  sheber: string;
  env: NodeJS.ProcessEnv;
  job(): EngineJob;
}

function fixture(t: { after(fn: () => void): void }, accounts: string[]): Fx {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-codex-acc-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "codex");
  fs.writeFileSync(bin, STUB, { mode: 0o755 });
  const userHome = path.join(root, "user");
  fs.mkdirSync(path.join(userHome, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(userHome, ".codex", "auth.json"), "OWNER-SYNTH");
  const sheber = path.join(root, "sheber");
  fs.mkdirSync(sheber);
  fs.writeFileSync(
    path.join(sheber, "accounts.json"),
    JSON.stringify(accounts.map((id) => ({ engine: "codex", id, label: id.toUpperCase(), enabled: true }))),
  );
  const wt = path.join(root, "wt");
  fs.mkdirSync(wt);
  const tasks = path.join(root, ".tasks");
  fs.mkdirSync(tasks);
  const taskFile = path.join(tasks, "SPR-1-X-A.md");
  fs.writeFileSync(taskFile, "# задача\n");
  const env = { ...process.env, SHEBERHANA_HOME: sheber, STUB_OUT: path.join(root, "out") };
  const job = (): EngineJob => ({
    role: "worker",
    agent: "w1",
    taskId: "SPR-1-X-A",
    taskFile,
    cwd: wt,
    prompt: "задание",
    maxTurns: 5,
    mainBranch: "main",
    allowedCommands: [],
    session: {
      note: async () => ({ ok: true, message: "" }),
      hold: async () => ({ ok: true, message: "" }),
      done: async () => ({ ok: true, message: "" }),
      approve: async () => ({ ok: true, message: "" }),
      reject: async () => ({ ok: true, message: "" }),
    },
    signal: new AbortController().signal,
  });
  return { root, bin, userHome, sheber, env, job };
}

function login(fx: Fx, id: string, content: string): string {
  const state = path.join(fx.sheber, "accounts", "codex", id, "state");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "auth.json"), content);
  return state;
}

async function collect(it: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const out: EngineEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

const fsTable = (args: string[]) => args.find((a) => a.startsWith("permissions."))!;

test("A и B параллельно: разные CODEX_HOME, свой журнал sessions, вход B не заменён входом владельца", async (t) => {
  const fx = fixture(t, ["a", "b"]);
  const sa = login(fx, "a", "A-SYNTH");
  const sb = login(fx, "b", "B-SYNTH");
  const run = (id: string) =>
    collect(createCodexAdapter({ bin: fx.bin, home: fx.userHome, env: fx.env }).run({ ...fx.job(), accountId: id }));
  const [ea, eb] = await Promise.all([run("a"), run("b")]);
  for (const ev of [ea, eb]) assert.equal(ev.at(-1)!.type === "end" && (ev.at(-1) as { exit_code: number }).exit_code, 0);
  assert.equal(fs.readFileSync(path.join(fx.root, "out.a.home"), "utf8"), sa);
  assert.equal(fs.readFileSync(path.join(fx.root, "out.b.home"), "utf8"), sb);
  assert.notEqual(sa, sb);
  assert.equal(fs.readFileSync(path.join(sa, "sessions", "s.jsonl"), "utf8"), "session of A-SYNTH\n");
  assert.equal(fs.readFileSync(path.join(sb, "sessions", "s.jsonl"), "utf8"), "session of B-SYNTH\n");
  assert.equal(fs.readFileSync(path.join(sb, "auth.json"), "utf8"), "B-SYNTH", "вход B не заменён");
  assert.ok(!fs.lstatSync(path.join(sb, "auth.json")).isSymbolicLink(), "ссылки на основной вход нет");
  assert.ok(!fs.existsSync(path.join(sa, "config.toml")) && !fs.existsSync(path.join(sb, "config.toml")), "config.toml не создан");
  assert.ok(!fs.existsSync(path.join(fx.userHome, ".sheberhana", "codex-home")), "default-папку B не готовил");
});

test("запрет чужого auth: профиль B закрывает вход B, A, default и владельца, а конфиг — accounts.json", async (t) => {
  const fx = fixture(t, ["a", "b"]);
  const sa = login(fx, "a", "A-SYNTH");
  const sb = login(fx, "b", "B-SYNTH");
  const events = await collect(createCodexAdapter({ bin: fx.bin, home: fx.userHome, env: fx.env }).run({ ...fx.job(), accountId: "b" }));
  assert.equal(events.at(-1)!.type, "end");
  const table = fsTable(fs.readFileSync(path.join(fx.root, "out.b.args"), "utf8").split("\n"));
  for (const p of [
    path.join(sb, "auth.json"),
    path.join(sa, "auth.json"),
    path.join(fx.userHome, ".codex", "auth.json"),
    path.join(fx.userHome, ".sheberhana", "codex-home", "auth.json"),
    path.join(fx.sheber, "accounts.json"),
  ]) {
    assert.ok(table.includes(`"${p}" = "none"`), `закрыт ${p}`);
  }
  assert.ok(!table.includes("SYNTH"), "содержимое входа не в аргументах");
});

test("запрет у default: закрыты входы дополнительных аккаунтов", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-codex-den-")));
  const sheber = path.join(root, "sheber");
  const sb = path.join(sheber, "accounts", "codex", "b", "state");
  fs.mkdirSync(sb, { recursive: true });
  fs.writeFileSync(path.join(sb, "auth.json"), "B-SYNTH");
  try {
    const ref: EngineAccountRef = { engine: "codex", account_id: "default" };
    const denied = codexDeniedPaths(sheber, path.join(root, "user"), path.join(root, "user", ".sheberhana", "codex-home"), ref);
    assert.ok(denied.includes(path.join(sb, "auth.json")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("default: прежняя ссылка auth.json на вход владельца, CODEX_HOME в ~/.sheberhana/codex-home", async (t) => {
  const fx = fixture(t, ["b"]);
  login(fx, "b", "B-SYNTH");
  const dir = await prepareCodexHome(fx.userHome, { sheberHome: fx.sheber });
  assert.equal(dir, path.join(fx.userHome, ".sheberhana", "codex-home"));
  assert.equal(fs.readlinkSync(path.join(dir, "auth.json")), path.join(fx.userHome, ".codex", "auth.json"));
  const events = await collect(createCodexAdapter({ bin: fx.bin, home: fx.userHome, env: fx.env }).run(fx.job()));
  assert.equal((events.at(-1) as { exit_code: number }).exit_code, 0);
  assert.equal(fs.readFileSync(path.join(fx.root, "out.default.home"), "utf8"), dir);
  assert.equal(fs.readFileSync(path.join(dir, "auth.json"), "utf8"), "OWNER-SYNTH");
});

test("нет входа B, неизвестный аккаунт, ссылка на основной вход — отказ до запуска без копирования и login", async (t) => {
  const fx = fixture(t, ["b"]);
  const run = (id: string) => collect(createCodexAdapter({ bin: fx.bin, home: fx.userHome, env: fx.env }).run({ ...fx.job(), accountId: id }));
  const err = (ev: EngineEvent[]) => {
    assert.equal(ev.length, 1);
    const e = ev[0]!;
    assert.ok(e.type === "end" && e.exit_code === 1);
    return e.type === "end" ? e.error ?? "" : "";
  };
  // нет папки состояния
  assert.match(err(await run("b")), /аккаунт codex\/b: нет папки состояния/);
  // папка есть, входа нет
  const sb = path.join(fx.sheber, "accounts", "codex", "b", "state");
  fs.mkdirSync(sb, { recursive: true });
  assert.match(err(await run("b")), /аккаунт codex\/b: нет входа/);
  assert.deepEqual(fs.readdirSync(sb), [], "ничего не скопировано и не создано");
  // неизвестный аккаунт
  assert.match(err(await run("zzz")), /неизвестный аккаунт codex\/zzz/);
  // вход — ссылка на вход владельца
  fs.symlinkSync(path.join(fx.userHome, ".codex", "auth.json"), path.join(sb, "auth.json"));
  const msg = err(await run("b"));
  assert.match(msg, /ссылка на вход основного аккаунта/);
  assert.ok(!msg.includes(fx.root), "путь в ошибку не попадает");
  assert.ok(!fs.existsSync(path.join(fx.root, "out.b.home")) && !fs.existsSync(path.join(fx.root, "out.default.home")), "codex не запускался");
});

test("битый accounts.json: отказ, а не подмена default", async (t) => {
  const fx = fixture(t, []);
  fs.writeFileSync(path.join(fx.sheber, "accounts.json"), "{не json");
  const ev = await collect(createCodexAdapter({ bin: fx.bin, home: fx.userHome, env: fx.env }).run({ ...fx.job(), accountId: "b" }));
  const e = ev[0]!;
  assert.ok(e.type === "end" && e.exit_code === 1 && /accounts\.json: не JSON/.test(e.error ?? ""));
  assert.ok(!fs.existsSync(path.join(fx.root, "out.default.home")));
});
