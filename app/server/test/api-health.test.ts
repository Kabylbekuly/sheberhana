import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { HealthSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { registerHealth } from "../src/api/health.ts";
import { openDb } from "../src/db/index.ts";
import { SITE_URL_HINT } from "../src/overview/site-url.ts";

// GET /api/health: адрес сайта для людей, признак недоступности и подсказка с примером tailnet (SPR-50-SERVER-SITE_URL_CHECK).

const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };

test("GET /api/health через buildApp показывает site_url, признак доступности и подсказку по SHEBERHANA_SITE_URL", async (t) => {
  const prev = process.env.SHEBERHANA_SITE_URL;
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "1.2.3", afterClose: () => db.close() });
  t.after(async () => {
    if (prev === undefined) delete process.env.SHEBERHANA_SITE_URL;
    else process.env.SHEBERHANA_SITE_URL = prev;
    await app.close();
  });

  const check = async () => {
    const res = await app.inject({ url: "/api/health", headers: AUTH });
    assert.equal(res.statusCode, 200);
    return HealthSchema.parse(res.json());
  };

  delete process.env.SHEBERHANA_SITE_URL;
  const unset = await check();
  assert.equal(unset.site_url, null);
  assert.equal(unset.site_url_public, false);
  assert.equal(unset.site_url_hint, SITE_URL_HINT);
  assert.match(unset.site_url_hint!, /https:\/\/<машина>\.<tailnet>\.ts\.net/);

  for (const local of ["http://127.0.0.1:4310", "http://localhost:4310", "http://[::1]:4310"]) {
    process.env.SHEBERHANA_SITE_URL = local;
    const h = await check();
    assert.equal(h.site_url, local);
    assert.equal(h.site_url_public, false);
    assert.equal(h.site_url_hint, SITE_URL_HINT);
  }

  process.env.SHEBERHANA_SITE_URL = "https://mac.tail1234.ts.net/";
  const ok = await check();
  assert.equal(ok.site_url, "https://mac.tail1234.ts.net");
  assert.equal(ok.site_url_public, true);
  assert.equal(ok.site_url_hint, null);
});

test("registerHealth принимает явный siteUrl строкой, null и функцией", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());

  let dynamic: string | undefined = "http://127.0.0.1:4310";
  const appFn = Fastify();
  registerHealth(appFn, { db, version: "0.1.0", siteUrl: () => dynamic });
  t.after(() => appFn.close());

  const first = HealthSchema.parse((await appFn.inject({ url: "/api/health" })).json());
  assert.equal(first.site_url, "http://127.0.0.1:4310");
  assert.equal(first.site_url_public, false);
  assert.equal(first.site_url_hint, SITE_URL_HINT);

  dynamic = "https://box.tail9.ts.net";
  const second = HealthSchema.parse((await appFn.inject({ url: "/api/health" })).json());
  assert.equal(second.site_url, "https://box.tail9.ts.net");
  assert.equal(second.site_url_public, true);
  assert.equal(second.site_url_hint, null);

  const appNull = Fastify();
  registerHealth(appNull, { db, version: "0.1.0", siteUrl: null });
  t.after(() => appNull.close());
  const third = HealthSchema.parse((await appNull.inject({ url: "/api/health" })).json());
  assert.equal(third.site_url, null);
  assert.equal(third.site_url_public, false);
  assert.equal(third.site_url_hint, SITE_URL_HINT);
});
