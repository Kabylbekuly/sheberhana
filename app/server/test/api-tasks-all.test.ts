import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiErrorSchema, CreateProjectSchema, CreateTaskSchema, TaskSchema } from "@sheberhana/shared";
import { z } from "zod";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { buildApp } from "../src/api/app.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";

const TOKEN = "t".repeat(32);
const auth = { authorization: `Bearer ${TOKEN}` };

test("GET /api/tasks: все включённые проекты, фильтры, archived, 400 и 401", async (t) => {
  const db = openDb(":memory:");
  const board = createBoard({ db, bus: new EventBus() });
  const ids: number[] = [];
  for (const name of ["a", "b", "off"]) {
    const p = insertProject(
      db,
      CreateProjectSchema.parse({ name, path: `/tmp/sheber-all-${name}`, check: "", review: false }),
      "2026-11-25 10:00",
    );
    ids.push(p.id);
    const up = name.toUpperCase();
    board.create(p.id, CreateTaskSchema.parse({ id: `SPR-1-${up}-ONE`, title: "Задача", scope: [`src/${name}1.ts`] }));
    board.create(p.id, CreateTaskSchema.parse({ id: `SPR-1-${up}-TWO`, title: "Задача", scope: [`src/${name}2.ts`] }));
  }
  const [a, b, off] = ids as [number, number, number];
  db.prepare("UPDATE tasks SET status = 'work' WHERE id = 'SPR-1-A-TWO'").run();
  updateProject(db, off, { archived: true });
  const fake = createFakeAdapter({ delayMs: 10 });
  const app = buildApp({ db, token: TOKEN, version: "1.0.0", engines: { fake, claude: fake }, pollMs: 20 });
  t.after(() => app.close());

  const get = (q = "") => app.inject({ method: "GET", url: `/api/tasks${q}`, headers: auth });
  const list = async (q = "") => {
    const res = await get(q);
    assert.equal(res.statusCode, 200, res.body);
    return z.array(TaskSchema).parse(res.json());
  };

  assert.equal((await app.inject({ method: "GET", url: "/api/tasks" })).statusCode, 401);

  const all = await list();
  assert.deepEqual(all.map((x) => x.id).sort(), ["SPR-1-A-ONE", "SPR-1-A-TWO", "SPR-1-B-ONE", "SPR-1-B-TWO"]);
  assert.deepEqual(all.map((x) => x.project_id), [a, a, b, b]);

  assert.deepEqual((await list("?status=work")).map((x) => x.id), ["SPR-1-A-TWO"]);
  assert.deepEqual((await list(`?project=${b}`)).map((x) => x.id).sort(), ["SPR-1-B-ONE", "SPR-1-B-TWO"]);
  assert.equal((await list(`?project=${a},${b}&status=work,new`)).length, 4);
  assert.equal((await list("?archived=1")).length, 6);
  assert.equal((await list(`?project=${off}`)).length, 0);
  assert.equal((await list(`?project=${off}&archived=1`)).length, 2);

  for (const q of ["?status=bogus", "?project=x", "?project=1,,2", "?project=-1"]) {
    const res = await get(q);
    assert.equal(res.statusCode, 400, q);
    ApiErrorSchema.parse(res.json());
  }
  assert.equal(
    ApiErrorSchema.parse((await get("?project=x")).json()).message,
    "project: ожидаются номера через запятую",
  );
});
