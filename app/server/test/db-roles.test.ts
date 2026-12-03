import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { STARTUP_ROLES } from "@sheberhana/shared";
import { migrate, openDb } from "../src/db/index.ts";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { deleteRole, getRole, getRoleByKey, insertRole, listRoles, updateRole } from "../src/db/roles.ts";

test("чистая база: 19 ролей в порядке набора по умолчанию, все встроенные", () => {
  const db = openDb(":memory:");
  const roles = listRoles(db);
  assert.deepEqual(roles.map((r) => r.key), STARTUP_ROLES.map((r) => r.key));
  assert.ok(roles.every((r) => r.builtin));
  assert.deepEqual(roles.map((r) => r.position), roles.map((_, i) => i + 1));
  assert.equal(getRoleByKey(db, "devlead")?.rights, "reviewer");
  assert.equal(getRole(db, roles[0]!.id)?.key, "ceo");
});

test("создание: ключ уникален, позиция в конец, builtin = false", () => {
  const db = openDb(":memory:");
  const r = insertRole(db, { key: "legal", title: "Юрист", rights: "reviewer", summary: "", instruction: "" });
  assert.equal(r.builtin, false);
  assert.equal(r.position, 20);
  assert.throws(
    () => insertRole(db, { key: "legal", title: "Ещё", rights: "worker", summary: "", instruction: "" }),
    { code: "conflict" },
  );
});

test("правка и удаление", () => {
  const db = openDb(":memory:");
  const ceo = getRoleByKey(db, "ceo")!;
  const upd = updateRole(db, ceo.id, { instruction: "моя" });
  assert.equal(upd?.instruction, "моя");
  assert.equal(upd?.title, ceo.title);
  assert.equal(updateRole(db, 9999, { title: "x" }), undefined);
  const r = insertRole(db, { key: "x", title: "X", rights: "lead", summary: "", instruction: "" });
  assert.equal(deleteRole(db, r.id), true);
  assert.equal(deleteRole(db, r.id), false);
});

test("миграция на старой базе добавляет роли и не ломает остальное", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 12));
  assert.deepEqual(migrate(db), { from: 12, to: MIGRATIONS.length });
  assert.deepEqual(listRoles(db).map((r) => r.key), STARTUP_ROLES.map((r) => r.key));
  db.close();
});
