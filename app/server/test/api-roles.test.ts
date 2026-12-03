import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { ApiErrorSchema, RoleSchema, STARTUP_ROLES } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerRoles } from "../src/api/roles.ts";

function mkApp() {
  const app = Fastify();
  registerErrorHandler(app);
  registerRoles(app, { db: openDb(":memory:") });
  return app;
}

function assertApiError(body: string, error: string): void {
  assert.equal(ApiErrorSchema.parse(JSON.parse(body)).error, error);
}

test("GET: 19 ролей по порядку", async () => {
  const app = mkApp();
  const res = await app.inject({ method: "GET", url: "/api/roles" });
  assert.equal(res.statusCode, 200);
  const list = res.json().map((r: unknown) => RoleSchema.parse(r));
  assert.ok(list.length >= 19);
  assert.equal(list[0].key, "ceo");
  assert.equal(list[STARTUP_ROLES.length - 1].key, "support");
  assert.deepEqual(list.slice(0, STARTUP_ROLES.length).map((r: { key: string }) => r.key), STARTUP_ROLES.map((r) => r.key));
});

test("владелец добавляет свою роль; дубликат ключа — 409; плохой ключ — 400", async () => {
  const app = mkApp();
  const res = await app.inject({
    method: "POST",
    url: "/api/roles",
    payload: { key: "legal", title: "Юрист", rights: "reviewer", summary: "договоры" },
  });
  assert.equal(res.statusCode, 201);
  const r = RoleSchema.parse(res.json());
  assert.equal(r.builtin, false);
  assert.equal(r.instruction, "");
  const dup = await app.inject({ method: "POST", url: "/api/roles", payload: { key: "legal", title: "Ещё", rights: "lead" } });
  assert.equal(dup.statusCode, 409);
  assertApiError(dup.body, "conflict");
  const bad = await app.inject({ method: "POST", url: "/api/roles", payload: { key: "Юрист", title: "x", rights: "lead" } });
  assert.equal(bad.statusCode, 400);
});

test("PATCH: инструкция встроенной правится, права встроенной — 409", async () => {
  const app = mkApp();
  const ceo = (await app.inject({ method: "GET", url: "/api/roles" })).json()[0];
  const ok = await app.inject({
    method: "PATCH",
    url: `/api/roles/${ceo.id}`,
    payload: { title: "Генеральный", instruction: "новая" },
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(RoleSchema.parse(ok.json()).instruction, "новая");
  assert.equal(RoleSchema.parse(ok.json()).title, "Генеральный");
  const rights = await app.inject({ method: "PATCH", url: `/api/roles/${ceo.id}`, payload: { rights: "worker" } });
  assert.equal(rights.statusCode, 409);
  assert.equal((await app.inject({ method: "PATCH", url: "/api/roles/9999", payload: { title: "x" } })).statusCode, 404);
  assert.equal((await app.inject({ method: "PATCH", url: `/api/roles/${ceo.id}`, payload: {} })).statusCode, 400);
});

test("DELETE: встроенную нельзя (409 с причиной), свою можно, повтор — 404", async () => {
  const app = mkApp();
  const ceo = (await app.inject({ method: "GET", url: "/api/roles" })).json()[0];
  const del = await app.inject({ method: "DELETE", url: `/api/roles/${ceo.id}` });
  assert.equal(del.statusCode, 409);
  assert.match(JSON.parse(del.body).message, /по умолчанию/);
  const mine = (
    await app.inject({ method: "POST", url: "/api/roles", payload: { key: "tmp", title: "Tmp", rights: "worker" } })
  ).json();
  assert.equal((await app.inject({ method: "DELETE", url: `/api/roles/${mine.id}` })).statusCode, 204);
  assert.equal((await app.inject({ method: "DELETE", url: `/api/roles/${mine.id}` })).statusCode, 404);
});
