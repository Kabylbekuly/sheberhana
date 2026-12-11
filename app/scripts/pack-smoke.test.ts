// Проверка пакета до публикации (scripts/pack-smoke.ts): чистые функции — всегда, сквозной прогон — с SHEBERHANA_PACK_SMOKE=1.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LOCK, STAMP } from "../bin/bootstrap.js";
import { packageManifest } from "./pack.ts";
import { REQUIRED, checkArchive, cleanEnv, forbidden, ownerFingerprint, smoke } from "./pack-smoke.ts";

const APP = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

const GOOD_FILES = [...REQUIRED, "package/web/dist/assets/index-abc.js", "package/server/src/api/app.ts", "package/README.md", "package/LICENSE"];
const good = (): Record<string, unknown> => packageManifest({ version: "0.2.0", engines: { node: ">=24" } });

test("годный архив: манифест из pack.ts и обязательные пути — проблем нет", () => {
  assert.deepEqual(checkArchive(GOOD_FILES, good(), "0.2.0"), []);
  assert.ok(REQUIRED.includes("package/web/dist/index.html"));
  assert.ok((REQUIRED as readonly string[]).includes(`package/${STAMP}`));
  assert.ok((REQUIRED as readonly string[]).includes(`package/${LOCK}`));
});

test("манифест: чужое имя, private, не та версия, нет команды или files — каждая проблема названа", () => {
  const one = (patch: Record<string, unknown>, version = "0.2.0"): string[] => checkArchive(GOOD_FILES, { ...good(), ...patch }, version);
  assert.match(one({ name: "sheberhana-app" }).join("\n"), /name = "sheberhana-app"/);
  assert.match(one({ private: true }).join("\n"), /private/);
  assert.match(one({ private: false }).join("\n"), /private/);
  assert.match(one({}, "0.3.0").join("\n"), /version = "0\.2\.0", в app\/package\.json — "0\.3\.0"/);
  assert.match(one({ bin: undefined }).join("\n"), /нет bin\.sheberhana/);
  assert.match(one({ bin: { other: "bin/sheberhana" } }).join("\n"), /нет bin\.sheberhana/);
  assert.match(one({ bin: { sheberhana: "bin/missing" } }).join("\n"), /bin\/missing, такого файла в архиве нет/);
  assert.match(one({ files: [] }).join("\n"), /нет списка files/);
  assert.match(one({ files: undefined }).join("\n"), /нет списка files/);
  assert.equal(one({ name: "x", private: true, files: [] }).length, 3);
  assert.deepEqual(checkArchive(GOOD_FILES, null, "0.2.0"), ["package.json: не объект"]);
  assert.deepEqual(checkArchive(GOOD_FILES, [], "0.2.0"), ["package.json: не объект"]);
});

test("пути: нет сайта, отметки или замка — названо; тесты, исходники сайта и node_modules — лишнее", () => {
  for (const f of ["package/web/dist/index.html", `package/${STAMP}`, `package/${LOCK}`]) {
    assert.deepEqual(checkArchive(GOOD_FILES.filter((x) => x !== f), good(), "0.2.0"), [`в архиве нет ${f}`]);
  }
  const extra = [
    "package/server/src/api/app.test.ts",
    "package/web/src/main.tsx",
    "package/node_modules/fastify/package.json",
    "package/server/node_modules/x/index.js",
  ];
  const problems = checkArchive([...GOOD_FILES, ...extra], good(), "0.2.0");
  assert.equal(problems.length, 1);
  for (const f of extra) assert.ok(problems[0]!.includes(f), f);
  const many = Array.from({ length: 8 }, (_, i) => `package/server/src/t${i}.test.ts`);
  assert.match(checkArchive([...GOOD_FILES, ...many], good(), "0.2.0")[0]!, /и ещё 3$/);
});

test("лишнее: только тесты, node_modules и web/src; собранный сайт и код сервиса — нет", () => {
  assert.equal(forbidden("package/server/src/api/app.test.ts"), "тест");
  assert.equal(forbidden("package/web/dist/x.test.tsx"), "тест");
  assert.equal(forbidden("package/node_modules/a/index.js"), "node_modules");
  assert.equal(forbidden("package/web/src/App.tsx"), "исходники сайта");
  assert.equal(forbidden("package/web/dist/index.html"), undefined);
  assert.equal(forbidden("package/web/srcmap.json"), undefined);
  assert.equal(forbidden("package/server/src/test-helpers.ts"), undefined);
  assert.equal(forbidden("package/server/src/contest.ts"), undefined);
});

test("окружение дочерних команд: настройки npm и sheberhana родителя не протекают, своё — поверх", () => {
  const env = cleanEnv(
    { PATH: "/bin", HOME: "/h", npm_config_prefix: "/x", NPM_CONFIG_REGISTRY: "r", SHEBERHANA_HOME: "/owner", SHEBERHANA_PORT: "4310", NODE_TEST_CONTEXT: "child", INIT_CWD: "/w" },
    { SHEBERHANA_HOME: "/tmp/home" },
  );
  assert.deepEqual(env, { PATH: "/bin", HOME: "/h", SHEBERHANA_HOME: "/tmp/home" });
});

test("отпечаток владельца: меняется от plist, токена и списка копий; без файлов — «нет»", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pack-smoke-fp-"));
  try {
    const empty = ownerFingerprint(home, {});
    assert.deepEqual(JSON.parse(empty), { plist: "нет", token: "нет", copies: [] });
    assert.equal(ownerFingerprint(home, {}), empty);
    fs.mkdirSync(path.join(home, ".sheberhana", "app", "0.2.0-abc"), { recursive: true });
    const withCopy = ownerFingerprint(home, {});
    assert.deepEqual(JSON.parse(withCopy).copies, ["0.2.0-abc"]);
    fs.writeFileSync(path.join(home, ".sheberhana", "token"), "t");
    const withToken = ownerFingerprint(home, {});
    assert.notEqual(withToken, withCopy);
    fs.mkdirSync(path.join(home, "Library", "LaunchAgents"), { recursive: true });
    fs.writeFileSync(path.join(home, "Library", "LaunchAgents", "dev.sheberhana.service.plist"), "<plist/>");
    assert.notEqual(ownerFingerprint(home, {}), withToken);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test(
  "сквозной прогон: архив → npx на чистой папке → doctor → сервис из копии отвечает (SHEBERHANA_PACK_SMOKE=1)",
  { skip: process.env.SHEBERHANA_PACK_SMOKE === "1" ? false : "нужны сеть и npm ci: SHEBERHANA_PACK_SMOKE=1", timeout: 1_200_000 },
  async () => {
    const lines: string[] = [];
    const r = await smoke(APP, { build: !fs.existsSync(path.join(APP, "web", "dist", "index.html")), log: (l) => lines.push(l) });
    assert.ok(fs.existsSync(r.archive));
    assert.ok(lines.some((l) => l.startsWith("/api/health: ok")), lines.join("\n"));
    assert.ok(lines.some((l) => l.startsWith("служба владельца не тронута")), lines.join("\n"));
  },
);
