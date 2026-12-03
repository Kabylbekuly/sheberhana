import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDocAnchors } from "@sheberhana/shared";
import { appliedFileMigrations, openDb } from "../src/db/index.ts";
import { sql as migrationSql } from "../src/db/migrations/20261210-rename-sheberhana.ts";

const T0 = "2026-12-04 10:00";

/** База со старыми записями qjira: автор событий «qj» и якоря `<!--qj:…-->` в странице, версии и предложении. */
function oldData() {
  const db = openDb(":memory:");
  const pid = Number(db.prepare("INSERT INTO projects (name, path, created) VALUES ('demo', '/tmp/demo', ?)").run(T0).lastInsertRowid);
  db.prepare(
    "INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, branch, created, updated) VALUES (?, 'SPR-1-WEB-A', 't', 'SPR-1', 'WEB', 'P2', 'new', 'task/SPR-1-WEB-A', ?, ?)",
  ).run(pid, T0, T0);
  const ev = db.prepare("INSERT INTO task_events (project_id, task_id, time, who, text) VALUES (?, 'SPR-1-WEB-A', ?, ?, ?)");
  ev.run(pid, T0, "qj", "HOLD: проверка вернула 2 раз");
  ev.run(pid, T0, "owner", "qj — старая команда");
  const body = "a <!--qj:SPR-1-WEB-A-->\n\nb <!--qj:link-3-->";
  const page = Number(
    db
      .prepare(
        "INSERT INTO kb_pages (project_id, kind, title, body, updated_by, updated_by_kind, created, updated) VALUES (?, 'free', 'Док', ?, 'owner', 'owner', ?, ?)",
      )
      .run(pid, body, T0, T0).lastInsertRowid,
  );
  db.prepare(
    "INSERT INTO kb_versions (page_id, version, title, kind, body, author, author_kind, created) VALUES (?, 1, 'Док', 'free', ?, 'owner', 'owner', ?)",
  ).run(page, body, T0);
  db.prepare("INSERT INTO kb_proposals (project_id, file, title, kind, body, created) VALUES (?, 'doc.md', 'Док', 'free', ?, ?)").run(pid, body, T0);
  return { db, page };
}

test("миграция переименования применена к новой базе", () => {
  const db = openDb(":memory:");
  assert.ok(appliedFileMigrations(db).includes("20261210-rename-sheberhana"));
});

test("миграция переименования: автор «qj» → «sheber», текст событий не трогается", () => {
  const { db } = oldData();
  db.exec(migrationSql);
  const rows = db.prepare("SELECT who, text FROM task_events ORDER BY id").all() as { who: string; text: string }[];
  assert.deepEqual(rows.map((r) => r.who), ["sheber", "owner"]);
  assert.equal(rows[1]!.text, "qj — старая команда");
});

test("миграция переименования: якоря рабочих документов читаются новым разбором", () => {
  const { db, page } = oldData();
  db.exec(migrationSql);
  const bodies = [
    db.prepare("SELECT body FROM kb_pages WHERE id = ?").get(page),
    db.prepare("SELECT body FROM kb_versions WHERE page_id = ?").get(page),
    db.prepare("SELECT body FROM kb_proposals").get(),
  ].map((r) => (r as { body: string }).body);
  for (const b of bodies) {
    assert.doesNotMatch(b, /<!--qj:/);
    assert.deepEqual(
      parseDocAnchors(b).map((a) => a.key),
      ["SPR-1-WEB-A", "link-3"],
    );
  }
});

test("миграция переименования: повторный прогон ничего не ломает", () => {
  const { db, page } = oldData();
  db.exec(migrationSql);
  db.exec(migrationSql);
  const body = (db.prepare("SELECT body FROM kb_pages WHERE id = ?").get(page) as { body: string }).body;
  assert.equal(body, "a <!--sheber:SPR-1-WEB-A-->\n\nb <!--sheber:link-3-->");
});
