import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, KB_OWNER, KbPageSchema, KbProposalSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import {
  getKbUpkeepMode,
  getPage,
  insertPage,
  listTaskProposals,
  listVersions,
  setKbUpkeepMode,
  updatePageRow,
} from "../src/db/kb.ts";
import type { NewKbPage } from "../src/db/kb.ts";
import { updatePage } from "../src/kb/pages.ts";
import { acceptProposal, listTaskKbProposals } from "../src/kb/proposals.ts";
import { applyTaskKbOut, kbOutDir, pathsOverlap, touchesSources, upkeepNote } from "../src/kb/upkeep.ts";

const S0 = "2026-11-28 10:00:00";
const ID = "SPR-1-SERVER-KB_OUT";

function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-kbup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-11-28 10:00").id;
  const page = (extra: Partial<NewKbPage> = {}) =>
    insertPage(db, {
      project_id: pid,
      parent_id: null,
      kind: "free",
      title: "Страница",
      body: "Старый текст\n",
      position: 0,
      author: KB_OWNER,
      author_kind: "owner",
      created: S0,
      ...extra,
    });
  const dir = path.join(root, "kb-out", ID);
  const out = (name: string, text: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  };
  const run = (changed: string[] = [], extra: { mode?: "apply" | "propose" } = {}) =>
    applyTaskKbOut(db, { projectId: pid, taskId: ID, dir, changed, author: "dev-1", ...extra });
  return { db, pid, page, dir, out, run };
}

const head = (id: number, version: number, title = "Страница") =>
  `---\npage: ${id}\ntitle: ${title}\nkind: free\nparent: \nversion: ${version}\n---\n`;

test("пути: совпадение, папка и файл в ней, соседние имена не пересекаются, корень — со всем", () => {
  assert.ok(pathsOverlap("app/server/src", "app/server/src/kb/export.ts"));
  assert.ok(pathsOverlap("app/server/src/kb/export.ts", "app/server/src/"));
  assert.ok(pathsOverlap("./README.md", "README.md"));
  assert.ok(!pathsOverlap("app/server", "app/server-old/x.ts"));
  assert.ok(!pathsOverlap("app/web", "app/server/src/a.ts"));
  assert.ok(pathsOverlap(".", "anything"));
  assert.ok(!touchesSources([], ["a"]));
  assert.ok(!touchesSources(undefined, ["a"]));
  assert.ok(touchesSources(["docs", "app/shared/src"], ["app/shared/src/kb.ts"]));
});

test("kbOutDir — рядом с файлами задач: <repo>-wt/.tasks/kb-out/<ID>", () => {
  assert.equal(kbOutDir("/x/proj", ID), path.join("/x/proj-wt", ".tasks", "kb-out", ID));
});

test("apply: файл с шапкой — новая версия от исполнителя с заметкой «по [[ID]]», папка удалена", async (t) => {
  const s = setup(t);
  const p = s.page({ sources: ["app/server/src/db"] });
  s.out(`${p.id}.md`, `${head(p.id, 1)}Новый текст\n`);
  const r = await s.run(["app/server/src/db/kb.ts"]);
  assert.deepEqual(r, { applied: [p.id], proposed: [], stale: [], errors: [] });
  const page = getPage(s.db, p.id)!;
  assert.equal(page.version, 2);
  assert.equal(page.body, "Новый текст\n");
  assert.equal(page.updated_by, "dev-1");
  assert.equal(page.updated_by_kind, "agent");
  assert.equal(page.stale_by, undefined);
  const v = listVersions(s.db, p.id)[0]!;
  assert.equal(v.note, `по [[${ID}]]`);
  assert.equal(v.author, "dev-1");
  assert.ok(!fs.existsSync(s.dir));
  // повторный вызов: папки нет — новой версии нет
  assert.deepEqual(await s.run(), { applied: [], proposed: [], stale: [], errors: [] });
  assert.equal(getPage(s.db, p.id)!.version, 2);
});

test("файл без шапки: тело целиком, номер страницы из имени page-<id>.md", async (t) => {
  const s = setup(t);
  const p = s.page();
  s.out(`page-${p.id}.md`, "Целиком\n");
  const r = await s.run();
  assert.deepEqual(r.applied, [p.id]);
  assert.equal(getPage(s.db, p.id)!.body, "Целиком\n");
});

test("страница с затронутыми источниками без правки — «устарела»; прочие не тронуты; новая версия снимает пометку", async (t) => {
  const s = setup(t);
  const touched = s.page({ title: "Схема", sources: ["app/server/src/db"] });
  const other = s.page({ title: "Сайт", sources: ["app/web"] });
  const plain = s.page({ title: "Без источников" });
  const r = await s.run(["app/server/src/db/migrations.ts", "README.md"]);
  assert.deepEqual(r, { applied: [], proposed: [], stale: [touched.id], errors: [] });
  const page = getPage(s.db, touched.id)!;
  assert.equal(page.stale_by, ID);
  assert.equal(KbPageSchema.parse(page).stale_by, ID);
  assert.equal(page.version, 1, "пометка — не новая версия");
  assert.equal(getPage(s.db, other.id)!.stale_by, undefined);
  assert.equal(getPage(s.db, plain.id)!.stale_by, undefined);
  assert.equal(upkeepNote(r, (id) => getPage(s.db, id)!.title), "база знаний после влития — устарели (источники изменены без правки): «Схема»");

  // владелец поправил страницу — пометка снята
  updatePage(s.db, s.pid, touched.id, { body: "Свежая" }, { name: KB_OWNER, kind: "owner" });
  assert.equal(getPage(s.db, touched.id)!.stale_by, undefined);
});

test("правка совпала с текущей версией: не новая версия, не «устарела», старая пометка снята", async (t) => {
  const s = setup(t);
  const p = s.page({ sources: ["src"] });
  updatePageRow(s.db, p.id, { stale_by: "SPR-1-SERVER-OLD" });
  s.out(`${p.id}.md`, `${head(p.id, 1)}Старый текст\n`);
  const r = await s.run(["src/a.ts"]);
  assert.deepEqual(r, { applied: [], proposed: [], stale: [], errors: [] });
  const page = getPage(s.db, p.id)!;
  assert.equal(page.version, 1);
  assert.equal(page.stale_by, undefined);
});

test("propose: правка идёт предложением с task_id; принятие — версия «по [[ID]]»", async (t) => {
  const s = setup(t);
  const p = s.page({ sources: ["src"] });
  setKbUpkeepMode(s.db, s.pid, "propose");
  assert.equal(getKbUpkeepMode(s.db, s.pid), "propose");
  s.out(`${p.id}.md`, `${head(p.id, 1, "Новое имя")}Предложено\n`);
  const r = await s.run(["src/a.ts"]);
  assert.deepEqual(r, { applied: [], proposed: [p.id], stale: [], errors: [] });
  assert.equal(getPage(s.db, p.id)!.version, 1);
  assert.equal(getPage(s.db, p.id)!.stale_by, undefined, "правка ждёт решения — страница не «устарела»");
  const [prop] = listTaskProposals(s.db, s.pid, ID);
  assert.ok(prop);
  KbProposalSchema.parse(prop);
  assert.equal(prop.task_id, ID);
  assert.equal(prop.plan_id, 0);
  assert.equal(prop.file, `kb-out/${p.id}.md`);
  assert.equal(prop.title, "Новое имя");
  assert.equal(prop.base_version, 1);
  assert.equal(listTaskKbProposals(s.db, s.pid, ID)[0]!.stale, false);

  const d = acceptProposal(s.db, s.pid, prop.id);
  assert.equal(d.page!.version, 2);
  assert.equal(d.page!.body, "Предложено\n");
  assert.equal(d.page!.title, "Новое имя");
  assert.equal(listVersions(s.db, p.id)[0]!.note, `по [[${ID}]]`);
});

test("apply, но страница изменилась после выгрузки (версия в шапке старая) — предложение, а не перезапись", async (t) => {
  const s = setup(t);
  const p = s.page();
  updatePage(s.db, s.pid, p.id, { body: "Правка владельца\n" }, { name: KB_OWNER, kind: "owner" });
  s.out(`${p.id}.md`, `${head(p.id, 1)}Правка исполнителя\n`);
  const r = await s.run([], { mode: "apply" });
  assert.deepEqual(r.proposed, [p.id]);
  assert.equal(getPage(s.db, p.id)!.body, "Правка владельца\n");
  assert.equal(listTaskKbProposals(s.db, s.pid, ID)[0]!.stale, true);
});

test("ошибки файлов не мешают остальным: чужая страница, корзина, новая страница, плохое имя", async (t) => {
  const s = setup(t);
  const good = s.page();
  const trashed = s.page({ title: "В корзине" });
  updatePageRow(s.db, trashed.id, { deleted: S0 });
  s.out(`${good.id}.md`, "Хорошо\n");
  s.out("999.md", "нет такой\n");
  s.out(`${trashed.id}.md`, "в корзину\n");
  s.out("new.md", "---\ntitle: Новая\n---\nтекст\n");
  s.out("notes.md", "просто заметка\n");
  s.out("skip.txt", "не md");
  const r = await s.run();
  assert.deepEqual(r.applied, [good.id]);
  assert.equal(r.errors.length, 4, r.errors.join("\n"));
  assert.ok(r.errors.some((e) => e.startsWith("kb-out/999.md: страница 999 не найдена")));
  assert.ok(r.errors.some((e) => e.includes("в корзине")));
  assert.ok(r.errors.some((e) => e.startsWith("kb-out/new.md: новые страницы из задачи не заводятся")));
  assert.ok(r.errors.some((e) => e.startsWith("kb-out/notes.md: имя файла")));
  assert.match(upkeepNote(r, (id) => getPage(s.db, id)!.title), /обновлены: «Страница»; не применено: /);
});

test("пустые данные: папки нет, файлов не меняли — ничего; заметки нет", async (t) => {
  const s = setup(t);
  s.page({ sources: ["src"] });
  const r = await s.run();
  assert.deepEqual(r, { applied: [], proposed: [], stale: [], errors: [] });
  assert.equal(upkeepNote(r, String), "");
  assert.equal(getKbUpkeepMode(s.db, s.pid), "apply", "по умолчанию — сразу");
});
