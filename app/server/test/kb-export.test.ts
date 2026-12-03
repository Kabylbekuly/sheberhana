import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, KB_OWNER } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { answerQuestionRow, insertPage, insertQuestion, updatePageRow } from "../src/db/kb.ts";
import type { NewKbPage } from "../src/db/kb.ts";
import { exportKb, kbPromptBlock } from "../src/kb/export.ts";

const S0 = "2026-11-26 10:00:00";

function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-kbx-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-11-26 10:00").id;
  const page = (extra: Partial<NewKbPage>) =>
    insertPage(db, {
      project_id: pid,
      parent_id: null,
      kind: "free",
      title: "Страница",
      body: "Текст",
      position: 0,
      author: KB_OWNER,
      author_kind: "owner",
      created: S0,
      ...extra,
    });
  return { db, pid, dir: path.join(root, "kb", "T-1"), page };
}

test("выгрузка: INDEX.md с вложенностью, страницы с шапкой, старые файлы удалены", async (t) => {
  const s = setup(t);
  const a = s.page({ title: "Требования", kind: "requirements", body: "Должно работать\n" });
  const b = s.page({ title: "Детали", parent_id: a.id, body: " " });
  fs.mkdirSync(s.dir, { recursive: true });
  fs.writeFileSync(path.join(s.dir, "page-999.md"), "старая");
  const r = await exportKb(s.db, s.pid, s.dir);
  assert.ok(r);
  assert.equal(r.pages, 2);
  assert.equal(r.dir, s.dir);
  assert.ok(!fs.existsSync(path.join(s.dir, "page-999.md")));
  const index = fs.readFileSync(path.join(s.dir, "INDEX.md"), "utf8");
  assert.ok(index.includes(r.toc));
  assert.equal(r.toc, `- [Требования](page-${a.id}.md) — требования · версия 1\n  - [Детали](page-${b.id}.md) — свободная · версия 1 (пусто)`);
  assert.equal(
    fs.readFileSync(path.join(s.dir, `page-${a.id}.md`), "utf8"),
    `---\npage: ${a.id}\ntitle: Требования\nkind: requirements\nparent: \nversion: 1\n---\nДолжно работать\n`,
  );
  assert.ok(fs.readFileSync(path.join(s.dir, `page-${b.id}.md`), "utf8").includes(`parent: ${a.id}\n`));
  assert.ok(!fs.existsSync(path.join(s.dir, "QUESTIONS.md")));
  assert.ok(kbPromptBlock(r).includes(s.dir) && kbPromptBlock(r).includes(r.toc));
});

test("вопросы: отвеченные раньше открытых, ответ владельца в QUESTIONS.md", async (t) => {
  const s = setup(t);
  s.page({});
  const open = insertQuestion(s.db, { project_id: s.pid, page_id: null, plan_id: null, text: "Открытый?", asked_by: "lead", created: S0 });
  const q = insertQuestion(s.db, { project_id: s.pid, page_id: null, plan_id: null, text: "Какая база?", asked_by: "lead", created: S0 });
  answerQuestionRow(s.db, q.id, { answer: "SQLite", answered_by: KB_OWNER, answered: S0 });
  await exportKb(s.db, s.pid, s.dir);
  const text = fs.readFileSync(path.join(s.dir, "QUESTIONS.md"), "utf8");
  assert.ok(text.includes("Какая база?") && text.includes("SQLite"));
  assert.ok(text.indexOf("SQLite") < text.indexOf("Открытый?"), String(open.id));
});

test("порядок по scope: первыми страницы с источниками в scope, затем страницы роли, остальные — оглавлением", async (t) => {
  const s = setup(t);
  const intro = s.page({ title: "Что строим", kind: "overview" });
  const role = s.page({ title: "Бэкенд", role: "backend" });
  const db = s.page({ title: "Схема", sources: ["app/server/src/db"] });
  const web = s.page({ title: "Экраны", sources: ["app/web"], role: "frontend" });
  const api = s.page({ title: "API", sources: ["app/server/src/api/kb.ts"], role: "backend" });
  updatePageRow(s.db, db.id, { stale_by: "SPR-1-SERVER-OLD" });

  const r = await exportKb(s.db, s.pid, s.dir, { scope: ["app/server/src/db/kb.ts", "app/server/src/api/"], role: "backend" });
  assert.ok(r);
  assert.equal(
    r.first,
    [
      `- [Схема](page-${db.id}.md) — свободная · версия 1 (устарела после [[SPR-1-SERVER-OLD]]) — источники: app/server/src/db`,
      `- [API](page-${api.id}.md) — свободная · версия 1 — источники: app/server/src/api/kb.ts`,
      `- [Бэкенд](page-${role.id}.md) — свободная · версия 1 — страница роли backend`,
    ].join("\n"),
  );
  assert.equal(r.rest, `- [Что строим](page-${intro.id}.md) — что строим · версия 1\n- [Экраны](page-${web.id}.md) — свободная · версия 1`);
  // INDEX.md и все файлы — как без отбора
  assert.equal(r.pages, 5);
  assert.ok(fs.existsSync(path.join(s.dir, `page-${web.id}.md`)));
  assert.ok(fs.readFileSync(path.join(s.dir, "INDEX.md"), "utf8").includes(`- [Экраны](page-${web.id}.md)`));

  const block = kbPromptBlock(r, { kbOut: "/x/kb-out/T-1" });
  assert.ok(block.indexOf("Сначала прочитай страницы по твоей задаче:") < block.indexOf("[Схема]"));
  assert.ok(block.indexOf("[Бэкенд]") < block.indexOf("Остальные страницы (оглавление):"));
  assert.ok(block.indexOf("Остальные страницы (оглавление):") < block.indexOf("[Что строим]"));
  assert.ok(block.includes("положи её новую версию в /x/kb-out/T-1/<id-страницы>.md"));
  assert.ok(!kbPromptBlock(r).includes("kb-out"), "без kbOut — без блока правок");
});

test("порядок по scope: ничего не совпало — обычное оглавление без first/rest", async (t) => {
  const s = setup(t);
  s.page({ sources: ["docs"] });
  const r = await exportKb(s.db, s.pid, s.dir, { scope: ["app/server"], role: "qa" });
  assert.ok(r);
  assert.equal(r.first, undefined);
  assert.equal(r.rest, undefined);
  assert.ok(kbPromptBlock(r).includes(`Оглавление:\n${r.toc}`));
  const none = await exportKb(s.db, s.pid, s.dir, { scope: [], role: null });
  assert.equal(none?.first, undefined);
});

test("без живых страниц: null, папка удалена; страница из корзины не выгружается", async (t) => {
  const s = setup(t);
  const p = s.page({});
  updatePageRow(s.db, p.id, { deleted: S0 });
  fs.mkdirSync(s.dir, { recursive: true });
  fs.writeFileSync(path.join(s.dir, "INDEX.md"), "старый");
  assert.equal(await exportKb(s.db, s.pid, s.dir), null);
  assert.ok(!fs.existsSync(s.dir));
});
