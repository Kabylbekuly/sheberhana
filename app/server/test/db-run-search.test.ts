import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import {
  deleteProjectDocs,
  hasRunDoc,
  indexStats,
  searchRunDocs,
  upsertRunDoc,
} from "../src/db/run-search.ts";
import type { RunDoc } from "../src/db/run-search.ts";

const T0 = "2026-12-10 10:00";

function setup(): { db: DatabaseSync; pid: number; pid2: number } {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const pid2 = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other" }), T0).id;
  return { db, pid, pid2 };
}

function doc(pid: number, extra: Partial<RunDoc> = {}): RunDoc {
  return {
    projectId: pid,
    kind: "run",
    ref: "1",
    taskId: "SPR-1-X",
    title: "Исправить Миграция",
    status: "done",
    files: ["app/a.ts"],
    body: "миграция базы данных починена",
    outcome: "готово",
    at: "2026-12-10 10:00:00",
    sourceMtime: 5,
    ...extra,
  };
}

test("FTS5 доступен и миграция даёт обе таблицы", () => {
  const { db } = setup();
  const names = db.prepare("SELECT name FROM sqlite_master WHERE name IN ('run_docs','run_docs_fts')").all();
  assert.equal(names.length, 2);
});

test("кириллица ищется без учёта регистра, форма результата полная", () => {
  const { db, pid } = setup();
  upsertRunDoc(db, doc(pid));
  const r2 = searchRunDocs(db, pid, { q: "МИГРАЦИЯ", limit: 10 });
  assert.equal(r2.total, 1);
  const h = r2.hits[0]!;
  assert.equal(h.kind, "run");
  assert.equal(h.runId, 1);
  assert.equal(h.taskId, "SPR-1-X");
  assert.deepEqual(h.files, ["app/a.ts"]);
  assert.ok(h.snippet.toLowerCase().includes("миграция"));
});

test("спецсимволы не роняют запрос", () => {
  const { db, pid } = setup();
  upsertRunDoc(db, doc(pid, { body: "near star миграция" }));
  for (const q of ['"', "*", "-", "NEAR", 'a"b', "миграция*", "NEAR(a b)", "(", "AND OR"]) {
    assert.doesNotThrow(() => searchRunDocs(db, pid, { q, limit: 5 }), q);
  }
  assert.deepEqual(searchRunDocs(db, pid, { q: '"*-', limit: 5 }), { hits: [], total: 0 });
  assert.equal(searchRunDocs(db, pid, { q: "-миграция*", limit: 5 }).total, 1);
  assert.equal(searchRunDocs(db, pid, { q: "NEAR", limit: 5 }).total, 1);
});

test("повторная запись заменяет документ, а не дублирует", () => {
  const { db, pid } = setup();
  upsertRunDoc(db, doc(pid));
  upsertRunDoc(db, doc(pid, { body: "совсем другой текст", title: "Новый", status: "failed" }));
  assert.equal(indexStats(db, pid).indexed, 1);
  assert.equal(searchRunDocs(db, pid, { q: "миграция", limit: 5 }).total, 0);
  const r = searchRunDocs(db, pid, { q: "другой", limit: 5 });
  assert.equal(r.total, 1);
  assert.equal(r.hits[0]!.status, "failed");
  assert.equal(r.hits[0]!.title, "Новый");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM run_docs_fts").get() as { n: number }).n, 1);
});

test("поиск только по своему проекту; удаление проекта", () => {
  const { db, pid, pid2 } = setup();
  upsertRunDoc(db, doc(pid));
  upsertRunDoc(db, doc(pid2, { body: "миграция у соседа" }));
  assert.equal(searchRunDocs(db, pid, { q: "миграция", limit: 5 }).total, 1);
  assert.equal(searchRunDocs(db, pid2, { q: "соседа", limit: 5 }).total, 1);
  assert.equal(searchRunDocs(db, pid, { q: "соседа", limit: 5 }).total, 0);
  assert.equal(hasRunDoc(db, pid, "run", "1"), true);
  deleteProjectDocs(db, pid);
  assert.equal(hasRunDoc(db, pid, "run", "1"), false);
  assert.equal(indexStats(db, pid).indexed, 0);
  assert.equal(indexStats(db, pid2).indexed, 1);
  assert.equal(searchRunDocs(db, pid2, { q: "соседа", limit: 5 }).total, 1);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM run_docs_fts").get() as { n: number }).n, 1);
});

test("лимит и фильтр kind; total не зависит от лимита", () => {
  const { db, pid } = setup();
  for (let i = 1; i <= 4; i++) upsertRunDoc(db, doc(pid, { ref: String(i), at: `2026-12-10 10:0${i}:00` }));
  upsertRunDoc(db, doc(pid, { kind: "task", ref: "SPR-1-X", taskId: "SPR-1-X", body: "миграция задачи" }));
  const lim = searchRunDocs(db, pid, { q: "миграция", limit: 2 });
  assert.equal(lim.hits.length, 2);
  assert.equal(lim.total, 5);
  const t = searchRunDocs(db, pid, { q: "миграция", limit: 10, kind: "task" });
  assert.equal(t.total, 1);
  assert.equal(t.hits[0]!.kind, "task");
  assert.equal(t.hits[0]!.runId, null);
  assert.equal(searchRunDocs(db, pid, { q: "миграция", limit: 10, kind: "run" }).total, 4);
});

test("порядок по bm25: более релевантный выше", () => {
  const { db, pid } = setup();
  upsertRunDoc(db, doc(pid, { ref: "1", title: "a", body: "кот и много другого длинного текста вокруг слова", outcome: "" }));
  upsertRunDoc(db, doc(pid, { ref: "2", title: "кот", body: "кот кот кот", outcome: "" }));
  const r = searchRunDocs(db, pid, { q: "кот", limit: 5 });
  assert.equal(r.hits[0]!.runId, 2);
});
