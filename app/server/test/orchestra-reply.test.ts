import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { EngineEvent, OrchestraRole, ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import {
  insertOrchestra,
  insertOrchestraMessage,
  insertOrchestraRole,
  listOrchestraMessages,
} from "../src/db/orchestra.ts";
import { getRun } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { renderChat } from "../src/orchestra/chat-file.ts";
import { parseQuorumVerdict, replyFileName, replyTurn } from "../src/orchestra/reply.ts";
import type { ReplyDeps } from "../src/orchestra/reply.ts";

type T = { after: (fn: () => void | Promise<void>) => void };

test("вердикт: только отдельный ACK и OBJECTION с известным разделом и непустой правкой", () => {
  assert.deepEqual(parseQuorumVerdict(" ACK \n"), { kind: "ACK" });
  assert.deepEqual(parseQuorumVerdict("OBJECTION: contract: GET /feed\nтаблица feed"),
    { kind: "OBJECTION", section: "contract", text: "GET /feed\nтаблица feed" });
  assert.deepEqual(parseQuorumVerdict("OBJECTION: ТЗ: Поиск"), { kind: "OBJECTION", section: "spec", text: "Поиск" });
  for (const text of ["ACK, но есть вопрос", "не ACK", "OBJECTION: contract:", "OBJECTION: unknown: x"]) {
    assert.equal(parseQuorumVerdict(text), null);
  }
});

const USAGE: EngineEvent = {
  type: "usage",
  status: "ok",
  turns: 1,
  input: 1,
  output: 1,
  cache_read: 0,
  cache_write: 0,
  cost_usd: 0.01,
  model: "fake-1",
};

/** Поддельный движок: пишет в outDir то, что вернёт `content` (null — ничего не пишет). */
function adapter(content: (job: EngineJob) => string | null, seen: EngineJob[] = []): EngineAdapter {
  return {
    name: "fake",
    async *run(job) {
      seen.push(job);
      const text = content(job);
      if (text !== null && job.outDir) {
        const m = /reply-\d+-[a-z0-9-]+\.json/.exec(job.prompt);
        fs.writeFileSync(path.join(job.outDir, m![0]), text);
      }
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
}

function setup(t: T, content: (job: EngineJob) => string | null, seen: EngineJob[] = []) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-orch-reply-")));
  const repo = path.join(root, "repo");
  const dir = path.join(root, "turn");
  fs.mkdirSync(repo);
  const db = openDb(":memory:");
  const project = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-11-27 10:00");
  const { orchestra, build } = insertOrchestra(db, { project_id: project.id, goal: "Сделать трекер", created: "2026-11-27 10:00:00" });
  const role = (key: string, title: string): OrchestraRole =>
    insertOrchestraRole(db, {
      build_id: build.id,
      key,
      title,
      rights: "lead",
      phase: "build",
      instruction: `Инструкция роли ${key}`,
      knowledge: ["docs/PLAN.md", "kb:7"],
    });
  const cto = role("cto", "CTO");
  const dev = role("dev", "Разработчик");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  const ctrl = new AbortController();
  const deps: ReplyDeps = {
    db,
    bus,
    project: { id: project.id, path: repo, main_branch: "main" },
    dir,
    kbDir: path.join(root, "kb"),
    engineFor: () => ({ adapter: adapter(content, seen), engine: "fake", model: "fake-1", agent: "orch" }),
    signal: ctrl.signal,
  };
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { db, deps, build, orchestra, cto, dev, events, dir, seen };
}

const FULL = JSON.stringify({
  text: "Предлагаю SQLite.",
  to: ["dev"],
  decisions: ["Берём SQLite"],
  tasks: [{ to: "dev", text: "Опиши схему" }],
  questions: [
    { to: "owner", text: "Какой срок?", blocking: true },
    { to: "dev", text: "Хватит ли недели?", blocking: false },
  ],
});

test("chat.md: цель, участники, сообщения с номером, раундом, автором, адресатом и видом", () => {
  const roles = [
    { role: { key: "cto", title: "CTO", rights: "lead" } as OrchestraRole, model: "opus" },
    { role: { key: "dev", title: "Разработчик", rights: "worker" } as OrchestraRole },
  ];
  const msg = (id: number, over: Record<string, unknown>) => ({
    id,
    build_id: 1,
    author: "cto",
    to: [],
    kind: "message",
    text: "Текст",
    reply_to: null,
    blocking: false,
    round: 1,
    run_id: null,
    created: "2026-11-27 10:00:00",
    ...over,
  });
  const md = renderChat({
    goal: "Сделать трекер",
    participants: roles,
    messages: [
      msg(1, { author: "owner", text: "Начнём\nсначала" }),
      msg(2, { to: ["dev"], text: "Привет" }),
      msg(3, { kind: "decision", text: "Берём SQLite", reply_to: 2 }),
      msg(4, { kind: "task", to: ["dev"], text: "Опиши схему", reply_to: 2 }),
      msg(5, { kind: "question", to: ["owner"], text: "Срок?", blocking: true, round: 2, reply_to: 2 }),
      msg(6, { author: "orchestrator", kind: "system", text: "dev не ответила: файл ответа не создан" }),
    ] as never,
  });
  assert.match(md, /^# Чат оркестра/);
  assert.ok(md.indexOf("## Цель") < md.indexOf("## Участники") && md.indexOf("## Участники") < md.indexOf("## Сообщения"));
  assert.match(md, /Сделать трекер/);
  assert.match(md, /- @cto — CTO · opus \(права: lead\)/);
  assert.match(md, /### №1 · раунд 1 · Владелец\nвид: сообщение · кому: всем\n\n> Начнём\n> сначала/);
  assert.match(md, /### №2 · раунд 1 · CTO · opus\nвид: сообщение · кому: @dev/);
  assert.match(md, /### ▶ №3 · раунд 1 · CTO · opus\nвид: РЕШЕНИЕ/);
  assert.match(md, /### ▶ №4 .*\nвид: ПОРУЧЕНИЕ · кому: @dev · в ответ на №2/);
  assert.match(md, /### ▶ №5 · раунд 2 .*\nвид: ВОПРОС · кому: @owner · блокирует: да/);
  assert.match(md, /### №6 · раунд 1 · Оркестр\nвид: система/);
  assert.match(renderChat({ goal: "Ц", participants: [], messages: [] }), /Сообщений пока нет/);
});

test("replyTurn: файл чата, подсказка, разбор ответа со всеми видами, reply_to, run_id и события", async (t) => {
  const seen: EngineJob[] = [];
  const s = setup(t, () => FULL, seen);
  insertOrchestraMessage(s.db, { build_id: s.build.id, author: "owner", kind: "message", text: "Начнём", round: 1, created: "2026-11-27 10:01:00" });

  const res = await replyTurn(s.deps, { build: s.build, role: s.cto, about: "выбор хранилища" });

  assert.equal(res.answered, true);
  assert.deepEqual(res.messages.map((m) => m.kind), ["message", "decision", "task", "question", "question"]);
  const [main, decision, task, q1, q2] = res.messages;
  assert.equal(main!.author, "cto");
  assert.equal(main!.round, 1);
  assert.deepEqual(main!.to, ["dev"]);
  assert.equal(main!.reply_to, null);
  for (const m of [decision!, task!, q1!, q2!]) assert.equal(m.reply_to, main!.id);
  assert.deepEqual(task!.to, ["dev"]);
  assert.deepEqual(q1!.to, ["owner"]);
  assert.equal(q1!.blocking, true);
  assert.equal(q2!.blocking, false);
  assert.ok(res.run_id !== null);
  for (const m of res.messages) assert.equal(m.run_id, res.run_id);
  assert.equal(getRun(s.db, res.run_id!)?.status, "ok");

  // в базе то же, что вернули
  assert.equal(listOrchestraMessages(s.db, s.build.id).length, 6);
  // событие на каждое сообщение
  const evs = s.events.filter((e) => e.type === "orchestra.message");
  assert.equal(evs.length, 5);
  assert.equal(evs[0]!.type === "orchestra.message" && evs[0]!.build, 1);

  // chat.md выгружен до запуска и содержит начальное сообщение
  const chat = fs.readFileSync(path.join(s.dir, "chat.md"), "utf8");
  assert.match(chat, /Сделать трекер/);
  assert.match(chat, /Владелец/);
  assert.match(chat, /Начнём/);

  // подсказка
  const job = seen[0]!;
  assert.equal(job.outDir, s.dir);
  assert.match(job.prompt, /Инструкция роли cto/);
  assert.match(job.prompt, /В этом чате ты CTO \(@cto/);
  assert.match(job.prompt, /выбор хранилища/);
  assert.ok(job.prompt.includes(path.join(s.dir, "chat.md")));
  assert.ok(job.prompt.includes(path.join(s.dir, replyFileName(1, "cto"))));
  assert.ok(job.prompt.includes("page-7.md"));
  assert.ok(job.prompt.includes(path.join(s.deps.project.path, "docs/PLAN.md")));
});

test("replyTurn: неверный адресат отбрасывается с пометкой, остальное сохраняется", async (t) => {
  const s = setup(
    t,
    () =>
      JSON.stringify({
        text: "Мнение",
        to: ["ghost", "dev", "cto"],
        tasks: [{ to: "nobody", text: "Потерянное" }],
        questions: [{ to: "ghost", text: "Кому?" }],
        decisions: ["Решили"],
      }),
  );
  const res = await replyTurn(s.deps, { build: s.build, role: s.cto, about: "тест", round: 2 });
  assert.equal(res.answered, true);
  assert.deepEqual(res.messages.map((m) => m.kind), ["message", "decision", "system"]);
  assert.deepEqual(res.messages[0]!.to, ["dev"]);
  assert.equal(res.messages[0]!.round, 2);
  const note = res.messages[2]!;
  assert.equal(note.author, "orchestrator");
  assert.match(note.text, /ghost/);
  assert.match(note.text, /nobody/);
  assert.match(note.text, /Потерянное/);
  assert.equal(res.messages.filter((m) => m.kind === "task" || m.kind === "question").length, 0);
});

test("replyTurn: сломанный, пустой и отсутствующий файл — system «не ответила», чат не падает", async (t) => {
  const cases: [string | null, RegExp][] = [
    ["{не json", /не JSON/],
    ["", /пуст/],
    [null, /не создан/],
    [JSON.stringify({ to: ["dev"] }), /неверный ответ — text/],
    [JSON.stringify({ text: "x".repeat(4001) }), /4000/],
  ];
  for (const [content, re] of cases) {
    const s = setup(t, () => content);
    const res = await replyTurn(s.deps, { build: s.build, role: s.cto, about: "тест" });
    assert.equal(res.answered, false, String(content));
    assert.equal(res.messages.length, 1);
    const m = res.messages[0]!;
    assert.equal(m.kind, "system");
    assert.equal(m.author, "orchestrator");
    assert.match(m.text, /^CTO не ответила: /);
    assert.match(m.text, re);
    assert.equal(m.run_id, res.run_id);
    assert.equal(s.events.filter((e) => e.type === "orchestra.message").length, 1);
  }
});

test("replyTurn: движок упал — system, а не исключение; повторный ход не берёт старый файл", async (t) => {
  let n = 0;
  const s = setup(t, () => {
    n += 1;
    return n === 1 ? JSON.stringify({ text: "Первый" }) : null;
  });
  const first = await replyTurn(s.deps, { build: s.build, role: s.cto, about: "а" });
  assert.equal(first.answered, true);
  // второй ход в ту же папку и тот же раунд: старый файл удалён, нового нет
  const second = await replyTurn(s.deps, { build: s.build, role: s.cto, about: "б" });
  assert.equal(second.answered, false);
  assert.match(second.messages[0]!.text, /не создан/);

  const boom = setup(t, () => "{}");
  boom.deps.engineFor = () => {
    throw new Error("нет движка");
  };
  const res = await replyTurn(boom.deps, { build: boom.build, role: boom.cto, about: "в" });
  assert.equal(res.answered, false);
  assert.match(res.messages[0]!.text, /CTO не ответила: нет движка/);
});
