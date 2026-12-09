import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCheck, trimOutput } from "../src/runner/check.ts";
import { deniedPaths, probeSandbox, SANDBOX_MARKER, sandboxProfile } from "../src/engines/sandbox.ts";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sheber-check-"));
}

test("true — ok", async () => {
  const r = await runCheck(tmp(), "true");
  assert.deepEqual(r, { ok: true, skipped: false, output: "" });
});

test("false — не ok, вывод сохраняется", async () => {
  const r = await runCheck(tmp(), "echo упало; exit 3");
  assert.equal(r.ok, false);
  assert.equal(r.skipped, false);
  assert.equal(r.output, "упало");
});

test("команда видит свою папку", async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "marker"), "");
  assert.equal((await runCheck(dir, "test -f marker")).ok, true);
});

test("пустая команда — skipped", async () => {
  assert.deepEqual(await runCheck(tmp(), ""), { ok: true, skipped: true, output: "" });
  assert.deepEqual(await runCheck(tmp(), "   "), { ok: true, skipped: true, output: "" });
});

test("SHEBERHANA_DIR и SHEBER_* не доходят до команды, opts.env доходит", async () => {
  process.env.SHEBERHANA_DIR = "/secret";
  process.env.SHEBER_FOO = "x";
  try {
    const r = await runCheck(tmp(), 'echo "[$SHEBERHANA_DIR][$SHEBER_FOO][$MINE]"', { env: { MINE: "ok" } });
    assert.equal(r.output, "[][][ok]");
  } finally {
    delete process.env.SHEBERHANA_DIR;
    delete process.env.SHEBER_FOO;
  }
});

test("trimOutput: прогресс, пустые строки, длинные строки, последние 30", () => {
  const raw = ["12:01 +3: тест", "", "   ", "x".repeat(500), "a\rb"].join("\n");
  assert.equal(trimOutput(raw), ["x".repeat(300), "a", "b"].join("\n"));
  const many = Array.from({ length: 100 }, (_, i) => `l${i}`).join("\n");
  const out = trimOutput(many).split("\n");
  assert.equal(out.length, 30);
  assert.equal(out[0], "l70");
  assert.equal(out[29], "l99");
  assert.equal(trimOutput(many, 5).split("\n").length, 5);
});

test("таймаут: потомков (sleep) не остаётся", async () => {
  const dir = tmp();
  const pidFile = path.join(dir, "pids");
  const t0 = Date.now();
  const r = await runCheck(dir, `sleep 30 & echo $! > pids; sleep 30`, { timeoutMs: 300 });
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(r.ok, false);
  assert.match(r.output, /проверка прервана: дольше/);
  const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
  await new Promise((res) => setTimeout(res, 100));
  assert.throws(() => process.kill(pid, 0));
});

/**
 * Тесты с настоящим sandbox-exec. При `sheber done` проверка сама идёт в песочнице, а вложенная не применяется —
 * тогда пропуск по фактической пробе; прогон — `npm test` вне песочницы. Без песочницы и с поддельной — не пропускаются.
 * Решение владельца 02.12.2026: настоящий sandbox-exec проверяется в npm test вне песочницы.
 * Пропуск только при missing (нет sandbox-exec) и nested (вложенная песочница); сбой пробы (failed) — тесты идут и падают.
 */
const REAL_PROBE = await probeSandbox();
const REAL_SKIP = REAL_PROBE === "missing"
  ? "нет /usr/bin/sandbox-exec"
  : REAL_PROBE === "nested"
    ? "вложенная песочница недоступна (проверка уже в песочнице)"
    : false;

/** SHEBERHANA_HOME с файлами секретов и соседним файлом; содержимое каждого — своё. */
function homeWithSecrets(): string {
  const home = tmp();
  fs.writeFileSync(path.join(home, "anthropic-key"), "SECRET-KEY");
  fs.writeFileSync(path.join(home, "token"), "SECRET-TOKEN");
  fs.writeFileSync(path.join(home, "neighbor"), "NEIGHBOR");
  return home;
}

test("песочница: команда проверки не читает anthropic-key и token, соседний файл читается", { skip: REAL_SKIP }, async () => {
  const home = homeWithSecrets();
  const key = await runCheck(tmp(), `cat "${home}/anthropic-key"`, { home });
  assert.equal(key.ok, false);
  assert.doesNotMatch(key.output, /SECRET/);
  assert.match(key.output, /Operation not permitted/);
  const token = await runCheck(tmp(), `cat "${home}/token"`, { home });
  assert.equal(token.ok, false);
  assert.doesNotMatch(token.output, /SECRET/);
  assert.match(token.output, /Operation not permitted/);
  // запись тоже запрещена: тест не подменит ключ
  const write = await runCheck(tmp(), `echo x > "${home}/token"`, { home });
  assert.equal(write.ok, false);
  assert.equal(fs.readFileSync(path.join(home, "token"), "utf8"), "SECRET-TOKEN");
  const neighbor = await runCheck(tmp(), `cat "${home}/neighbor"`, { home });
  assert.deepEqual(neighbor, { ok: true, skipped: false, output: "NEIGHBOR" });
});

test("песочница: потомки команды (node) тоже не читают ключ", { skip: REAL_SKIP }, async () => {
  const home = homeWithSecrets();
  const script = `try{process.stdout.write(require("fs").readFileSync(${JSON.stringify(path.join(home, "anthropic-key"))},"utf8"))}catch(e){console.log(e.code);process.exit(4)}`;
  const r = await runCheck(tmp(), `"${process.execPath}" -e '${script}'`, { home });
  assert.equal(r.ok, false);
  assert.equal(r.output, "EPERM");
});

test("песочница по умолчанию: home берётся из SHEBERHANA_HOME сервиса, хотя самой команде SHEBERHANA_HOME не передаётся", { skip: REAL_SKIP }, async () => {
  const home = homeWithSecrets();
  const prev = process.env.SHEBERHANA_HOME;
  process.env.SHEBERHANA_HOME = home;
  try {
    const r = await runCheck(tmp(), `echo "[$SHEBERHANA_HOME]"; cat "${home}/anthropic-key"`);
    assert.equal(r.ok, false);
    assert.doesNotMatch(r.output, /SECRET/);
    assert.match(r.output, /^\[\]\n/);
  } finally {
    if (prev === undefined) delete process.env.SHEBERHANA_HOME;
    else process.env.SHEBERHANA_HOME = prev;
  }
});

test("песочница: внутри проверки sandboxed() без allowUnsandboxed — отказ, с ним — без вложенной обёртки, запрет проверки наследуется", { skip: REAL_SKIP }, async () => {
  // маркер не доказывает, что внешняя песочница наша: снять вложенную обёртку — только явным разрешением сервиса
  const home = homeWithSecrets();
  const dir = tmp();
  const sandboxUrl = new URL("../src/engines/sandbox.ts", import.meta.url).href;
  fs.writeFileSync(
    path.join(dir, "probe.mjs"),
    `import { spawnSync } from "node:child_process";
import { probeSandbox, sandboxed } from ${JSON.stringify(sandboxUrl)};
const inner = ${JSON.stringify(path.join(tmp(), "inner-home"))};
// маркер обёртку снимает только вместе с ответом пробы «вложенный sandbox-exec не применяется» и allowUnsandboxed
const probe = await probeSandbox();
if (probe !== "nested") throw new Error("проба внутри проверки: " + probe);
const res = [];
for (const allowUnsandboxed of [false, true]) {
  const r = sandboxed("/bin/cat", [${JSON.stringify(path.join(home, "anthropic-key"))}], { home: inner, env: process.env, cwd: "/", warn: () => {}, allowUnsandboxed });
  const out = spawnSync(r.bin, r.args, { encoding: "utf8" });
  res.push({ marker: process.env.${SANDBOX_MARKER}, sandboxed: r.sandboxed, refused: Boolean(r.error), status: out.status, stdout: out.stdout, denied: /Operation not permitted/.test(out.stderr) });
}
console.log(JSON.stringify(res));
`,
  );
  // маркер SHEBERHANA_SANDBOXED=1 ставит обёртка проверки
  const r = await runCheck(dir, `"${process.execPath}" probe.mjs`, { home, sandboxInside: false });
  assert.equal(r.ok, true, r.output);
  assert.deepEqual(JSON.parse(r.output), [
    { marker: "1", sandboxed: false, refused: true, status: 71, stdout: "", denied: false },
    { marker: "1", sandboxed: false, refused: false, status: 1, stdout: "", denied: true },
  ]);
});

test("песочница: таймаут убивает команду и её потомков", { skip: REAL_SKIP }, async () => {
  const dir = tmp();
  const r = await runCheck(dir, `sleep 30 & echo $! > pids; sleep 30`, { timeoutMs: 500, home: homeWithSecrets() });
  assert.equal(r.ok, false);
  assert.match(r.output, /проверка прервана: дольше/);
  const pid = Number(fs.readFileSync(path.join(dir, "pids"), "utf8").trim());
  await new Promise((res) => setTimeout(res, 100));
  assert.throws(() => process.kill(pid, 0));
});

/** Поддельный sandbox-exec: пишет argv запуска (не пробы) в argv, пробы считает в probes, затем выполняет команду. */
function passSandbox(): { exec: string; argv(): string[] | null; probes(): number } {
  const root = tmp();
  const argvFile = path.join(root, "argv");
  const probes = path.join(root, "probes");
  const exec = path.join(root, "fake-sandbox-exec");
  fs.writeFileSync(
    exec,
    `#!/bin/sh\nif [ "$3" = /usr/bin/true ]; then echo p >> ${JSON.stringify(probes)}; else printf '%s\\0' "$@" > ${JSON.stringify(argvFile)}; fi\nshift 2\nexec "$@"\n`,
    { mode: 0o755 },
  );
  return {
    exec,
    argv: () => (fs.existsSync(argvFile) ? fs.readFileSync(argvFile, "utf8").split("\0").slice(0, -1) : null),
    probes: () => (fs.existsSync(probes) ? fs.readFileSync(probes, "utf8").trim().split("\n").length : 0),
  };
}

test("проводка (поддельный sandbox-exec): bash проверки идёт через sandbox-exec с профилем секретов home и маркером", async () => {
  const home = homeWithSecrets();
  const sbx = passSandbox();
  // прогреваем пробу с запасом: под нагрузкой дефолтный таймаут даёт failed и повтор — счётчик пробы был бы 2
  await probeSandbox(sbx.exec, 30_000);
  const cmd = `echo "через-обёртку[$${SANDBOX_MARKER}]"`;
  const r = await runCheck(tmp(), cmd, { home, sandboxExec: sbx.exec, sandboxInside: false });
  assert.deepEqual(r, { ok: true, skipped: false, output: "через-обёртку[1]" });
  const argv = sbx.argv() ?? [];
  assert.equal(argv.length, 7, argv.join(" | "));
  assert.deepEqual([argv[0], argv[1], argv[2], argv[3], argv[5], argv[6]], ["-p", sandboxProfile(deniedPaths(home)), "/usr/bin/env", `${SANDBOX_MARKER}=1`, "-c", cmd]);
  assert.match(argv[4] as string, /^\/.*\/bash$/);
  // проба одна на несколько проверок
  assert.equal((await runCheck(tmp(), "true", { home, sandboxExec: sbx.exec, sandboxInside: false })).ok, true);
  assert.equal(sbx.probes(), 1);
});

/** Поддельный sandbox-exec «уже в песочнице»: проба — 71 с sandbox_apply; иной запуск пишет argv и выполняет команду. */
function nestedSandbox(): { exec: string; argv(): string[] | null } {
  const root = tmp();
  const argvFile = path.join(root, "argv");
  const exec = path.join(root, "nested-sandbox-exec");
  fs.writeFileSync(
    exec,
    `#!/bin/sh\nif [ "$3" = /usr/bin/true ]; then echo "sandbox-exec: sandbox_apply: Operation not permitted" >&2; exit 71; fi\nprintf '%s\\0' "$@" > ${JSON.stringify(argvFile)}\nshift 2\nexec "$@"\n`,
    { mode: 0o755 },
  );
  return { exec, argv: () => (fs.existsSync(argvFile) ? fs.readFileSync(argvFile, "utf8").split("\0").slice(0, -1) : null) };
}

test("маркер SHEBERHANA_SANDBOXED=1 у сервиса (по умолчанию из окружения) и проба «вложенность»: без allowUnsandboxed — отказ, с ним — без вложенной обёртки", async (t) => {
  const prev = process.env[SANDBOX_MARKER];
  const prevAllow = process.env.SHEBERHANA_ALLOW_UNSANDBOXED;
  t.after(() => {
    if (prev === undefined) delete process.env[SANDBOX_MARKER];
    else process.env[SANDBOX_MARKER] = prev;
    if (prevAllow === undefined) delete process.env.SHEBERHANA_ALLOW_UNSANDBOXED;
    else process.env.SHEBERHANA_ALLOW_UNSANDBOXED = prevAllow;
  });
  delete process.env.SHEBERHANA_ALLOW_UNSANDBOXED;
  const home = homeWithSecrets();
  const inside = nestedSandbox();
  // прогреваем пробу с запасом на спавн под нагрузкой полного прогона: runCheck ждёт её с дефолтным таймаутом,
  // который под нагрузкой даёт failed; проверяются отказ и снятие обёртки по разрешению, а не тайминг пробы
  await probeSandbox(inside.exec, 30_000);
  process.env[SANDBOX_MARKER] = "1";
  const orig = console.warn;
  console.warn = () => {};
  try {
    // маркер не доказывает, что внешняя песочница наша: без разрешения сервиса — отказ, команда не запускается
    const dir = tmp();
    for (const opts of [{}, { allowUnsandboxed: false }]) {
      const refused = await runCheck(dir, `cat "${home}/anthropic-key"; touch ran`, { home, sandboxExec: inside.exec, ...opts });
      assert.equal(refused.ok, false);
      assert.doesNotMatch(refused.output, /SECRET/);
      assert.match(refused.output, /отказ запуска: .* не применяется — процесс уже в песочнице \(SHEBERHANA_SANDBOXED=1\), но что она наша, проверить нельзя/);
      assert.ok(!fs.existsSync(path.join(dir, "ran")), "команда проверки не запускалась");
    }
    // разрешение сервиса — явной опцией и по умолчанию из окружения сервиса
    for (const [opts, env] of [[{ allowUnsandboxed: true }, undefined], [{}, "1"]] as const) {
      if (env) process.env.SHEBERHANA_ALLOW_UNSANDBOXED = env;
      const r = await runCheck(tmp(), `echo "[$${SANDBOX_MARKER}]"`, { home, sandboxExec: inside.exec, ...opts });
      // маркер сервиса команде не передаётся (SHEBERHANA_* чистятся), обёртки нет — и маркер ей никто не ставит
      assert.deepEqual(r, { ok: true, skipped: false, output: "[]" });
    }
    assert.equal(inside.argv(), null, "sandbox-exec команду не запускал");
  } finally {
    console.warn = orig;
  }
  delete process.env.SHEBERHANA_ALLOW_UNSANDBOXED;
  // без маркера та же «вложенность» — отказ (чужая песочница), см. тест ниже
  delete process.env[SANDBOX_MARKER];
  const r = await runCheck(tmp(), "true", { home, sandboxExec: inside.exec });
  assert.equal(r.ok, false);
  assert.match(r.output, /отказ запуска/);
});

test("маркер SHEBERHANA_SANDBOXED=1 у сервиса, а песочница работает (проба ok) — маркер обёртку не снимает", async (t) => {
  const prev = process.env[SANDBOX_MARKER];
  t.after(() => {
    if (prev === undefined) delete process.env[SANDBOX_MARKER];
    else process.env[SANDBOX_MARKER] = prev;
  });
  const home = homeWithSecrets();
  const sbx = passSandbox();
  // прогреваем пробу с запасом: под нагрузкой дефолтный таймаут даёт failed и повтор — счётчик пробы был бы 2
  await probeSandbox(sbx.exec, 30_000);
  // маркер унаследован сервисом от агента — сервис при этом не в песочнице
  process.env[SANDBOX_MARKER] = "1";
  const r = await runCheck(tmp(), `echo "[$${SANDBOX_MARKER}]"`, { home, sandboxExec: sbx.exec });
  assert.deepEqual(r, { ok: true, skipped: false, output: "[1]" });
  const argv = sbx.argv() ?? [];
  assert.deepEqual(argv.slice(0, 2), ["-p", sandboxProfile(deniedPaths(home))]);
  assert.equal(sbx.probes(), 1);
  // явная опция — так же
  const again = await runCheck(tmp(), "true", { home, sandboxExec: sbx.exec, sandboxInside: true });
  assert.equal(again.ok, true);
  assert.equal(sbx.argv()?.at(-1), "true", "вторая проверка тоже через sandbox-exec");
  assert.equal(sbx.probes(), 1);
});

test("сбой запуска пробы (spawn бросил) — проверка не падает, идёт через обёртку; следующая проверка пробует заново", async (t) => {
  const home = homeWithSecrets();
  const sbx = passSandbox();
  const real = cp.spawn;
  let thrown = 0;
  // сбой только у пробы (sandbox.ts зовёт cp.spawn); сама проверка запускается своим spawn
  t.mock.method(cp, "spawn", (...a: Parameters<typeof cp.spawn>) => {
    if (a[0] === sbx.exec && thrown === 0) {
      thrown++;
      throw new Error("spawn сломан");
    }
    return real(...a);
  });
  const warnings: string[] = [];
  const orig = console.warn;
  console.warn = (m: string) => void warnings.push(m);
  try {
    const r = await runCheck(tmp(), `echo "[$${SANDBOX_MARKER}]"`, { home, sandboxExec: sbx.exec, sandboxInside: false });
    assert.deepEqual(r, { ok: true, skipped: false, output: "[1]" });
    assert.equal(thrown, 1);
    // отказ не кэширован: sandboxed() той же проверки уже запустил повтор пробы
    assert.equal(await probeSandbox(sbx.exec), "ok");
    assert.equal(sbx.probes(), 1, "проба повторилась");
    const again = await runCheck(tmp(), "true", { home, sandboxExec: sbx.exec, sandboxInside: false });
    assert.equal(again.ok, true);
    assert.equal(sbx.probes(), 1, "успех кэширован");
  } finally {
    console.warn = orig;
  }
});

test("чужая песочница (без маркера, вложенный sandbox-exec — 71): проверка не запускается, понятная ошибка", async () => {
  const home = homeWithSecrets();
  const root = tmp();
  const exec = path.join(root, "nested-sandbox-exec");
  fs.writeFileSync(exec, `#!/bin/sh\necho "sandbox-exec: sandbox_apply: Operation not permitted" >&2\nexit 71\n`, { mode: 0o755 });
  // прогреваем пробу с запасом на спавн под нагрузкой полного прогона: runCheck ждёт её с дефолтным таймаутом,
  // который под нагрузкой даёт failed; проверяется отказ в чужой песочнице, а не тайминг пробы
  await probeSandbox(exec, 30_000);
  const dir = tmp();
  const warnings: string[] = [];
  const orig = console.warn;
  console.warn = (m: string) => void warnings.push(m);
  try {
    const r = await runCheck(dir, `cat "${home}/anthropic-key"; touch ran`, { home, sandboxExec: exec, sandboxInside: false });
    assert.equal(r.ok, false);
    assert.doesNotMatch(r.output, /SECRET/);
    assert.match(r.output, /отказ запуска: .* не применяется — процесс в чужой песочнице \(нет SHEBERHANA_SANDBOXED=1\)/);
    assert.ok(!fs.existsSync(path.join(dir, "ran")), "команда проверки не запускалась");
  } finally {
    console.warn = orig;
  }
  assert.equal(warnings.length, 1);
});

test("без sandbox-exec проверка не идёт в обход: не проходит с ошибкой о песочнице, ключ не выведен, onExit вызван", async () => {
  const home = homeWithSecrets();
  const missing = path.join(tmp(), "no-sandbox-exec");
  const dir = tmp();
  const warnings: string[] = [];
  const orig = console.warn;
  console.warn = (m: string) => void warnings.push(m);
  const prev = process.env.SHEBERHANA_ALLOW_UNSANDBOXED;
  delete process.env.SHEBERHANA_ALLOW_UNSANDBOXED;
  try {
    // флаг не "1" (и по умолчанию из окружения сервиса без флага) — отказ
    for (const allow of [false, undefined]) {
      const exits: unknown[] = [];
      const r = await runCheck(dir, `cat "${home}/anthropic-key"; touch ran`, {
        home,
        sandboxExec: missing,
        sandboxInside: false,
        onExit: (i) => void exits.push(i),
        ...(allow === undefined ? {} : { allowUnsandboxed: allow }),
      });
      assert.equal(r.ok, false);
      assert.equal(r.skipped, false);
      assert.doesNotMatch(r.output, /SECRET/);
      assert.equal(r.output, `нет ${missing}: агент не запущен — без песочницы ему доступны anthropic-key, token, typesafe-key, backup-key, telegram-token, vapid.json, claude-oauth-token в ${home} (запуск без песочницы — только SHEBERHANA_ALLOW_UNSANDBOXED=1)`);
      assert.deepEqual(exits, [{ code: null, timedOut: false }]);
      assert.ok(!fs.existsSync(path.join(dir, "ran")), "команда проверки не запускалась");
    }
  } finally {
    console.warn = orig;
    if (prev === undefined) delete process.env.SHEBERHANA_ALLOW_UNSANDBOXED;
    else process.env.SHEBERHANA_ALLOW_UNSANDBOXED = prev;
  }
  assert.deepEqual(warnings, []);
});

test("без sandbox-exec и allowUnsandboxed (SHEBERHANA_ALLOW_UNSANDBOXED=1): проверка идёт без песочницы, одно предупреждение", async () => {
  const home = homeWithSecrets();
  const missing = path.join(tmp(), "no-sandbox-exec-allowed");
  const warnings: string[] = [];
  const orig = console.warn;
  console.warn = (m: string) => void warnings.push(m);
  const prev = process.env.SHEBERHANA_ALLOW_UNSANDBOXED;
  try {
    const r = await runCheck(tmp(), `echo ran`, { home, sandboxExec: missing, sandboxInside: false, allowUnsandboxed: true });
    assert.equal(r.ok, true, r.output);
    assert.equal(r.output, "ran");
    // по умолчанию — из окружения сервиса
    process.env.SHEBERHANA_ALLOW_UNSANDBOXED = "1";
    const d = await runCheck(tmp(), `echo ran2`, { home, sandboxExec: missing, sandboxInside: false });
    assert.equal(d.ok, true, d.output);
    assert.equal(d.output, "ran2");
  } finally {
    console.warn = orig;
    if (prev === undefined) delete process.env.SHEBERHANA_ALLOW_UNSANDBOXED;
    else process.env.SHEBERHANA_ALLOW_UNSANDBOXED = prev;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] as string, /SHEBERHANA_ALLOW_UNSANDBOXED=1: агенты запускаются без песочницы/);
});

test("signal отменяет проверку и убивает группу", async () => {
  const dir = tmp();
  const ac = new AbortController();
  const p = runCheck(dir, "sleep 30 & echo $! > pids; sleep 30", { signal: ac.signal });
  await new Promise((res) => setTimeout(res, 300));
  ac.abort();
  const r = await p;
  assert.equal(r.ok, false);
  const pid = Number(fs.readFileSync(path.join(dir, "pids"), "utf8").trim());
  await new Promise((res) => setTimeout(res, 100));
  assert.throws(() => process.kill(pid, 0));
});
