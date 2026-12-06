// Сборка пакета npm (scripts/pack.ts): что берётся в пакет и какой у него манифест.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LOCK, STAMP } from "../bin/bootstrap.js";
import { PACK_PATHS, buildId, dropExtraneous, packageManifest, skipFile } from "./pack.ts";

const APP = fileURLToPath(new URL("..", import.meta.url));

test("в пакет не идут тесты, скрытые файлы и резервные копии редактора", () => {
  assert.equal(skipFile("server/src/api/app.ts"), false);
  assert.equal(skipFile("server/src/engines/claude-board.sh"), false);
  assert.equal(skipFile("server/src/api/app.test.ts"), true);
  assert.equal(skipFile("web/dist/x.test.tsx"), true);
  assert.equal(skipFile("server/src/.DS_Store"), true);
  assert.equal(skipFile("server/src/api/app.ts~"), true);
});

test("манифест: команда sheberhana, Node ≥ 24, рабочие области сервиса, без своих зависимостей; файлы — отметка и замок", () => {
  const m = packageManifest({ version: "0.2.0", engines: { node: ">=24" } });
  assert.equal(m.name, "sheberhana");
  assert.equal(m.version, "0.2.0");
  assert.equal(m.private, undefined);
  assert.equal(m.license, "MIT");
  assert.deepEqual(m.bin, { sheberhana: "bin/sheberhana" });
  assert.deepEqual(m.engines, { node: ">=24" });
  assert.deepEqual(m.workspaces, ["shared", "server"]);
  assert.equal(m.dependencies, undefined);
  assert.equal(m.devDependencies, undefined);
  assert.deepEqual(m.files, ["bin", "scripts", "shared", "server", "web", STAMP, LOCK, "README.md", "LICENSE"]);
  assert.deepEqual(packageManifest({ version: "1.0.0" }).engines, { node: ">=24" });
});

test("сборка: короткий коммит; с незакоммиченными правками — с отметкой времени", () => {
  const now = new Date(Date.UTC(2026, 11, 6, 12, 0, 0));
  assert.equal(buildId("7527ca882d", false, now), "7527ca882d");
  assert.equal(buildId("7527ca882d", true, now), `7527ca882d-dirty.${now.getTime() / 1000}`);
});

test("замок: записи extraneous (рабочая область сайта) убираются, остальное как было", () => {
  const lock = {
    lockfileVersion: 3,
    packages: {
      "": { workspaces: ["shared", "server"] },
      server: {},
      web: { extraneous: true },
      "node_modules/fastify": { version: "5.0.0" },
    },
  };
  assert.deepEqual(dropExtraneous(lock), {
    lockfileVersion: 3,
    packages: { "": { workspaces: ["shared", "server"] }, server: {}, "node_modules/fastify": { version: "5.0.0" } },
  });
});

test("пути пакета есть в приложении (web/dist — после сборки); команда тянет только то, что в пакете", () => {
  for (const p of PACK_PATHS) if (!p.startsWith("web/")) assert.ok(fs.existsSync(path.join(APP, p)), p);
  const src = fs.readFileSync(path.join(APP, "scripts", "sheberhana.ts"), "utf8");
  const local = [...src.matchAll(/from "(\.[^"]+)"/g)].map((m) => path.posix.join("scripts", m[1]!));
  assert.ok(local.length > 0);
  for (const f of local) assert.ok((PACK_PATHS as readonly string[]).includes(f), `${f} не в PACK_PATHS`);
  const bin = fs.readFileSync(path.join(APP, "bin", "sheberhana"), "utf8");
  for (const m of bin.matchAll(/import\("(\.[^"]+)"\)/g)) {
    assert.ok((PACK_PATHS as readonly string[]).includes(path.posix.join("bin", m[1]!)), m[1]);
  }
});
