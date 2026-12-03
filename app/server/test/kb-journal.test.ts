import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addEvent } from "../src/db/tasks.ts";
import { listPages, listVersions } from "../src/db/kb.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { JOURNAL_TITLE, appendJournal, resultExcerpt } from "../src/kb/journal.ts";
import { createPage } from "../src/kb/pages.ts";
import type { ServerEvent } from "@sheberhana/shared";

const ID = "SPR-1-SERVER-ONE";
const BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\n<!-- шаблон -->\nСделал раз.\n\nСделал два.\nТри.\nЧетыре.";
const GUARDS = { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) };

async function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "" }), "2026-11-26 10:00");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  const board = createBoard({ db, bus });
  board.create(p.id, { id: ID, title: "Сервис: что-то", priority: "P1", scope: ["src/a.ts"] });
  board.take(p.id, ID, "dev-1");
  addEvent(db, p.id, ID, "2026-11-26 10:01", "sheber", "Агент: Бэкенд-разработчик · Sonnet (backend-dev) — по роли backend");
  board.update(p.id, ID, { body: BODY });
  await board.done(p.id, ID, { force: true, review: false, guards: GUARDS });
  return { db, board, pid: p.id, events };
}

const journal = (db: ReturnType<typeof openDb>, pid: number) =>
  listPages(db, pid, { deleted: false }).filter((p) => p.title === JOURNAL_TITLE);

test("resultExcerpt: первые строки итога без комментариев и пустых строк", () => {
  assert.equal(resultExcerpt(BODY), "Сделал раз. Сделал два. Три.");
  assert.equal(resultExcerpt("## Итог\n<!-- пусто -->\n"), "");
});

test("влитие создаёт «Журнал задач» с одной строкой; повтор не дублирует", async () => {
  const s = await setup();
  assert.equal(journal(s.db, s.pid).length, 0);
  s.board.markMerged(s.pid, ID, "abc123", "main");
  const [page] = journal(s.db, s.pid);
  assert.ok(page);
  assert.equal(page.kind, "free");
  assert.equal(page.role, null);
  assert.equal(page.body, `- [[${ID}]] — Сервис: что-то · backend-dev · Сделал раз. Сделал два. Три. · коммит abc123\n`);
  assert.ok(s.events.some((e) => e.type === "kb.changed"));

  assert.equal(appendJournal(s.db, s.pid, ID, "abc123"), false);
  assert.equal(journal(s.db, s.pid)[0]!.body, page.body);
  assert.equal(listVersions(s.db, page.id).length, 1);
});

test("вторая задача — новая строка и новая версия той же страницы", async () => {
  const s = await setup();
  s.board.markMerged(s.pid, ID, "abc123", "main");
  const id2 = "SPR-1-SERVER-TWO";
  s.board.create(s.pid, { id: id2, title: "Вторая", priority: "P1", scope: ["src/b.ts"] });
  s.board.take(s.pid, id2, "dev-2");
  s.board.update(s.pid, id2, { body: BODY });
  await s.board.done(s.pid, id2, { force: true, review: false, guards: GUARDS });
  s.board.markMerged(s.pid, id2, "def456", "main");
  const pages = journal(s.db, s.pid);
  assert.equal(pages.length, 1);
  const lines = pages[0]!.body.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.ok(lines[1]!.startsWith(`- [[${id2}]] — Вторая · dev-2 · `), lines[1]);
  assert.equal(pages[0]!.version, 2);
});

test("сбой журнала не мешает влитию", async () => {
  const s = await setup();
  s.db.exec("DROP TABLE kb_versions");
  const log = console.error;
  const logged: string[] = [];
  console.error = (m: string) => void logged.push(String(m));
  try {
    const t = s.board.markMerged(s.pid, ID, "abc123", "main");
    assert.equal(t.merged, "abc123");
  } finally {
    console.error = log;
  }
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, /журнал задач/);
  assert.equal(journal(s.db, s.pid).length, 0);
});

test("уже существующая страница «Журнал задач» дополняется, а не дублируется", async () => {
  const s = await setup();
  createPage(s.db, s.pid, { title: JOURNAL_TITLE, kind: "free", body: "Вступление" }, { name: "owner", kind: "owner" });
  s.board.markMerged(s.pid, ID, "abc123", "main");
  const pages = journal(s.db, s.pid);
  assert.equal(pages.length, 1);
  assert.ok(pages[0]!.body.startsWith("Вступление\n- [[SPR-1-SERVER-ONE]]"), pages[0]!.body);
});
