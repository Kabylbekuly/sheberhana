import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, KB_OWNER } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertPlan } from "../src/db/plans.ts";
import { getPage, listVersions } from "../src/db/kb.ts";
import { BoardError } from "../src/core/errors.ts";
import { createPage, trashPage, updatePage } from "../src/kb/pages.ts";
import {
  acceptAllProposals,
  acceptProposal,
  collectKbProposals,
  listPlanProposals,
  parseProposalFile,
  proposalView,
  rejectProposal,
} from "../src/kb/proposals.ts";

const OWNER = { name: KB_OWNER, kind: "owner" as const };

function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-kbp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-11-26 10:00").id;
  const other = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other" }), "2026-11-26 10:00").id;
  const plan = insertPlan(db, { project_id: pid, goal: "цель", engine: "fake", max_turns: 10, created: "2026-11-26 10:00:00" });
  const req = createPage(db, pid, { title: "Требования", kind: "requirements", body: "Должно работать\n" }, OWNER);
  const dir = path.join(root, "kb");
  fs.mkdirSync(dir);
  const put = (name: string, text: string) => fs.writeFileSync(path.join(dir, name), text);
  return { db, pid, other, plan, req, dir, put };
}

async function rejects(fn: () => unknown, code: string, re?: RegExp) {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof BoardError, String(e));
    assert.equal(e.code, code);
    if (re) assert.match(e.message, re);
    return true;
  });
}

test("parseProposalFile: правка, новая страница, ошибки", () => {
  const edit = parseProposalFile("---\npage: 3\ntitle: Т\nkind: decisions\nparent: \nversion: 2\n---\nтело\nещё\n");
  assert.deepEqual(edit, { page: 3, title: "Т", kind: "decisions", parent: null, version: 2, body: "тело\nещё\n" });

  const fresh = parseProposalFile("﻿---\r\ntitle: Новая\r\nparent: 5\r\n---\r\nтекст");
  assert.deepEqual(fresh, { page: null, title: "Новая", kind: null, parent: 5, version: null, body: "текст" });

  for (const [text, re] of [
    ["просто текст", /нет шапки/],
    ["---\ntitle: x\n", /нет шапки/],
    ["---\nkind: free\n---\nтело", /без title/],
    ["---\npage: abc\n---\n", /page/],
    ["---\ntitle: x\nkind: weird\n---\n", /kind/],
  ] as const) {
    const r = parseProposalFile(text);
    assert.ok("error" in r, text);
    assert.match(r.error, re);
  }
});

test("collectKbProposals: правка, новая, пропуск без изменений, ошибки с путём kb/", async (t) => {
  const s = setup(t);
  const foreign = createPage(s.db, s.other, { title: "Чужая", kind: "free" }, OWNER);
  const gone = createPage(s.db, s.pid, { title: "Удалена", kind: "free" }, OWNER);
  trashPage(s.db, s.pid, gone.id, OWNER);

  s.put("req.md", `---\npage: ${s.req.id}\nversion: 1\n---\nДолжно работать\nИ быстро\n`);
  s.put("same.md", `---\npage: ${s.req.id}\ntitle: Требования\nkind: requirements\nversion: 1\n---\nДолжно работать\n`);
  s.put("new.md", `---\ntitle: Глоссарий\nparent: ${s.req.id}\n---\nСлово — значение\n`);
  s.put("bad.md", "без шапки\n");
  s.put("foreign.md", `---\npage: ${foreign.id}\n---\nx\n`);
  s.put("gone.md", `---\npage: ${gone.id}\n---\nx\n`);
  s.put("notitle.md", "---\nkind: free\n---\nx\n");
  s.put("orphan.md", `---\ntitle: Сирота\nparent: ${foreign.id}\n---\nx\n`);
  s.put("skip.txt", "не md");

  const r = await collectKbProposals(s.db, s.plan, s.dir);
  assert.deepEqual(r.created.map((p) => p.file), ["kb/new.md", "kb/req.md"]);
  assert.deepEqual(r.errors.map((e) => e.file).sort(), ["kb/bad.md", "kb/foreign.md", "kb/gone.md", "kb/notitle.md", "kb/orphan.md"]);
  assert.match(r.errors.find((e) => e.file === "kb/gone.md")!.text, /корзин/);

  const [fresh, edit] = r.created;
  assert.equal(fresh!.page_id, null);
  assert.equal(fresh!.kind, "free");
  assert.equal(fresh!.parent_id, s.req.id);
  assert.equal(fresh!.base_version, null);
  assert.equal(edit!.page_id, s.req.id);
  assert.equal(edit!.title, "Требования");
  assert.equal(edit!.kind, "requirements");
  assert.equal(edit!.base_version, 1);
  assert.equal(edit!.status, "pending");
  assert.equal(edit!.plan_id, s.plan.id);

  // нет папки — пусто
  assert.deepEqual(await collectKbProposals(s.db, s.plan, path.join(s.dir, "нет")), { created: [], errors: [] });
});

test("proposalView: разница против текущей версии и stale", async (t) => {
  const s = setup(t);
  s.put("req.md", `---\npage: ${s.req.id}\nversion: 1\n---\nДолжно работать\nИ быстро\n`);
  s.put("new.md", "---\ntitle: Новая\n---\nа\nб");
  await collectKbProposals(s.db, s.plan, s.dir);
  const views = listPlanProposals(s.db, s.plan.id);
  const edit = views.find((v) => v.page_id !== null)!;
  assert.equal(edit.stale, false);
  assert.equal(edit.current!.version, 1);
  assert.deepEqual(
    edit.diff.filter((d) => d.op !== "same").map((d) => [d.op, d.text]),
    [["add", "И быстро"]],
  );
  const fresh = views.find((v) => v.page_id === null)!;
  assert.equal(fresh.current, null);
  assert.equal(fresh.stale, false);
  assert.deepEqual(fresh.diff, [{ op: "add", text: "а" }, { op: "add", text: "б" }]);

  updatePage(s.db, s.pid, s.req.id, { body: "Другое\n" }, OWNER);
  const again = proposalView(s.db, edit);
  assert.equal(again.stale, true);
  assert.equal(again.current!.version, 2);
});

test("acceptProposal: правка — новая версия от lead, новая — страница; повтор — conflict", async (t) => {
  const s = setup(t);
  s.put("a.md", `---\npage: ${s.req.id}\nversion: 1\n---\nНовый текст\n`);
  s.put("b.md", `---\ntitle: Решения\nkind: decisions\nparent: ${s.req.id}\n---\nВыбрали SQLite\n`);
  const { created } = await collectKbProposals(s.db, s.plan, s.dir);
  const [edit, fresh] = created;

  // страница изменилась после выгрузки — принимаем всё равно
  updatePage(s.db, s.pid, s.req.id, { body: "Ручная правка\n" }, OWNER);
  const d1 = acceptProposal(s.db, s.pid, edit!.id);
  assert.equal(d1.proposal.status, "accepted");
  assert.ok(d1.proposal.decided);
  assert.equal(d1.page!.body, "Новый текст\n");
  assert.equal(d1.page!.version, 3);
  assert.equal(d1.page!.updated_by, "lead");
  assert.equal(d1.page!.updated_by_kind, "agent");
  const v = listVersions(s.db, s.req.id)[0]!;
  assert.equal(v.author, "lead");
  assert.equal(v.author_kind, "agent");
  assert.equal(v.note, `правка из плана №${s.plan.id}`);

  const d2 = acceptProposal(s.db, s.pid, fresh!.id);
  assert.equal(d2.page!.title, "Решения");
  assert.equal(d2.page!.kind, "decisions");
  assert.equal(d2.page!.parent_id, s.req.id);
  assert.equal(d2.page!.updated_by_kind, "agent");
  assert.ok(getPage(s.db, d2.page!.id));

  await rejects(() => acceptProposal(s.db, s.pid, edit!.id), "conflict", /принято/);
  await rejects(() => rejectProposal(s.db, s.pid, fresh!.id), "conflict");
  await rejects(() => acceptProposal(s.db, s.other, edit!.id), "not_found");
  await rejects(() => acceptProposal(s.db, s.pid, 9999), "not_found");
});

test("rejectProposal и страница в корзине", async (t) => {
  const s = setup(t);
  s.put("a.md", `---\npage: ${s.req.id}\n---\nВариант А\n`);
  s.put("b.md", `---\npage: ${s.req.id}\n---\nВариант Б\n`);
  const { created } = await collectKbProposals(s.db, s.plan, s.dir);
  const [a, b] = created;
  const r = rejectProposal(s.db, s.pid, a!.id);
  assert.equal(r.proposal.status, "rejected");
  assert.equal(r.page, null);
  assert.equal(getPage(s.db, s.req.id)!.version, 1);
  await rejects(() => acceptProposal(s.db, s.pid, a!.id), "conflict", /отклонено/);

  trashPage(s.db, s.pid, s.req.id, OWNER);
  await rejects(() => acceptProposal(s.db, s.pid, b!.id), "conflict", /в корзине/);
  assert.equal(listPlanProposals(s.db, s.plan.id).find((p) => p.id === b!.id)!.status, "pending");
});

test("parseProposalFile: role и sources из шапки; без них полей нет; длинная роль — ошибка", () => {
  const r = parseProposalFile("---\ntitle: API\nrole: backend\nsources: app/server/src/api,  README.md ,\n---\nтело");
  assert.ok(!("error" in r));
  assert.equal(r.role, "backend");
  assert.deepEqual(r.sources, ["app/server/src/api", "README.md"]);
  const plain = parseProposalFile("---\ntitle: T\n---\n");
  assert.ok(!("error" in plain));
  assert.equal("role" in plain, false);
  assert.equal("sources" in plain, false);
  const bad = parseProposalFile(`---\ntitle: T\nrole: ${"x".repeat(61)}\n---\n`);
  assert.ok("error" in bad && /role/.test(bad.error));
});

test("collectKbProposals: роль запуска перекрывает шапку, приставка файла; принятие переносит роль и источники на страницу", async (t) => {
  const s = setup(t);
  s.put("a.md", "---\ntitle: Архитектура\nrole: other\nsources: app/server\n---\nтекст\n");
  s.put("b.md", `---\npage: ${s.req.id}\nversion: 1\n---\nНовые требования\n`);
  s.put("c.md", "---\ntitle: Без роли\n---\nx\n");
  const res = await collectKbProposals(s.db, s.plan, s.dir, { role: "architect", prefix: "architecture/kb" });
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.created.map((p) => [p.file, p.role, p.sources ?? []]), [
    ["architecture/kb/a.md", "architect", ["app/server"]],
    ["architecture/kb/b.md", "architect", []],
    ["architecture/kb/c.md", "architect", []],
  ]);

  const created = acceptProposal(s.db, s.pid, res.created[0]!.id).page!;
  assert.equal(created.role, "architect");
  assert.deepEqual(created.sources, ["app/server"]);
  assert.equal(created.updated_by, "architect");
  const edited = acceptProposal(s.db, s.pid, res.created[1]!.id).page!;
  assert.equal(edited.role, "architect");
  assert.equal(edited.body, "Новые требования\n");
  assert.equal(listVersions(s.db, s.req.id)[0]!.author, "architect");
});

test("collectKbProposals без опций: роль из шапки, у lead-предложения роли нет и автор — lead", async (t) => {
  const s = setup(t);
  s.put("a.md", "---\ntitle: С ролью\nrole: writer\n---\nтекст\n");
  s.put("b.md", "---\ntitle: Без роли\n---\nтекст\n");
  const res = await collectKbProposals(s.db, s.plan, s.dir);
  // у предложения без роли полей role и sources нет — как до миграции 40
  assert.deepEqual(res.created.map((p) => [p.file, p.role]), [["kb/a.md", "writer"], ["kb/b.md", undefined]]);
  assert.equal("sources" in res.created[1]!, false);
  const page = acceptProposal(s.db, s.pid, res.created[1]!.id).page!;
  assert.equal(page.role, null);
  assert.equal(page.updated_by, "lead");
});

test("acceptAllProposals: принимает ждущие, страница в корзине — в failed и ждёт; чужой проект не трогается", async (t) => {
  const s = setup(t);
  s.put("a.md", "---\ntitle: Новая\n---\nтекст\n");
  s.put("b.md", `---\npage: ${s.req.id}\n---\nправка\n`);
  s.put("c.md", "---\ntitle: Отклонена\n---\nтекст\n");
  const res = await collectKbProposals(s.db, s.plan, s.dir);
  rejectProposal(s.db, s.pid, res.created[2]!.id);
  trashPage(s.db, s.pid, s.req.id, OWNER);
  assert.deepEqual(acceptAllProposals(s.db, s.other, s.plan.id), { accepted: [], failed: [] });
  const all = acceptAllProposals(s.db, s.pid, s.plan.id);
  assert.deepEqual(all.accepted.map((d) => d.proposal.id), [res.created[0]!.id]);
  assert.equal(all.failed.length, 1);
  assert.equal(all.failed[0]!.id, res.created[1]!.id);
  assert.match(all.failed[0]!.error, /в корзине/);
  assert.deepEqual(listPlanProposals(s.db, s.plan.id).map((p) => p.status), ["accepted", "pending", "rejected"]);
  s.db.prepare("UPDATE plans SET status = 'ready' WHERE id = ?").run(s.plan.id);
  const empty = insertPlan(s.db, { project_id: s.pid, goal: "пусто", engine: "fake", max_turns: 10, created: "2026-11-26 10:00:00" });
  assert.deepEqual(acceptAllProposals(s.db, s.pid, empty.id), { accepted: [], failed: [] });
});
