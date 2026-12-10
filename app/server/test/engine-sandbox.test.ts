import { test } from "node:test";
import assert from "node:assert/strict";
import cp, { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { agyArgs, createAntigravityAdapter } from "../src/engines/antigravity.ts";
import { createClaudeApiAdapter } from "../src/engines/claude-api.ts";
import { createClaudeApiProxy } from "../src/engines/claude-api-proxy.ts";
import { claudeArgs, createClaudeAdapter } from "../src/engines/claude.ts";
import {
  allowUnsandboxed,
  ancestorDirs,
  CommandNotFound,
  deniedPaths,
  LAUNCH_SERVICES,
  LAUNCHD_EXECS,
  linkTargets,
  TOOL_SECRET_FILES,
  toolSecretPaths,
  resolveBin,
  probeSandbox,
  sandboxed,
  SANDBOX_MARKER,
  sandboxProfile,
  sbplString,
  secretPaths,
  SECRET_FILES,
} from "../src/engines/sandbox.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { createEngines } from "../src/main.ts";

/**
 * Тесты с настоящим sandbox-exec. При `sheber done` проверка сама идёт в песочнице, а вложенная не применяется —
 * тогда пропуск по фактической пробе; прогон — `npm test` вне песочницы. Поддельный sandbox-exec не пропускается.
 * Решение владельца 02.12.2026: настоящий sandbox-exec проверяется в npm test вне песочницы.
 * Пропуск только при двух исходах пробы: missing (нет sandbox-exec) и nested (вложенная песочница). Сбой пробы
 * (failed) — не пропуск: тесты идут и падают, иначе npm test прошёл бы зелёным без единого настоящего теста.
 */
const REAL_PROBE = await probeSandbox();
const REAL_SKIP = REAL_PROBE === "missing"
  ? "нет /usr/bin/sandbox-exec"
  : REAL_PROBE === "nested"
    ? "вложенная песочница недоступна (проверка уже в песочнице)"
    : false;

// Под нагрузкой полного прогона (файлы в 12 потоков) спавн пробы задерживается дольше PROBE_TIMEOUT_MS,
// и проба даёт failed вместо nested/ok. Эти тесты проверяют исход пробы, а не тайминг, поэтому ждут с запасом;
// таймаут как поведение проверяет отдельный тест ниже со своим коротким таймаутом.
const PROBE_WAIT = 30_000;

// При `sheber done` у процесса тестов маркер нашей песочницы — тогда адаптеры не оборачивают. Проводку с поддельным
// sandbox-exec проверяем как у сервиса вне песочницы: маркер снят на весь файл; ветку «маркер есть» тесты задают сами.
delete process.env[SANDBOX_MARKER];

/** Аргументы sandbox-exec для команды exe: профиль секретов home, маркер через /usr/bin/env, затем команда. */
const wrapped = (home: string, exe: string, args: string[], user?: string) => [
  "-p",
  sandboxProfile(deniedPaths(home, user)),
  "/usr/bin/env",
  `${SANDBOX_MARKER}=1`,
  exe,
  ...args,
];
const NO_SANDBOX = "/нет/sandbox-exec";

function tmp(t: { after(fn: () => void): void }, prefix = "sheber-sbx-"): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------- профиль и пути ----------

test("sbplString экранирует обратную косую и кавычку", () => {
  assert.equal(sbplString(`/a "b"\\c`), `"/a \\"b\\"\\\\c"`);
  assert.equal(sbplString("/просто/путь"), `"/просто/путь"`);
});

test("sbplString: управляющий символ в пути — отказ, профиль не строится", () => {
  for (const c of ["\n", "\r", "\0", "\t", "\x1f", "\x7f"]) {
    assert.throws(() => sbplString(`/h/a${c}b`), /^Error: путь с управляющим символом не годится для профиля песочницы: /, JSON.stringify(c));
  }
  // граница: пробел и символы вне управляющих — допустимы
  assert.equal(sbplString("/h/a b\u0080"), `"/h/a b\u0080"`);
});

test("sandboxed: SHEBERHANA_HOME с переводом строки — ошибка, команда не отдаётся ни в песочнице, ни без неё", (t) => {
  const root = tmp(t);
  fs.writeFileSync(path.join(root, "agent"), "#!/bin/sh\n", { mode: 0o755 });
  const fakeExec = path.join(root, "sandbox-exec");
  fs.writeFileSync(fakeExec, "", { mode: 0o755 });
  assert.throws(
    () => sandboxed("agent", [], { home: path.join(root, "a\nb"), env: { PATH: root }, cwd: root, sandboxExec: fakeExec, userHome: root }),
    /управляющим символом/,
  );
});

test("профиль: allow default, запрет чтения и записи на пути, запрет переименования папок над ними, запрет open/launchctl/osascript и Launch Services", () => {
  const p = sandboxProfile(["/h/anthropic-key", `/h"x/token`]);
  assert.deepEqual([...LAUNCHD_EXECS], ["/usr/bin/open", "/bin/launchctl", "/usr/bin/osascript"]);
  assert.deepEqual([...LAUNCH_SERVICES], ["com.apple.coreservices.launchservicesd", "com.apple.lsd.mapdb", "com.apple.lsd.modifydb"]);
  assert.equal(
    p,
    "(version 1)\n(allow default)\n" +
      `(deny file-read* file-write* (literal "/h/anthropic-key") (literal "/h\\"x/token"))\n` +
      `(deny file-write-unlink (literal "/h") (literal "/") (literal "/h\\"x"))\n` +
      `(deny process-exec (literal "/usr/bin/open") (literal "/bin/launchctl") (literal "/usr/bin/osascript"))\n` +
      `(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.lsd.mapdb") (global-name "com.apple.lsd.modifydb"))\n`,
  );
  // папка целиком не запрещена: ни subpath, ни regex
  assert.ok(!p.includes("subpath") && !p.includes("regex"), p);
});

test("ancestorDirs: все папки до корня, без повторов, по каждому пути", () => {
  assert.deepEqual(ancestorDirs(["/u/a/.q/token", "/u/a/.q/key", "/u/b/t"]), ["/u/a/.q", "/u/a", "/u", "/", "/u/b"]);
  assert.deepEqual(ancestorDirs([]), []);
});

test("secretPaths: папки нет — только заданная форма, все файлы секретов", (t) => {
  const missing = path.join(tmp(t), "нет");
  assert.deepEqual([...SECRET_FILES], ["anthropic-key", "token", "typesafe-key", "backup-key", "telegram-token", "vapid.json", "claude-oauth-token"]);
  assert.deepEqual(
    secretPaths(missing),
    SECRET_FILES.map((f) => path.join(missing, f)),
  );
});

test("secretPaths: SHEBERHANA_HOME — симлинк: и путь ссылки, и настоящий; файл-симлинк — ещё и его цель", (t) => {
  const root = tmp(t);
  const real = path.join(root, "real");
  fs.mkdirSync(real);
  const link = path.join(root, "link");
  fs.symlinkSync(real, link);
  const target = path.join(root, "token-target");
  fs.writeFileSync(target, "T");
  fs.symlinkSync(target, path.join(real, "token"));
  const ps = secretPaths(link);
  for (const p of [
    path.join(link, "anthropic-key"),
    path.join(link, "token"),
    path.join(real, "anthropic-key"),
    path.join(real, "token"),
    target,
  ]) {
    assert.ok(ps.includes(p), `${p} нет в ${ps.join(", ")}`);
  }
  assert.equal(new Set(ps).size, ps.length, "без повторов");
});

test("secretPaths: файл-симлинк на несуществующую цель — запрещена и цель (относительная ссылка от папки ссылки)", (t) => {
  const root = tmp(t);
  const home = path.join(root, "qh");
  fs.mkdirSync(home);
  fs.symlinkSync("../later/token-target", path.join(home, "token"));
  const target = path.join(root, "later", "token-target");
  assert.ok(!fs.existsSync(target));
  const ps = secretPaths(home);
  assert.ok(ps.includes(path.join(home, "token")), ps.join(", "));
  assert.ok(ps.includes(target), `${target} нет в ${ps.join(", ")}`);
  assert.equal(new Set(ps).size, ps.length, "без повторов");
});

test("linkTargets: есть цель — realpath; висящая ссылка — цель и её форма через realpath папки; не ссылка и файла нет — пусто", (t) => {
  const root = tmp(t);
  const real = path.join(root, "real");
  fs.mkdirSync(real);
  fs.symlinkSync(real, path.join(root, "dirlink"));
  // висящая ссылка, цель в папке через симлинк: обе формы цели
  const dangling = path.join(root, "d");
  fs.symlinkSync(path.join(root, "dirlink", "nope"), dangling);
  assert.deepEqual(linkTargets(dangling), [path.join(root, "dirlink", "nope"), path.join(real, "nope")]);
  // цели и папки цели нет — только цель как есть
  const deep = path.join(root, "deep");
  fs.symlinkSync("/нет/папки/файл", deep);
  assert.deepEqual(linkTargets(deep), ["/нет/папки/файл"]);
  // цель есть — realpath
  const file = path.join(real, "f");
  fs.writeFileSync(file, "x");
  assert.deepEqual(linkTargets(path.join(root, "dirlink", "f")), [file]);
  assert.deepEqual(linkTargets(path.join(root, "нет")), []);
});

test("secretPaths: относительный SHEBERHANA_HOME становится абсолютным", () => {
  for (const p of secretPaths("rel-home")) assert.ok(path.isAbsolute(p), p);
});

test("toolSecretPaths: вход codex в домашней папке; файла нет — только заданная форма", (t) => {
  const user = path.join(tmp(t), "нет-дома");
  assert.deepEqual([...TOOL_SECRET_FILES], [".codex/auth.json"]);
  assert.deepEqual(toolSecretPaths(user), [path.join(user, ".codex", "auth.json")]);
  for (const p of toolSecretPaths("rel-user")) assert.ok(path.isAbsolute(p), p);
});

test("toolSecretPaths: ~/.codex — симлинк, auth.json — симлинк: и путь, и настоящая цель", (t) => {
  const root = tmp(t);
  const user = path.join(root, "user");
  const realCodex = path.join(root, "real-codex");
  fs.mkdirSync(user);
  fs.mkdirSync(realCodex);
  fs.symlinkSync(realCodex, path.join(user, ".codex"));
  const target = path.join(root, "auth-target.json");
  fs.writeFileSync(target, "{}");
  fs.symlinkSync(target, path.join(realCodex, "auth.json"));
  assert.deepEqual(toolSecretPaths(user), [path.join(user, ".codex", "auth.json"), target]);
});

test("toolSecretPaths: auth.json — висящая ссылка: запрещена и её цель", (t) => {
  const root = tmp(t);
  const user = path.join(root, "user");
  fs.mkdirSync(path.join(user, ".codex"), { recursive: true });
  const target = path.join(root, "auth-later.json");
  fs.symlinkSync(target, path.join(user, ".codex", "auth.json"));
  assert.deepEqual(toolSecretPaths(user), [path.join(user, ".codex", "auth.json"), target]);
});

test("deniedPaths: секреты SHEBERHANA_HOME и вход codex", (t) => {
  const root = tmp(t);
  const home = path.join(root, "qh");
  const user = path.join(root, "u");
  assert.deepEqual(deniedPaths(home, user), [...secretPaths(home), path.join(home, "accounts.json"), path.join(user, ".codex", "auth.json")]);
  // по умолчанию — домашняя папка процесса
  assert.ok(deniedPaths(home).includes(path.join(os.homedir(), ".codex", "auth.json")));
});

// ---------- обёртка ----------

test("resolveBin: по PATH, по пути от cwd; не исполняемый или нет — null", (t) => {
  const root = tmp(t);
  const bin = path.join(root, "agent");
  fs.writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(path.join(root, "plain"), "", { mode: 0o644 });
  const env = { PATH: `/нет${path.delimiter}${root}` };
  assert.equal(resolveBin("agent", env, "/"), bin);
  assert.equal(resolveBin("./agent", {}, root), bin);
  assert.equal(resolveBin(bin, {}, "/"), bin);
  assert.equal(resolveBin("plain", env, "/"), null);
  assert.equal(resolveBin("нет-такой", env, "/"), null);
  assert.equal(resolveBin(root, {}, "/"), null, "папка — не команда");
});

test("sandboxed: sandbox-exec есть — запуск через него с профилем и полным путём команды", (t) => {
  const root = tmp(t);
  const bin = path.join(root, "agent");
  fs.writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
  // проба «песочница применяется» запускает его: выходит с 0
  const fakeExec = path.join(root, "sandbox-exec");
  fs.writeFileSync(fakeExec, "#!/bin/sh\n", { mode: 0o755 });
  const home = path.join(root, "home");
  const warns: string[] = [];
  const user = path.join(root, "user");
  const r = sandboxed("agent", ["-p", "x y"], { home, env: { PATH: root }, cwd: root, sandboxExec: fakeExec, warn: (m) => warns.push(m), userHome: user });
  assert.deepEqual(r, { bin: fakeExec, args: wrapped(home, bin, ["-p", "x y"], user), sandboxed: true });
  // в профиле — и секрет SHEBERHANA_HOME, и вход codex
  assert.ok(r.args[1]!.includes(`(literal ${sbplString(path.join(home, "token"))})`));
  assert.ok(r.args[1]!.includes(`(literal ${sbplString(path.join(user, ".codex", "auth.json"))})`));
  assert.deepEqual(warns, []);
});

test("sandboxed: обёртка ставит потомку маркер SHEBERHANA_SANDBOXED=1 (через /usr/bin/env)", (t) => {
  const root = tmp(t);
  const fakeExec = path.join(root, "sandbox-exec");
  fs.writeFileSync(fakeExec, `#!/bin/sh\nshift 2\nexec "$@"\n`, { mode: 0o755 });
  const r = sandboxed("/bin/sh", ["-c", `echo "[$${SANDBOX_MARKER}]"`], { home: root, env: {}, cwd: root, sandboxExec: fakeExec, warn: () => {}, inside: false });
  const out = spawnSync(r.bin, r.args, { env: {}, encoding: "utf8" });
  assert.equal(out.stdout, "[1]\n");
});

test("sandboxed: sandbox-exec есть, команда не нашлась — ошибка ENOENT, без песочницы не запускаем (macOS и не macOS)", (t) => {
  const root = tmp(t);
  const fakeExec = path.join(root, "sandbox-exec");
  fs.writeFileSync(fakeExec, "", { mode: 0o755 });
  // PATH нет: spawn нашёл бы команду по PATH по умолчанию, поэтому без песочницы её отдавать нельзя
  for (const env of [{ PATH: root }, {}]) {
    for (const allowUnsandboxed of [false, true]) {
      assert.throws(
        () => sandboxed("нет-такой", ["a"], { home: root, env, cwd: root, sandboxExec: fakeExec, warn: () => {}, allowUnsandboxed }),
        (e: unknown) => e instanceof CommandNotFound && e.code === "ENOENT" && e.message === "spawn нет-такой ENOENT",
      );
    }
  }
  assert.throws(() => sandboxed("sh", [], { home: root, env: {}, cwd: root, sandboxExec: fakeExec }), CommandNotFound);
});

/**
 * Поддельный sandbox-exec, который пишет каждый свой запуск (argv) строкой в calls, печатает stderr в поток ошибок
 * и выходит с кодом code (code «kill» — убивает себя SIGKILL: status null, как сбой или таймаут пробы).
 */
function countingSandbox(root: string, code: number | "kill", stderr = ""): { exec: string; calls(): string[] } {
  const name = `${code}-${stderr ? "msg" : "nomsg"}`;
  const exec = path.join(root, `sandbox-exec-${name}`);
  const log = path.join(root, `calls-${name}`);
  const end = code === "kill" ? "kill -9 $$" : `exit ${code}`;
  const err = stderr ? `echo ${sbplString(stderr)} >&2\n` : "";
  fs.writeFileSync(exec, `#!/bin/sh\necho "$*" >> ${sbplString(log)}\n${err}${end}\n`, { mode: 0o755 });
  return { exec, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []) };
}

const NESTED_MSG = "sandbox-exec: sandbox_apply: Operation not permitted";
const PROBE_CALL = "-p (version 1)(allow default) /usr/bin/true";

/** Пара запусков агента с одним sandbox-exec и опциями. */
function agentSetup(root: string, sandboxExec: string, extra: { inside?: boolean; allowUnsandboxed?: boolean } = {}) {
  const bin = path.join(root, "agent");
  fs.writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
  const home = path.join(root, "home");
  const warns: string[] = [];
  const opts = { home, env: { PATH: root }, cwd: root, sandboxExec, warn: (m: string) => warns.push(m), ...extra };
  return { bin, home, warns, opts };
}

test("sandboxed: маркер, проба «вложенность» и allowUnsandboxed — без вложенной обёртки, проба одна, одно предупреждение", async (t) => {
  const root = tmp(t);
  const sbx = countingSandbox(root, 71, NESTED_MSG);
  const a = agentSetup(root, sbx.exec, { inside: true, allowUnsandboxed: true });
  // проба ещё не ответила — маркера мало: обёртка
  const probe = probeSandbox(sbx.exec, PROBE_WAIT);
  assert.deepEqual(sandboxed("agent", ["a"], a.opts), { bin: sbx.exec, args: wrapped(a.home, a.bin, ["a"]), sandboxed: true });
  assert.equal(await probe, "nested");
  assert.deepEqual(sandboxed("agent", ["b"], a.opts), { bin: "agent", args: ["b"], sandboxed: false });
  assert.deepEqual(sandboxed("agent", ["c"], a.opts), { bin: "agent", args: ["c"], sandboxed: false });
  assert.deepEqual(sbx.calls(), [PROBE_CALL]);
  assert.equal(a.warns.length, 1);
  assert.ok(a.warns[0]!.includes("SHEBERHANA_SANDBOXED=1") && a.warns[0]!.includes("SHEBERHANA_ALLOW_UNSANDBOXED=1"), a.warns[0]);
});

test("sandboxed: маркер и проба «вложенность» без allowUnsandboxed — отказ (что внешняя песочница наша, не проверить), команда не запускается", async (t) => {
  const root = tmp(t);
  const sbx = countingSandbox(root, 71, NESTED_MSG);
  for (const extra of [{ inside: true }, { inside: true, allowUnsandboxed: false }]) {
    const a = agentSetup(root, sbx.exec, extra);
    assert.equal(await probeSandbox(sbx.exec, PROBE_WAIT), "nested");
    const r = sandboxed("agent", ["a"], a.opts);
    assert.equal(r.sandboxed, false);
    assert.equal(r.bin, "/bin/sh");
    assert.match(r.error ?? "", /^\[sheberhana\] отказ запуска: .* не применяется — процесс уже в песочнице \(SHEBERHANA_SANDBOXED=1\), но что она наша, проверить нельзя \(снять вложенную обёртку — только SHEBERHANA_ALLOW_UNSANDBOXED=1\)/);
    assert.ok(r.error!.includes("anthropic-key") && r.error!.includes("token"), r.error);
    const out = spawnSync(r.bin, r.args, { encoding: "utf8" });
    assert.equal(out.status, 71);
    assert.equal(out.stderr, `${r.error}\n`);
    assert.equal(out.stdout, "");
  }
  assert.deepEqual(sbx.calls(), [PROBE_CALL]);
});

test("sandboxed: SHEBERHANA_ALLOW_UNSANDBOXED=1 в окружении процесса обёртку не снимает — разрешение только явным параметром", async (t) => {
  const prev = process.env.SHEBERHANA_ALLOW_UNSANDBOXED;
  t.after(() => {
    if (prev === undefined) delete process.env.SHEBERHANA_ALLOW_UNSANDBOXED;
    else process.env.SHEBERHANA_ALLOW_UNSANDBOXED = prev;
  });
  process.env.SHEBERHANA_ALLOW_UNSANDBOXED = "1";
  const root = tmp(t);
  const sbx = countingSandbox(root, 71, NESTED_MSG);
  const a = agentSetup(root, sbx.exec, { inside: true });
  assert.equal(await probeSandbox(sbx.exec, PROBE_WAIT), "nested");
  assert.ok(sandboxed("agent", ["a"], a.opts).error);
});

for (const [label, code, stderr, outcome] of [
  ["песочница работает (ok)", 0, "", "ok"],
  ["проба не удалась (failed)", 1, "", "failed"],
] as const) {
  test(`sandboxed: маркер есть, но ${label} — маркер обёртку не снимает`, async (t) => {
    const root = tmp(t);
    const sbx = countingSandbox(root, code, stderr);
    const a = agentSetup(root, sbx.exec, { inside: true });
    assert.equal(await probeSandbox(sbx.exec, PROBE_WAIT), outcome);
    assert.deepEqual(sandboxed("agent", ["a"], a.opts), { bin: sbx.exec, args: wrapped(a.home, a.bin, ["a"]), sandboxed: true });
    assert.deepEqual(a.warns, []);
  });
}

test("sandboxed: маркер по умолчанию — из окружения процесса (SHEBERHANA_SANDBOXED=1), действует только при пробе «вложенность»", async (t) => {
  t.after(() => void delete process.env[SANDBOX_MARKER]);
  const root = tmp(t);
  const nested = countingSandbox(root, 71, NESTED_MSG);
  const a = agentSetup(root, nested.exec, { allowUnsandboxed: true });
  assert.equal(await probeSandbox(nested.exec, PROBE_WAIT), "nested");
  process.env[SANDBOX_MARKER] = "1";
  assert.equal(sandboxed("agent", ["a"], a.opts).sandboxed, false);
  assert.equal(sandboxed("agent", ["a"], a.opts).error, undefined);
  // другое значение — не маркер: чужая песочница, отказ
  process.env[SANDBOX_MARKER] = "yes";
  assert.ok(sandboxed("agent", ["a"], a.opts).error);
  delete process.env[SANDBOX_MARKER];
  assert.ok(sandboxed("agent", ["a"], a.opts).error);
  // маркер в окружении при работающей песочнице (сервис унаследовал окружение агента) — обёртка
  const ok = countingSandbox(root, 0);
  const b = agentSetup(root, ok.exec);
  assert.equal(await probeSandbox(ok.exec, PROBE_WAIT), "ok");
  process.env[SANDBOX_MARKER] = "1";
  assert.deepEqual(sandboxed("agent", ["a"], b.opts), { bin: ok.exec, args: wrapped(b.home, b.bin, ["a"]), sandboxed: true });
});

test("probeSandbox: синхронный сбой spawn — отказ не кэшируется, следующий вызов пробует заново", async (t) => {
  const root = tmp(t);
  const sbx = countingSandbox(root, 0);
  const real = cp.spawn;
  let thrown = 0;
  const m = t.mock.method(cp, "spawn", (...args: Parameters<typeof cp.spawn>) => {
    if (thrown === 0) {
      thrown++;
      throw new Error("spawn сломан");
    }
    return real(...args);
  });
  const first = probeSandbox(sbx.exec);
  await assert.rejects(first, /spawn сломан/);
  // до повтора — failed: запуск через обёртку
  const a = agentSetup(root, sbx.exec, { inside: true });
  const second = probeSandbox(sbx.exec, PROBE_WAIT);
  assert.notEqual(second, first, "отклонённый промис не кэширован");
  assert.equal(await second, "ok");
  assert.equal(probeSandbox(sbx.exec), second, "успех кэширован");
  assert.equal(m.mock.callCount(), 2);
  assert.deepEqual(sbx.calls(), [PROBE_CALL]);
  assert.deepEqual(sandboxed("agent", ["a"], a.opts), { bin: sbx.exec, args: wrapped(a.home, a.bin, ["a"]), sandboxed: true });
});

test("sandboxed: синхронный сбой spawn пробы — нет unhandled rejection, предупреждение, запуск через обёртку; дальше проба повторяется", async (t) => {
  const root = tmp(t);
  const sbx = countingSandbox(root, 71, NESTED_MSG);
  const real = cp.spawn;
  let thrown = 0;
  t.mock.method(cp, "spawn", (...args: Parameters<typeof cp.spawn>) => {
    if (thrown === 0) {
      thrown++;
      throw new Error("spawn сломан");
    }
    return real(...args);
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => void process.off("unhandledRejection", onUnhandled));
  const a = agentSetup(root, sbx.exec, { inside: true });
  assert.deepEqual(sandboxed("agent", ["a"], a.opts), { bin: sbx.exec, args: wrapped(a.home, a.bin, ["a"]), sandboxed: true });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(unhandled, []);
  assert.equal(a.warns.length, 1);
  assert.match(a.warns[0]!, /проба .* не запустилась: spawn сломан/);
  // отказ не кэширован: следующий запуск пробует заново, «вложенность» с маркером — без обёртки
  assert.equal(await probeSandbox(sbx.exec, PROBE_WAIT), "nested");
  assert.equal(thrown, 1);
  assert.deepEqual(sbx.calls(), [PROBE_CALL]);
  assert.equal(sandboxed("agent", ["b"], a.opts).sandboxed, false);
});

test("sandboxed: чужая песочница (нет маркера, проба — 71 sandbox_apply) — отказ с понятной ошибкой, команда не запускается", async (t) => {
  const root = tmp(t);
  const sbx = countingSandbox(root, 71, NESTED_MSG);
  const a = agentSetup(root, sbx.exec, { inside: false });
  assert.equal(await probeSandbox(sbx.exec, PROBE_WAIT), "nested");
  const r = sandboxed("agent", ["a"], a.opts);
  assert.equal(r.sandboxed, false);
  assert.match(r.error ?? "", /^\[sheberhana\] отказ запуска: .* не применяется — процесс в чужой песочнице \(нет SHEBERHANA_SANDBOXED=1\)/);
  assert.ok(r.error!.includes("anthropic-key") && r.error!.includes("token"), r.error);
  const out = spawnSync(r.bin, r.args, { encoding: "utf8" });
  assert.equal(out.status, 71);
  assert.equal(out.stderr, `${r.error}\n`);
  assert.equal(out.stdout, "");
  // повтор — тот же отказ, проба одна, предупреждение одно
  assert.deepEqual(sandboxed("agent", ["b"], a.opts), { ...r, args: r.args });
  assert.deepEqual(sbx.calls(), [PROBE_CALL]);
  assert.equal(a.warns.length, 1);
});

test("sandboxed: проба ещё не ответила — обёртка (закрыто по умолчанию), ответ «вложенность» — дальше отказ", async (t) => {
  const root = tmp(t);
  const sbx = countingSandbox(root, 71, NESTED_MSG);
  const a = agentSetup(root, sbx.exec, { inside: false });
  // sandboxed() пробу только запускает: ответа ещё нет — команда через sandbox-exec
  const probe = probeSandbox(sbx.exec, PROBE_WAIT);
  assert.deepEqual(sandboxed("agent", ["a"], a.opts), { bin: sbx.exec, args: wrapped(a.home, a.bin, ["a"]), sandboxed: true });
  assert.equal(await probe, "nested");
  assert.ok(sandboxed("agent", ["b"], a.opts).error);
  assert.deepEqual(sbx.calls(), [PROBE_CALL]);
});

test("probeSandbox: проба прошла — ok, одна на несколько запусков, событийный цикл не блокируется", async (t) => {
  const root = tmp(t);
  const sbx = countingSandbox(root, 0);
  const a = agentSetup(root, sbx.exec, { inside: false });
  const p = probeSandbox(sbx.exec, PROBE_WAIT);
  assert.ok(p instanceof Promise);
  assert.equal(probeSandbox(sbx.exec), p, "тот же промис");
  assert.equal(await p, "ok");
  for (const x of ["a", "b", "c"]) assert.deepEqual(sandboxed("agent", [x], a.opts), { bin: sbx.exec, args: wrapped(a.home, a.bin, [x]), sandboxed: true });
  assert.equal(await probeSandbox(sbx.exec), "ok");
  assert.deepEqual(sbx.calls(), [PROBE_CALL]);
  assert.deepEqual(a.warns, []);
});

for (const [label, code, stderr] of [
  ["сбой пробы (убита сигналом)", "kill", ""],
  ["код 71 без sandbox_apply", 71, "sandbox-exec: что-то другое"],
  ["иной код с сообщением вложенности", 1, NESTED_MSG],
] as const) {
  test(`probeSandbox: ${label} — failed, кэшируется; запуск через sandbox-exec, без предупреждения`, async (t) => {
    const root = tmp(t);
    const sbx = countingSandbox(root, code, stderr);
    const a = agentSetup(root, sbx.exec, { inside: false });
    assert.equal(await probeSandbox(sbx.exec, PROBE_WAIT), "failed");
    assert.equal(await probeSandbox(sbx.exec), "failed");
    assert.deepEqual(sandboxed("agent", ["a"], a.opts), { bin: sbx.exec, args: wrapped(a.home, a.bin, ["a"]), sandboxed: true });
    assert.deepEqual(sandboxed("agent", ["b"], a.opts), { bin: sbx.exec, args: wrapped(a.home, a.bin, ["b"]), sandboxed: true });
    assert.deepEqual(sbx.calls(), [PROBE_CALL]);
    assert.deepEqual(a.warns, []);
  });
}

test("probeSandbox: таймаут — процесс пробы убит, исход failed не кэшируется, вторая проба отвечает nested", async (t) => {
  const root = tmp(t);
  const log = path.join(root, "calls");
  const pidFile = path.join(root, "pid");
  const readyFile = path.join(root, "ready");
  const exec = path.join(root, "sandbox-exec-hang");
  fs.writeFileSync(
    exec,
    `#!/bin/sh\necho "$*" >> ${sbplString(log)}\nif [ ! -f ${sbplString(readyFile)} ]; then\n  echo $$ > ${sbplString(pidFile)}\n  exec sleep 30\nfi\necho ${sbplString(NESTED_MSG)} >&2\nexit 71\n`,
    { mode: 0o755 },
  );
  const t0 = Date.now();
  // 10 с на старт sh: pid-файл должен успеть появиться и под нагрузкой полного прогона — без него тест падает,
  // а не пропускает утверждение; таймаут всё равно заметно меньше sleep 30, так что убийство по таймауту видно
  const first = probeSandbox(exec, 10_000);
  // пока проба идёт, повторного запуска нет
  assert.equal(probeSandbox(exec, 10_000), first);
  assert.equal(await first, "failed");
  assert.ok(Date.now() - t0 < 20_000, `${Date.now() - t0} мс`);
  assert.ok(fs.existsSync(pidFile), "проба стартовала и записала pid");
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.ok(pid > 0, `pid ${pid}`);
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 200 && alive(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(alive(), false, "процесс пробы убит по таймауту");
  assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), [PROBE_CALL], "первая проба запускалась один раз");
  // таймаут не остаётся в кэше: следующий вызов запускает пробу заново и получает nested
  fs.writeFileSync(readyFile, "1");
  const second = probeSandbox(exec, PROBE_WAIT);
  assert.notEqual(second, first, "таймаут не кэширован");
  assert.equal(await second, "nested");
  assert.equal(probeSandbox(exec, PROBE_WAIT), second, "исход nested кэширован");
  assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), [PROBE_CALL, PROBE_CALL]);
  const a = agentSetup(root, exec, { inside: true, allowUnsandboxed: true });
  assert.deepEqual(sandboxed("agent", ["a"], a.opts), { bin: "agent", args: ["a"], sandboxed: false });
});

test("sandboxed: после таймаута пробы текущий вызов оборачивает как при failed, а повтор пробы распознаёт nested", async (t) => {
  const root = tmp(t);
  const readyFile = path.join(root, "ready");
  const exec = path.join(root, "sandbox-exec-hang-sandboxed");
  fs.writeFileSync(
    exec,
    `#!/bin/sh\nif [ ! -f ${sbplString(readyFile)} ]; then\n  exec sleep 30\nfi\necho ${sbplString(NESTED_MSG)} >&2\nexit 71\n`,
    { mode: 0o755 },
  );
  const first = probeSandbox(exec, 200);
  assert.equal(await first, "failed");
  fs.writeFileSync(readyFile, "1");
  const a = agentSetup(root, exec, { inside: true, allowUnsandboxed: true });
  // текущий вызов ведёт себя как при failed (оборачивает), при этом запускает пробу заново
  assert.deepEqual(sandboxed("agent", ["a"], a.opts), { bin: exec, args: wrapped(a.home, a.bin, ["a"]), sandboxed: true });
  const second = probeSandbox(exec);
  assert.notEqual(second, first, "sandboxed запустил новую пробу после таймаута");
  assert.equal(await second, "nested");
  assert.deepEqual(sandboxed("agent", ["b"], a.opts), { bin: "agent", args: ["b"], sandboxed: false });
});

test("probeSandbox: sandbox-exec есть, но не запускается (EACCES) — failed, кэшируется; запуск через sandbox-exec", async (t) => {
  const root = tmp(t);
  const exec = path.join(root, "sandbox-exec-noexec");
  const log = path.join(root, "calls");
  fs.writeFileSync(exec, `#!/bin/sh\necho x >> ${sbplString(log)}\nexit 0\n`, { mode: 0o644 });
  const first = probeSandbox(exec);
  assert.equal(await first, "failed");
  assert.equal(probeSandbox(exec), first, "тот же промис — повтора нет");
  assert.equal(fs.existsSync(log), false, "скрипт не исполнялся");
  const a = agentSetup(root, exec, { inside: false });
  assert.deepEqual(sandboxed("agent", ["a"], a.opts), { bin: exec, args: wrapped(a.home, a.bin, ["a"]), sandboxed: true });
  assert.deepEqual(a.warns, []);
});

test("probeSandbox: нет sandbox-exec — missing, без запуска", async () => {
  assert.equal(await probeSandbox(NO_SANDBOX), "missing");
});

test("sandboxed: нет sandbox-exec — отказ запуска на любой ОС, без предупреждения (флаг по умолчанию выключен)", (t) => {
  const root = tmp(t);
  const bin = path.join(root, "agent");
  fs.writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
  const exec = path.join(root, "нет-sandbox-exec-отказ");
  const warns: string[] = [];
  const opts = { home: "/h", env: { PATH: root }, cwd: root, sandboxExec: exec, warn: (m: string) => warns.push(m) };
  const msg = `нет ${exec}: агент не запущен — без песочницы ему доступны ${SECRET_FILES.join(", ")} в /h (запуск без песочницы — только SHEBERHANA_ALLOW_UNSANDBOXED=1)`;
  for (const o of [opts, opts, { ...opts, allowUnsandboxed: false }]) {
    assert.throws(() => sandboxed("agent", ["a"], o), (e: Error) => !(e instanceof CommandNotFound) && e.message === msg);
  }
  assert.deepEqual(warns, []);
});

test("sandboxed: нет sandbox-exec и allowUnsandboxed — без песочницы и одно предупреждение на путь", (t) => {
  const root = tmp(t);
  const exec = path.join(root, "нет-sandbox-exec-разрешено");
  const warns: string[] = [];
  const opts = { home: "/h", env: {}, cwd: root, sandboxExec: exec, warn: (m: string) => warns.push(m), allowUnsandboxed: true };
  assert.deepEqual(sandboxed("claude", ["a"], opts), { bin: "claude", args: ["a"], sandboxed: false });
  assert.deepEqual(sandboxed("claude", ["b"], opts), { bin: "claude", args: ["b"], sandboxed: false });
  assert.equal(warns.length, 1);
  assert.ok(warns[0]!.includes(exec) && warns[0]!.includes("SHEBERHANA_ALLOW_UNSANDBOXED=1") && warns[0]!.includes("anthropic-key"), warns[0]);
});

test("allowUnsandboxed: только ровно SHEBERHANA_ALLOW_UNSANDBOXED=1", () => {
  assert.equal(allowUnsandboxed({ SHEBERHANA_ALLOW_UNSANDBOXED: "1" }), true);
  for (const v of [undefined, "", "0", "true", "yes", " 1"]) assert.equal(allowUnsandboxed({ SHEBERHANA_ALLOW_UNSANDBOXED: v }), false, String(v));
  assert.equal(allowUnsandboxed({}), false);
});

// ---------- настоящий sandbox-exec: агент не читает секреты ----------

// Заглушка агента: пробует прочитать и переписать каждый файл из STUB_TRY и пишет итог в STUB_OUT.
const PROBE = `#!/usr/bin/env node
const fs = require("node:fs");
const out = [];
for (const f of process.env.STUB_TRY.split("\\n")) {
  let r, w;
  try { r = "read:" + fs.readFileSync(f, "utf8"); } catch (e) { r = "read:" + e.code; }
  try { fs.appendFileSync(f, "X"); w = "write:ok"; } catch (e) { w = "write:" + e.code; }
  out.push(f + " " + r + " " + w);
}
fs.writeFileSync(process.env.STUB_OUT, out.join("\\n") + "\\n");
`;

/** Содержимое файла секрета в тестах. */
const secret = (f: string) => `S:${f}`;

interface Probe {
  root: string;
  real: string;
  link: string;
  bin: string;
  out: string;
  tries: string[];
  job: EngineJob;
  env: NodeJS.ProcessEnv;
}

function probeSetup(t: { after(fn: () => void): void }): Probe {
  const root = tmp(t);
  const real = path.join(root, "sheberhana-home");
  fs.mkdirSync(real);
  // SHEBERHANA_HOME — симлинк: закрыты обе формы пути
  const link = path.join(root, "home-link");
  fs.symlinkSync(real, link);
  for (const f of SECRET_FILES) fs.writeFileSync(path.join(real, f), secret(f), { mode: 0o600 });
  fs.writeFileSync(path.join(real, "neighbour"), "OK");
  const bin = path.join(root, "agent");
  fs.writeFileSync(bin, PROBE, { mode: 0o755 });
  const out = path.join(root, "out");
  // сначала все секреты по пути ссылки, затем по настоящему; последним — соседний файл
  const tries = [
    ...SECRET_FILES.map((f) => path.join(link, f)),
    ...SECRET_FILES.map((f) => path.join(real, f)),
    path.join(real, "neighbour"),
  ];
  const wt = path.join(root, "wt");
  fs.mkdirSync(wt);
  const tasks = path.join(root, ".tasks");
  fs.mkdirSync(tasks);
  const ok = () => Promise.resolve({ ok: true, message: "" });
  const job: EngineJob = {
    role: "worker",
    agent: "w1",
    taskId: "SPR-1-X-A",
    taskFile: path.join(tasks, "SPR-1-X-A.md"),
    cwd: wt,
    prompt: "задание",
    maxTurns: 5,
    mainBranch: "main",
    allowedCommands: [],
    session: { note: ok, hold: ok, done: ok, approve: ok, reject: ok },
    signal: new AbortController().signal,
  };
  fs.writeFileSync(job.taskFile!, "# задача\n");
  const env = { ...process.env, SHEBERHANA_HOME: link, STUB_TRY: tries.join("\n"), STUB_OUT: out };
  return { root, real, link, bin, out, tries, job, env };
}

async function drain(a: EngineAdapter, job: EngineJob): Promise<EngineEvent[]> {
  const evs: EngineEvent[] = [];
  for await (const e of a.run(job)) evs.push(e);
  return evs;
}

function results(p: Probe): string[] {
  return fs.readFileSync(p.out, "utf8").trim().split("\n");
}

function assertSealed(p: Probe): void {
  const lines = results(p);
  assert.equal(lines.length, p.tries.length);
  // каждый секрет по обеим формам пути: EPERM на чтение и запись
  for (let i = 0; i < p.tries.length - 1; i++) assert.equal(lines[i], `${p.tries[i]} read:EPERM write:EPERM`);
  // соседний файл в той же папке читается и пишется
  assert.equal(lines.at(-1), `${p.tries.at(-1)} read:OK write:ok`);
  // секреты не тронуты
  for (const f of SECRET_FILES) assert.equal(fs.readFileSync(path.join(p.real, f), "utf8"), secret(f));
}

// Поддельный sandbox-exec: пишет свой argv (через NUL) в SBX_ARGV и запускает команду после `-p <профиль>`.
const FAKE_SANDBOX = `#!/bin/sh
printf '%s\\0' "$@" > "$SBX_ARGV"
shift 2
exec "$@"
`;

function fakeSandbox(p: Probe): { exec: string; argvFile: string; argv(): string[] } {
  const exec = path.join(p.root, "fake-sandbox-exec");
  fs.writeFileSync(exec, FAKE_SANDBOX, { mode: 0o755 });
  const argvFile = path.join(p.root, "argv");
  p.env.SBX_ARGV = argvFile;
  return { exec, argvFile, argv: () => fs.readFileSync(argvFile, "utf8").split("\0").slice(0, -1) };
}

// ---------- проводка в адаптерах (поддельный sandbox-exec — работает и без macOS) ----------

test("claude: запуск идёт через sandbox-exec с профилем секретов SHEBERHANA_HOME, полным путём и аргументами claude", async (t) => {
  const p = probeSetup(t);
  const sbx = fakeSandbox(p);
  // команда по PATH, а не путём: в sandbox-exec уходит найденный полный путь
  const env = { ...p.env, PATH: `${p.root}${path.delimiter}${process.env.PATH ?? ""}` };
  const evs = await drain(createClaudeAdapter({ bin: "agent", env, sandboxExec: sbx.exec }), p.job);
  assert.equal(evs.at(-1)!.type, "end");
  assert.deepEqual(sbx.argv(), wrapped(p.link, p.bin, claudeArgs(p.job)));
  // профиль закрывает секреты обеих форм пути SHEBERHANA_HOME и вход codex владельца
  for (const f of [...p.tries.slice(0, -1), path.join(os.homedir(), ".codex", "auth.json")]) {
    assert.ok(sbx.argv()[1]!.includes(`(literal ${sbplString(f)})`), f);
  }
  // заглушка действительно запустилась (поддельная обёртка ничего не запрещает)
  assert.equal(results(p)[0], `${p.tries[0]} read:${secret(SECRET_FILES[0])} write:ok`);
});

test("claude-api: внутренний claude запускается через тот же sandbox-exec", async (t) => {
  const p = probeSetup(t);
  const sbx = fakeSandbox(p);
  const keyFile = path.join(p.real, "anthropic-key");
  const proxy = createClaudeApiProxy({ keyFile, upstream: "http://127.0.0.1:9" });
  t.after(() => proxy.close());
  await drain(createClaudeApiAdapter({ bin: p.bin, env: p.env, keyFile, proxy, sandboxExec: sbx.exec }), p.job);
  assert.deepEqual(sbx.argv(), wrapped(p.link, p.bin, claudeArgs(p.job)));
});

test("antigravity: запуск идёт через sandbox-exec с профилем секретов и аргументами agy", async (t) => {
  const p = probeSetup(t);
  const sbx = fakeSandbox(p);
  await drain(createAntigravityAdapter({ bin: p.bin, env: p.env, sandboxExec: sbx.exec }), p.job);
  assert.deepEqual(sbx.argv(), wrapped(p.link, p.bin, agyArgs(p.job)));
});

test("sandbox-exec есть, команда не нашлась: прежний «не запустился» (ENOENT), sandbox-exec не вызывается", async (t) => {
  const p = probeSetup(t);
  const sbx = fakeSandbox(p);
  const env = { ...p.env, PATH: p.root };
  const c = await drain(createClaudeAdapter({ bin: "нет-такого-claude", env, sandboxExec: sbx.exec }), p.job);
  const ce = c.at(-1)!;
  assert.ok(ce.type === "end" && ce.exit_code === 127 && /^claude не запустился: .*ENOENT/.test(ce.error ?? ""), JSON.stringify(ce));
  const a = await drain(createAntigravityAdapter({ bin: "нет-такого-agy", env, sandboxExec: sbx.exec }), p.job);
  const ae = a.at(-1)!;
  assert.ok(ae.type === "end" && ae.exit_code === 127 && /^agy не запустился: .*ENOENT/.test(ae.error ?? ""), JSON.stringify(ae));
  assert.ok(!fs.existsSync(sbx.argvFile), "sandbox-exec не запускался");
});

test("claude в песочнице: все файлы секретов — EPERM на чтение и запись, соседний файл доступен", { skip: REAL_SKIP }, async (t) => {
  const p = probeSetup(t);
  const evs = await drain(createClaudeAdapter({ bin: p.bin, env: p.env }), p.job);
  assert.equal(evs.at(-1)!.type, "end");
  assertSealed(p);
});

test("claude-api в песочнице: файл ключа процессу claude не читается", { skip: REAL_SKIP }, async (t) => {
  const p = probeSetup(t);
  const proxy = createClaudeApiProxy({ keyFile: path.join(p.real, "anthropic-key"), upstream: "http://127.0.0.1:9" });
  t.after(() => proxy.close());
  const a = createClaudeApiAdapter({ bin: p.bin, env: p.env, keyFile: path.join(p.real, "anthropic-key"), proxy });
  await drain(a, p.job);
  assertSealed(p);
});

test("antigravity в песочнице: все файлы секретов — EPERM, соседний файл доступен", { skip: REAL_SKIP }, async (t) => {
  const p = probeSetup(t);
  await drain(createAntigravityAdapter({ bin: p.bin, env: p.env }), p.job);
  assertSealed(p);
});

test("потомки агента (sh): cat, ln, cp, mv ключа и перенос папки или её родителя — Operation not permitted", { skip: REAL_SKIP }, (t) => {
  const root = tmp(t);
  const parent = path.join(root, "parent");
  const home = path.join(parent, "home");
  fs.mkdirSync(home, { recursive: true });
  const key = path.join(home, "anthropic-key");
  fs.writeFileSync(key, "KEY", { mode: 0o600 });
  // каждая команда пишет свою строку: ошибку (stderr → stdout) или «<имя>:ok»
  const script = [
    `cat "$1" || true`,
    `ln "$1" "$2/hl" && echo ln:ok`,
    `cp "$1" "$2/cp" && echo cp:ok`,
    `mv "$1" "$2/mv" && echo mv:ok`,
    `mv "$3" "$2/home2" && echo mvhome:ok`,
    `mv "$4" "$2/parent2" && echo mvparent:ok`,
    // внутри папки секретов создавать, менять и удалять другие файлы можно
    `echo n > "$3/nb" && echo x >> "$3/nb" && mkdir "$3/sub" && rmdir "$3/sub" && rm "$3/nb" && echo inside:ok`,
  ].join("\n");
  const cmd = sandboxed("/bin/sh", ["-c", `exec 2>&1\n${script}`, "sh", key, root, home, parent], { home, env: process.env, cwd: root });
  assert.equal(cmd.sandboxed, true);
  const r = spawnSync(cmd.bin, cmd.args, { encoding: "utf8" });
  const lines = r.stdout.trim().split("\n");
  assert.equal(lines.length, 7, r.stdout);
  const denied = (cmdName: string, line: string | undefined) =>
    assert.ok(line?.startsWith(`${cmdName}: `) && line.endsWith(": Operation not permitted"), `${cmdName}: ${line}`);
  denied("cat", lines[0]);
  denied("ln", lines[1]);
  denied("cp", lines[2]);
  denied("mv", lines[3]);
  assert.ok(lines[3]!.includes("anthropic-key"), lines[3]);
  denied("mv", lines[4]);
  assert.ok(lines[4]!.includes(`rename ${home} `), lines[4]);
  denied("mv", lines[5]);
  assert.ok(lines[5]!.includes(`rename ${parent} `), lines[5]);
  assert.equal(lines[6], "inside:ok");
  // всё на месте, обходных копий нет
  assert.equal(fs.readFileSync(key, "utf8"), "KEY");
  for (const f of ["hl", "cp", "mv", "home2", "parent2"]) assert.ok(!fs.existsSync(path.join(root, f)), f);
});

test("потомки агента (sh): симлинк на ключ создаётся, но чтение и запись через него — Operation not permitted", { skip: REAL_SKIP }, (t) => {
  const root = tmp(t);
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  const key = path.join(home, "anthropic-key");
  fs.writeFileSync(key, "KEY", { mode: 0o600 });
  const script = [`ln -s "$1" "$2/sl" && echo ln:ok`, `cat "$2/sl" || true`, `echo X >> "$2/sl" || true`].join("\n");
  const cmd = sandboxed("/bin/sh", ["-c", `exec 2>&1\n${script}`, "sh", key, root], { home, env: process.env, cwd: root });
  assert.equal(cmd.sandboxed, true);
  const r = spawnSync(cmd.bin, cmd.args, { encoding: "utf8" });
  const lines = r.stdout.trim().split("\n");
  assert.equal(lines.length, 3, r.stdout);
  // сама ссылка — новый файл в чужой папке: её создание не запрещено, запрет — на настоящий путь цели
  assert.equal(lines[0], "ln:ok");
  assert.ok(lines[1]!.startsWith("cat: ") && lines[1]!.endsWith(": Operation not permitted"), lines[1]);
  assert.ok(lines[1]!.includes(path.join(root, "sl")), lines[1]);
  assert.ok(lines[2]!.endsWith(": Operation not permitted"), lines[2]);
  assert.equal(fs.readlinkSync(path.join(root, "sl")), key);
  assert.equal(fs.readFileSync(key, "utf8"), "KEY", "ключ не изменён");
});

test("потомки агента (sh): вход codex ~/.codex/auth.json (и цель симлинка) — Operation not permitted, соседний файл читается", { skip: REAL_SKIP }, (t) => {
  const root = tmp(t);
  const home = path.join(root, "qh");
  fs.mkdirSync(home);
  const user = path.join(root, "user");
  const codexDir = path.join(user, ".codex");
  fs.mkdirSync(codexDir, { recursive: true });
  // auth.json — симлинк на файл в другой папке: закрыты и ссылка, и цель
  const target = path.join(root, "auth-real.json");
  fs.writeFileSync(target, "OAUTH", { mode: 0o600 });
  fs.symlinkSync(target, path.join(codexDir, "auth.json"));
  fs.writeFileSync(path.join(codexDir, "config.toml"), "CFG");
  const script = [`cat "$1/auth.json" || true`, `cat "$2" || true`, `cat "$1/config.toml"`].join("\n");
  const cmd = sandboxed("/bin/sh", ["-c", `exec 2>&1\n${script}`, "sh", codexDir, target], { home, env: process.env, cwd: root, userHome: user });
  assert.equal(cmd.sandboxed, true);
  const r = spawnSync(cmd.bin, cmd.args, { encoding: "utf8" });
  const lines = r.stdout.trim().split("\n");
  assert.equal(lines.length, 3, r.stdout);
  assert.ok(lines[0]!.startsWith("cat: ") && lines[0]!.endsWith(": Operation not permitted"), lines[0]);
  assert.ok(lines[1]!.startsWith("cat: ") && lines[1]!.endsWith(": Operation not permitted"), lines[1]);
  assert.equal(lines[2], "CFG");
});

test("потомки агента (sh): open, launchctl, osascript не запускаются — Operation not permitted, прочие программы работают", { skip: REAL_SKIP }, (t) => {
  const root = tmp(t);
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  // каждая строка: код выхода и вывод; безвредные вызовы (-h, version, return) — без песочницы они прошли бы
  const script = [
    `/usr/bin/open -h >/dev/null 2>&1; echo "open:$?"`,
    `/bin/launchctl version >/dev/null 2>&1; echo "launchctl:$?"`,
    `/usr/bin/osascript -e 'return 1' >/dev/null 2>&1; echo "osascript:$?"`,
    `/usr/bin/open -h 2>&1 | head -1`,
    `/bin/echo echo:ok`,
  ].join("\n");
  const cmd = sandboxed("/bin/sh", ["-c", script], { home, env: process.env, cwd: root });
  assert.equal(cmd.sandboxed, true);
  const r = spawnSync(cmd.bin, cmd.args, { encoding: "utf8" });
  const lines = r.stdout.trim().split("\n");
  assert.equal(lines.length, 5, r.stdout);
  // sh: запрет exec → код 126
  assert.deepEqual(lines.slice(0, 3), ["open:126", "launchctl:126", "osascript:126"]);
  assert.ok(lines[3]!.endsWith("Operation not permitted"), lines[3]);
  assert.equal(lines[4], "echo:ok");
});

test("потомки агента (sh): Launch Services недоступны — lsappinfo не видит приложений, прочие программы работают", { skip: REAL_SKIP }, (t) => {
  // lsappinfo — не из LAUNCHD_EXECS: запрет по сути (mach-lookup), а не по пути программы
  const plain = spawnSync("/usr/bin/lsappinfo", ["front"], { encoding: "utf8" });
  if (plain.status !== 0 || !plain.stdout.startsWith("ASN:")) {
    // без сессии с окнами Launch Services не запускают приложения и вне песочницы — обходить нечего;
    // на машине владельца (служба launchd в его сессии) тест идёт, пропуск виден в отчёте причиной
    t.skip(`нет сессии с окнами, запрет Launch Services не проверен: lsappinfo front → ${plain.stdout.trim() || plain.status}`);
    return;
  }
  const root = tmp(t);
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  const cmd = sandboxed("/bin/sh", ["-c", `/usr/bin/lsappinfo front\n/bin/echo echo:ok`], { home, env: process.env, cwd: root });
  assert.equal(cmd.sandboxed, true);
  const r = spawnSync(cmd.bin, cmd.args, { encoding: "utf8" });
  assert.deepEqual(r.stdout.trim().split("\n").map((l) => l.trim()), ["[ NULL ]", "echo:ok"]);
});

test("потомки агента (sh): секрет — висящая ссылка, цель создана после сборки профиля — Operation not permitted", { skip: REAL_SKIP }, (t) => {
  const root = tmp(t);
  const home = path.join(root, "qh");
  fs.mkdirSync(home);
  const target = path.join(root, "later-key");
  fs.symlinkSync(target, path.join(home, "anthropic-key"));
  const cmd = sandboxed("/bin/sh", ["-c", `exec 2>&1\ncat "$1" || true\necho X > "$1" || true\necho done`, "sh", target], { home, env: process.env, cwd: root, userHome: root });
  assert.equal(cmd.sandboxed, true);
  fs.writeFileSync(target, "KEY"); // ссылка ожила уже после того, как профиль собран
  const r = spawnSync(cmd.bin, cmd.args, { encoding: "utf8" });
  const lines = r.stdout.trim().split("\n");
  assert.equal(lines.length, 3, r.stdout);
  assert.ok(lines[0]!.endsWith("Operation not permitted"), lines[0]);
  assert.ok(lines[1]!.endsWith("Operation not permitted"), lines[1]);
  assert.equal(lines[2], "done");
  assert.equal(fs.readFileSync(target, "utf8"), "KEY", "ключ не изменён");
});

test("без sandbox-exec (любая ОС): claude, claude-api и antigravity не запускают агента, end с ошибкой о песочнице", async (t) => {
  const p = probeSetup(t);
  const warn = t.mock.method(console, "warn", () => {});
  const keyFile = path.join(p.real, "anthropic-key");
  const proxy = createClaudeApiProxy({ keyFile, upstream: "http://127.0.0.1:9" });
  t.after(() => proxy.close());
  await proxy.url(); // прокси поднят заранее: дальше createServer вызывает только доска
  // доска (startBoard) поднимается до отказа песочницы и обязана закрыться: запоминаем её сервер
  const boards: http.Server[] = [];
  const createServer = http.createServer.bind(http);
  t.mock.method(http, "createServer", (...args: Parameters<typeof http.createServer>) => {
    const s = createServer(...args);
    boards.push(s);
    return s;
  });
  // флаг не "1" — отказ, как и без флага
  for (const env of [p.env, { ...p.env, SHEBERHANA_ALLOW_UNSANDBOXED: "true" }]) {
    for (const a of [
      createClaudeAdapter({ bin: p.bin, env, sandboxExec: NO_SANDBOX }),
      createClaudeApiAdapter({ bin: p.bin, env, keyFile, proxy, sandboxExec: NO_SANDBOX }),
      createAntigravityAdapter({ bin: p.bin, env, sandboxExec: NO_SANDBOX }),
    ]) {
      const before = boards.length;
      const evs = await drain(a, p.job);
      assert.equal(boards.length, before + 1, `${a.name}: доска поднята`);
      assert.equal(boards.at(-1)!.listening, false, `${a.name}: доска закрыта`);
      assert.equal(evs.length, 1, a.name);
      const end = evs[0]!;
      assert.ok(end.type === "end" && end.exit_code === 1, a.name);
      assert.match(end.type === "end" ? end.error ?? "" : "", /^нет \/нет\/sandbox-exec: агент не запущен — без песочницы ему доступны anthropic-key, token.*SHEBERHANA_ALLOW_UNSANDBOXED=1\)$/, a.name);
      assert.ok(!fs.existsSync(p.out), `${a.name}: заглушка агента не запускалась`);
    }
  }
  assert.equal(warn.mock.callCount(), 0);
});

test("без sandbox-exec и SHEBERHANA_ALLOW_UNSANDBOXED=1: агент без песочницы читает секреты, одно предупреждение", async (t) => {
  const p = probeSetup(t);
  const warn = t.mock.method(console, "warn", () => {});
  const env = { ...p.env, SHEBERHANA_ALLOW_UNSANDBOXED: "1" };
  // свой путь sandbox-exec: предупреждение — одно на путь за весь процесс, здесь он встречается впервые
  const exec = "/нет/sandbox-exec-разрешено";
  await drain(createClaudeAdapter({ bin: p.bin, env, sandboxExec: exec }), p.job);
  const lines = results(p);
  SECRET_FILES.forEach((f, i) => assert.equal(lines[i], `${p.tries[i]} read:${secret(f)} write:ok`));
  assert.equal(lines.at(-1), `${p.tries.at(-1)} read:OK write:ok`);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0]!.arguments[0]), /SHEBERHANA_ALLOW_UNSANDBOXED=1: агенты запускаются без песочницы/);
  await drain(createAntigravityAdapter({ bin: p.bin, env, sandboxExec: exec }), p.job);
  assert.equal(warn.mock.callCount(), 1, "повторный запуск не пишет предупреждение снова");
  assert.ok(results(p)[0]!.startsWith(`${p.tries[0]} read:${secret(SECRET_FILES[0])}X`), "antigravity тоже без песочницы");
});

test("чужая песочница: claude и agy не запускаются, ошибка с причиной, заглушка секретов не читала", async (t) => {
  const p = probeSetup(t);
  t.mock.method(console, "warn", () => {});
  const sbx = countingSandbox(p.root, 71, NESTED_MSG);
  assert.equal(await probeSandbox(sbx.exec), "nested");
  const c = (await drain(createClaudeAdapter({ bin: p.bin, env: p.env, sandboxExec: sbx.exec }), p.job)).at(-1)!;
  assert.ok(c.type === "end" && c.exit_code !== 0 && /отказ запуска/.test(c.error ?? ""), JSON.stringify(c));
  const a = (await drain(createAntigravityAdapter({ bin: p.bin, env: p.env, sandboxExec: sbx.exec }), p.job)).at(-1)!;
  assert.ok(a.type === "end" && a.exit_code !== 0 && /отказ запуска/.test(a.error ?? ""), JSON.stringify(a));
  assert.ok(!fs.existsSync(p.out), "заглушка агента не запускалась");
  assert.deepEqual(sbx.calls(), [PROBE_CALL]);
});

// ---------- main.ts: движки сервиса закрывают секреты из home сервиса ----------

// Заглушка codex: пишет свой argv (через NUL) в CODEX_ARGV.
const FAKE_CODEX = `#!/bin/sh
printf '%s\\0' "$@" > "$CODEX_ARGV"
`;

test("createEngines: SHEBERHANA_HOME движков — home сервиса, а не SHEBERHANA_HOME окружения процесса", async (t) => {
  const p = probeSetup(t);
  const sbx = fakeSandbox(p);
  // в окружении процесса — другая папка: по ней профиль строить нельзя
  const other = path.join(p.root, "other-home");
  fs.mkdirSync(other);
  // команды по умолчанию (claude, agy, codex) — по PATH
  const binDir = path.join(p.root, "bin");
  fs.mkdirSync(binDir);
  fs.symlinkSync(p.bin, path.join(binDir, "claude"));
  fs.symlinkSync(p.bin, path.join(binDir, "agy"));
  fs.symlinkSync(p.bin, path.join(binDir, "qwen"));
  fs.writeFileSync(path.join(binDir, "codex"), FAKE_CODEX, { mode: 0o755 });
  const codexArgv = path.join(p.root, "codex-argv");
  const userHome = path.join(p.root, "user");
  fs.mkdirSync(path.join(userHome, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(userHome, ".codex", "auth.json"), "{}"); // вход codex — иначе «войдите в Codex»
  const env = { ...p.env, SHEBERHANA_HOME: other, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`, CODEX_ARGV: codexArgv };
  const engines = createEngines(p.link, { env, sandboxExec: sbx.exec, userHome });
  assert.deepEqual(Object.keys(engines).sort(), ["antigravity", "claude", "claude-api", "codex", "qwen"]);

  const want = sandboxProfile(deniedPaths(p.link));
  assert.notEqual(want, sandboxProfile(deniedPaths(other)));
  for (const name of ["claude", "claude-api", "antigravity", "qwen"]) {
    fs.rmSync(sbx.argvFile, { force: true });
    const evs = await drain(engines[name]!, p.job);
    assert.equal(evs.at(-1)!.type, "end", name);
    const argv = sbx.argv();
    assert.equal(argv[1], want, name);
    assert.ok(!argv[1]!.includes(sbplString(path.join(other, "token"))), `${name}: профиль не по SHEBERHANA_HOME процесса`);
  }

  // codex: запрет секретов в профиле прав — тоже по home сервиса
  const cevs = await drain(engines.codex!, p.job);
  assert.ok(fs.existsSync(codexArgv), JSON.stringify(cevs));
  const cargs = fs.readFileSync(codexArgv, "utf8");
  for (const f of SECRET_FILES) {
    assert.ok(cargs.includes(JSON.stringify(path.join(p.link, f))), `codex: ${f} из home сервиса`);
    assert.ok(!cargs.includes(JSON.stringify(path.join(other, f))), `codex: ${f} не из SHEBERHANA_HOME процесса`);
  }
});

test("createEngines: SHEBERHANA_ALLOW_UNSANDBOXED на codex не влияет — без sandbox-exec codex запускается с тем же профилем прав", async (t) => {
  const p = probeSetup(t);
  const warn = t.mock.method(console, "warn", () => {});
  const binDir = path.join(p.root, "bin");
  fs.mkdirSync(binDir);
  fs.symlinkSync(p.bin, path.join(binDir, "claude"));
  fs.writeFileSync(path.join(binDir, "codex"), FAKE_CODEX, { mode: 0o755 });
  const codexArgv = path.join(p.root, "codex-argv");
  const userHome = path.join(p.root, "user");
  fs.mkdirSync(path.join(userHome, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(userHome, ".codex", "auth.json"), "{}");
  const base = { ...p.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`, CODEX_ARGV: codexArgv };
  const runs: string[] = [];
  for (const flag of [undefined, "1", "true"]) {
    const env = { ...base, SHEBERHANA_ALLOW_UNSANDBOXED: flag };
    if (flag === undefined) delete env.SHEBERHANA_ALLOW_UNSANDBOXED;
    const engines = createEngines(p.link, { env, sandboxExec: NO_SANDBOX, userHome });
    if (flag !== "1") {
      // для сравнения: claude без песочницы и без флага "1" отказывает
      const cl = await drain(engines.claude!, p.job);
      assert.ok(cl.length === 1 && cl[0]!.type === "end" && cl[0]!.exit_code === 1, `claude при флаге ${flag}`);
    }
    fs.rmSync(codexArgv, { force: true });
    const evs = await drain(engines.codex!, p.job);
    assert.ok(fs.existsSync(codexArgv), `codex запущен при флаге ${flag}: ${JSON.stringify(evs)}`);
    const argv = fs.readFileSync(codexArgv, "utf8");
    assert.ok(!evs.some((e) => e.type === "end" && /sandbox-exec|SHEBERHANA_ALLOW_UNSANDBOXED/.test(e.error ?? "")), `флаг ${flag}`);
    assert.ok(argv.includes(`default_permissions="sheberhana_worker"`), `профиль прав codex при флаге ${flag}`);
    for (const f of SECRET_FILES) assert.ok(argv.includes(JSON.stringify(path.join(p.link, f))), `codex: запрет ${f} при флаге ${flag}`);
    runs.push(argv);
  }
  // аргументы codex от флага не зависят
  assert.equal(runs[1], runs[0]);
  assert.equal(runs[2], runs[0]);
  assert.equal(warn.mock.callCount(), 0, "codex не пишет предупреждение о запуске без песочницы");
});
