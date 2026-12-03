import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readVersion, start } from "../src/main.ts";

const appDir = new URL("../../", import.meta.url);

function pkgVersion(rel: string): string {
  return (JSON.parse(fs.readFileSync(new URL(rel, appDir), "utf8")) as { version: string }).version;
}

test("readVersion читает версию из корневого app/package.json", () => {
  const v = readVersion();
  assert.equal(v, pkgVersion("package.json"));
  assert.match(v, /^\d+\.\d+\.\d+$/);
});

test("версии четырёх package.json совпадают", () => {
  const root = pkgVersion("package.json");
  for (const rel of ["server/package.json", "web/package.json", "shared/package.json"]) {
    assert.equal(pkgVersion(rel), root, `${rel}: версия расходится с app/package.json`);
  }
});

test("GET /api/health при запуске через start() отдаёт версию корневого package.json", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-version-"));
  const { app } = await start({ port: 0, home });
  try {
    const token = fs.readFileSync(path.join(home, "token"), "utf8").trim();
    const res = await app.inject({ url: "/api/health", headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.statusCode, 200);
    assert.equal((res.json() as { version: string }).version, pkgVersion("package.json"));
  } finally {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
