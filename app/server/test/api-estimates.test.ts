import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EstimatesReportSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { openDb } from "../src/db/index.ts";

const TOKEN = "t";

async function setup() {
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "test", afterClose: () => db.close() });
  const req = async (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  };
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-api-estimates-")));
  execFileSync("git", ["init", "-q", dir]);
  const p = await req("POST", "/api/projects", { name: "demo", path: dir });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  return { app, req, base: `/api/projects/${p.body.id}` };
}

test("оценка задачи: создание, правка, сброс; старая задача без оценки", async () => {
  const s = await setup();
  const a = await s.req("POST", `${s.base}/tasks`, { id: "SPR-1-WEB-A", title: "A", estimate_min: 6 });
  assert.equal(a.status, 201, JSON.stringify(a.body));
  assert.equal(a.body.estimate_min, 6);
  const old = await s.req("POST", `${s.base}/tasks`, { id: "SPR-1-WEB-B", title: "B" });
  assert.ok(!("estimate_min" in old.body));
  const upd = await s.req("PATCH", `${s.base}/tasks/SPR-1-WEB-A`, { estimate_min: 9 });
  assert.equal(upd.body.estimate_min, 9);
  const clear = await s.req("PATCH", `${s.base}/tasks/SPR-1-WEB-A`, { estimate_min: null });
  assert.ok(!("estimate_min" in clear.body));
  assert.equal((await s.req("PATCH", `${s.base}/tasks/SPR-1-WEB-A`, { estimate_min: 0 })).status, 400);
  assert.equal((await s.req("PATCH", `${s.base}/tasks/SPR-1-WEB-A`, { estimate_min: 2.5 })).status, 400);
});

test("GET /estimates: пустой отчёт и неизвестный проект", async () => {
  const s = await setup();
  const r = await s.req("GET", `${s.base}/estimates`);
  assert.equal(r.status, 200);
  assert.equal(EstimatesReportSchema.parse(r.body).count, 0);
  assert.equal(r.body.overall, null);
  assert.equal((await s.req("GET", "/api/projects/999/estimates")).status, 404);
  assert.equal((await s.req("GET", "/api/projects/abc/estimates")).status, 404);
});
