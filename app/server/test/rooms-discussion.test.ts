import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { EngineEvent, MemberRole, ServerEvent } from "@sheberhana/shared";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { getDecision } from "../src/db/decisions.ts";
import { openDb } from "../src/db/index.ts";
import { listNotifications } from "../src/db/notifications.ts";
import { getPlan, insertPlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, addMessage, createTopic, ensureProjectRoom, getTopic, listMessages, listProposals, listVotes } from "../src/db/rooms.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import type { CaseActions } from "../src/rooms/agent-actions.ts";
import { callsForMessage } from "../src/rooms/dispatch.ts";
import { MAX_ROUNDS, discussionRun, discussionState, discussionStep, dueAt, stopReason } from "../src/rooms/discussion.ts";
import type { DiscussionDeps } from "../src/rooms/discussion.ts";
import { formatConclusion, parseConclusion } from "../src/rooms/discussion-actions.ts";
import { ROUND_BREAK_MS, startDiscussionFlow } from "../src/rooms/discussion-flow.ts";
import { acceptDiscussion, dropDiscussion, reworkDiscussion } from "../src/rooms/discussion-outcome.ts";
import { REPLY_FILE, THREAD_FILE } from "../src/rooms/prompt.ts";

// Обсуждение в чате команды (SPR-43-SERVER-DISCUSSION_FLOW) на поддельном движке: ведущий, раунды, предложения,
// голоса, итоги, сведение, вывод и «Принять».

type T = { after: (fn: () => void | Promise<void>) => void };

const usage: EngineEvent = { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, model: "fake-1" };

/** Ход для поддельного движка: роль, повод и текст файла треда. */
interface Turn {
  role: MemberRole;
  reason: string;
  thread: string;
  prompt: string;
}

type Script = (turn: Turn) => Record<string, unknown> | null;

const NOCASES: CaseActions = {
  takeTriage: () => assert.fail("не обращение"),
  needInfo: () => assert.fail("не обращение"),
  createTask: () => assert.fail("не обращение"),
  escalate: () => assert.fail("не обращение"),
};

function setup(t: T, script: Script, roles: MemberRole[] = ["analyst", "techlead", "dev"]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-room-disc-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const db = openDb(":memory:");
  const project = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-12-01 10:00");
  const room = ensureProjectRoom(db, project.id, "demo", "2026-12-01 10:00:00");
  const agents = new Map<MemberRole, number>();
  for (const role of ["moderator", ...roles] as MemberRole[]) {
    const a = insertAgent(db, { name: `${role}-fake`, role: "lead", engine: "fake", allowed_commands: [] });
    addMember(db, { room_id: room.id, kind: "agent", agent_id: a.id, role, on_duty: true });
    agents.set(role, a.id);
  }
  const topic = createTopic(db, {
    room_id: room.id,
    kind: "discussion",
    title: "Онбординг новых пользователей",
    author: "owner",
    brief: "Как сделать первый вход понятнее, без новых сервисов",
    time: "2026-12-01 10:00:00",
  });

  const clock = { now: new Date(2026, 11, 1, 10, 0, 0) };
  const turns: Turn[] = [];
  const fake: EngineAdapter = {
    name: "fake",
    async *run(job: EngineJob) {
      const role = /\(@(\w+), участник/.exec(job.prompt)![1] as MemberRole;
      const reason = /Повод: (.*)\.\n/.exec(job.prompt)![1]!;
      const thread = fs.readFileSync(path.join(job.outDir!, THREAD_FILE), "utf8");
      const turn = { role, reason, thread, prompt: job.prompt };
      turns.push(turn);
      const reply = script(turn);
      if (reply) fs.writeFileSync(path.join(job.outDir!, REPLY_FILE), JSON.stringify(reply));
      yield usage;
      yield { type: "end", exit_code: 0 };
    },
  };
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  const deps: DiscussionDeps = {
    db,
    bus,
    now: () => clock.now,
    run: discussionRun({ db, bus, dir: path.join(root, "turns"), engineFor: () => ({ adapter: fake, engine: "fake" }), cases: NOCASES, now: () => clock.now }),
  };
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const topicNow = () => getTopic(db, topic.id)!;
  const messages = () => listMessages(db, room.id, { topic_id: topic.id, limit: 1000 });
  return { db, bus, deps, room, topic, topicNow, messages, agents, turns, events, clock, project };
}

const round = (reason: string) => Number(/^раунд (\d+)/.exec(reason)?.[1] ?? 0);

test("сценарий: открыть → ведущий зовёт роли → 3 раунда с предложениями и голосами → итог → сведение до двух → вывод → «Принять» с задачами", async (t) => {
  const s = setup(t, (turn) => {
    const r = round(turn.reason);
    if (turn.role === "moderator") {
      if (turn.reason.startsWith("открытие")) return { text: "Позову аналитика, техлида и разработчика.", actions: [{ type: "invite", roles: ["analyst", "techlead", "dev"] }] };
      if (turn.reason.startsWith("раунд")) return { text: `Раунд ${r}.`, actions: [{ type: "floor", roles: ["analyst", "techlead", "dev"] }] };
      if (turn.reason.startsWith("промежуточный итог")) return { text: "На столе три идеи, спор о туре.", kind: "summary" };
      // сведение: объединить П-4 в П-3, отбросить П-2, попытаться «принять» самому, вывод
      return {
        text: "Свожу.",
        actions: [
          { type: "merge_proposals", from: 4, into: 3 },
          { type: "reject_proposal", num: 2 },
          { type: "reject_proposal", num: 2, reason: "дорого в поддержке" },
          { type: "accept" },
          { type: "conclude", decided: "Онбординг тремя шагами (П-1)", rejected: "Видео-тур (П-2): дорого", open: "Тексты — аналитик узнаёт", next: "Задача на три шага онбординга" },
        ],
      };
    }
    if (r === 1 && turn.role === "analyst") return { text: "Идея.", kind: "proposal", actions: [{ type: "propose", title: "Три шага вместо тура", pros: "быстро", cons: "мало" }] };
    // ходы раунда идут одновременно: в одном раунде предлагает один участник, чтобы номера П-N не зависели от порядка
    if (r === 2 && turn.role === "analyst") return { text: "Голосую.", actions: [{ type: "vote", num: 1, value: 1 }] };
    if (r === 2 && turn.role === "techlead") return { text: "Ещё идея.", actions: [{ type: "propose", title: "Видео-тур", body: "ролик на минуту" }, { type: "vote", num: 1, value: -1 }] };
    if (r === 3 && turn.role === "dev") return { text: "Отвечаю владельцу.", actions: [{ type: "propose", title: "Подсказки при наведении" }, { type: "vote", num: 1, value: 1 }] };
    if (r === 3 && turn.role === "analyst") return { text: "Близко.", actions: [{ type: "propose", title: "Подсказки на месте" }] };
    if (r === 3 && turn.role === "techlead") return { text: "Тур дорог.", actions: [{ type: "vote", num: 2, value: -1, reason: "дорого" }] };
    return { text: "Согласен." };
  });

  // открыть: ведущий — дежурный модератор, срок по умолчанию — 2 дня, «Заходят: …», тема в «идеях»
  assert.deepEqual(await discussionStep(s.deps, s.topic.id), { result: "opened" });
  let tp = s.topicNow();
  assert.equal(tp.owner, `agent:${s.agents.get("moderator")}`);
  assert.equal(tp.status, "ideas");
  assert.equal(tp.due, "2026-12-03 10:00:00");
  assert.ok(s.messages().some((m) => m.kind === "system" && m.text === "Заходят: Аналитик (@analyst), Техлид (@techlead), Разработчик (@dev)"));
  assert.match(s.turns[0]!.prompt, /"type": "invite"/);
  assert.ok(!s.turns[0]!.prompt.includes("Онбординг"), "название темы — в файле треда, не в промпте");

  // раунд 1 и 2
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "round");
  const r1 = s.turns.filter((x) => round(x.reason) === 1 && x.role !== "moderator").map((x) => x.role);
  assert.deepEqual(r1.sort(), ["analyst", "dev", "techlead"]);
  assert.match(s.turns.find((x) => x.role === "analyst")!.prompt, /"type": "propose"/);
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "round");

  // сообщение владельца @dev между раундами — разработчик отвечает первым в раунде 3
  addMessage(s.db, "owner", { room_id: s.room.id, topic_id: s.topic.id, text: "@dev а подсказки при наведении?", time: "2026-12-01 10:30:00" });
  const before = s.turns.length;
  const out3 = await discussionStep(s.deps, s.topic.id);
  assert.equal(out3.result, "round");
  assert.equal(out3.floor![0], "dev");
  const r3 = s.turns.slice(before);
  assert.equal(r3[0]!.role, "moderator");
  assert.match(r3[0]!.reason, /к @dev обратились люди/);
  assert.equal(r3[1]!.role, "dev", "к кому обратился владелец — отвечает первым");
  // предложения видны агенту в файле треда
  assert.match(r3[1]!.thread, /## Предложения/);
  assert.match(r3[1]!.thread, /> П-1 · Три шага вместо тура · open/);
  // после 3 раундов — промежуточный итог ведущего
  const summary = s.messages().find((m) => m.kind === "summary");
  assert.equal(summary?.author, `agent:${s.agents.get("moderator")}`);
  assert.equal(summary?.text, "На столе три идеи, спор о туре.");

  // предложения и голоса: −1 без причины отклонён; голоса агентов — с voter_kind agent
  const props = listProposals(s.db, s.topic.id);
  assert.deepEqual(
    props.map((p) => [p.num, p.title, p.author]),
    [
      [1, "Три шага вместо тура", `agent:${s.agents.get("analyst")}`],
      [2, "Видео-тур", `agent:${s.agents.get("techlead")}`],
      [3, "Подсказки при наведении", `agent:${s.agents.get("dev")}`],
      [4, "Подсказки на месте", `agent:${s.agents.get("analyst")}`],
    ],
  );
  const v1 = listVotes(s.db, props[0]!.id);
  assert.deepEqual(v1.map((v) => [v.value, v.voter_kind]).sort(), [[1, "agent"], [1, "agent"]]);
  assert.ok(s.messages().some((m) => m.kind === "system" && /действие отклонено: vote — неверные поля — reason: голос против без причины/.test(m.text)));
  const marks = discussionState(s.db, s.topicNow()).rounds;
  assert.deepEqual(marks.map((m) => [m.num, m.proposals]), [[1, 0], [2, 1], [3, 2]]);

  // срок вышел — ведущий переводит в сведение
  s.clock.now = new Date(2026, 11, 4, 10, 0, 0);
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "converge");
  tp = s.topicNow();
  assert.equal(tp.status, "converge");
  assert.ok(s.messages().some((m) => m.text === "статус: ideas → converge (срок обсуждения)"));

  // сведение до двух вариантов и вывод; «accept» от агента отклонён
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "concluded");
  tp = s.topicNow();
  assert.equal(tp.status, "conclusion");
  assert.deepEqual(parseConclusion(tp.conclusion!), {
    decided: "Онбординг тремя шагами (П-1)",
    rejected: "Видео-тур (П-2): дорого",
    open: "Тексты — аналитик узнаёт",
    next: "Задача на три шага онбординга",
  });
  const after = listProposals(s.db, s.topic.id);
  assert.deepEqual(
    after.map((p) => [p.num, p.status]),
    [
      [1, "open"],
      [2, "rejected"],
      [3, "open"],
      [4, "merged"],
    ],
  );
  assert.equal(after.filter((p) => p.status === "open").length, 2);
  assert.ok(s.messages().some((m) => /действие отклонено: accept — такого действия у агентов нет/.test(m.text)));
  assert.ok(s.messages().some((m) => /действие отклонено: reject_proposal — неверные поля — reason/.test(m.text)));
  const n = listNotifications(s.db, { project_id: s.project.id }).items;
  assert.ok(n.some((x) => x.kind === "ready_to_accept" && /вывод T-1 ждёт решения/.test(x.title)), "владелец получает уведомление");
  // события для сайта: переходы статуса, метки раундов
  assert.ok(s.events.some((e) => e.type === "room.topic" && e.topic.status === "conclusion"));
  assert.ok(s.events.some((e) => e.type === "room.message" && e.message.text.startsWith("раунд 3 · слово:")));

  // агент принять не может
  await assert.rejects(acceptDiscussion({ db: s.db }, s.topic.id, { next: "none", actor: `agent:${s.agents.get("moderator")}`, time: "2026-12-04 11:00:00" }), /только человек/);

  // «Принять» с задачами: решение в базе, план техлида
  const quick: { pid: number; text: string }[] = [];
  const res = await acceptDiscussion(
    {
      db: s.db,
      startQuickTask: async (pid, data) => {
        quick.push({ pid, text: data.text });
        return insertPlan(s.db, { project_id: pid, goal: data.text, engine: "fake", max_turns: 10, created: "2026-12-04 11:00:00" });
      },
    },
    s.topic.id,
    { next: "tasks", actor: "owner", time: "2026-12-04 11:00:00" },
  );
  tp = s.topicNow();
  assert.equal(tp.status, "accepted");
  assert.equal(tp.decision_num, res.decision.num);
  assert.equal(tp.plan_id, res.plan!.id);
  const d = getDecision(s.db, s.project.id, res.decision.num)!;
  assert.equal(d.status, "accepted");
  assert.equal(d.source_kind, "idea");
  assert.equal(d.source_ref, "T-1");
  assert.equal(d.decision, "Онбординг тремя шагами (П-1)");
  assert.equal(d.alternatives, "Видео-тур (П-2): дорого");
  assert.equal(quick.length, 1);
  assert.match(quick[0]!.text, /Из обсуждения T-1 «Онбординг новых пользователей»/);
  assert.match(quick[0]!.text, /Дальше: Задача на три шага онбординга/);
  assert.equal(getPlan(s.db, tp.plan_id!)?.project_id, s.project.id);
  // принятое не трогается движком
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "idle");
});

/** Обсуждение, доведённое до вывода без раундов (для «Доработать»). */
async function toConclusion(s: ReturnType<typeof setup>) {
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "opened");
  s.clock.now = new Date(2026, 11, 5, 10, 0, 0);
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "converge");
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "concluded");
}

test("«Доработать» возвращает в идеи: комментарий владельца в теме, раунды продолжаются с ним", async (t) => {
  const s = setup(
    t,
    (turn) => {
      if (turn.role !== "moderator") return { text: "Мысль.", actions: [{ type: "propose", title: `Идея ${round(turn.reason)}` }] };
      if (turn.reason.startsWith("открытие")) return { text: "Зову.", actions: [{ type: "invite", roles: ["analyst"] }] };
      if (turn.reason.startsWith("раунд")) return { text: "Слово.", actions: [{ type: "floor", roles: ["analyst"] }] };
      if (turn.reason.startsWith("сведение")) return { text: "Вывод.", actions: [{ type: "conclude", decided: "Ничего не делать" }] };
      return { text: "Итог.", kind: "summary" };
    },
    ["analyst"],
  );
  await toConclusion(s);
  assert.equal(s.topicNow().status, "conclusion");

  await assert.rejects(async () => reworkDiscussion(s.db, s.topic.id, { comment: "x", actor: "agent:1", time: "2026-12-05 11:00:00" }), /только человек/);
  const moved = reworkDiscussion(s.db, s.topic.id, { comment: "Мало вариантов, подумайте про мобильных", actor: "owner", time: "2026-12-05 11:00:00" });
  assert.equal(moved.status, "ideas");
  const msgs = s.messages();
  assert.ok(msgs.some((m) => m.text === "статус: conclusion → ideas (доработать)"));
  assert.ok(msgs.some((m) => m.author === "owner" && m.text === "Мало вариантов, подумайте про мобильных"));

  // срок прошёл до «Доработать» — фаза идёт по раундам, а не сразу в сведение
  const before = s.turns.length;
  const out = await discussionStep(s.deps, s.topic.id);
  assert.equal(out.result, "round");
  assert.equal(out.round, 1);
  const analyst = s.turns.slice(before).find((x) => x.role === "analyst")!;
  assert.match(analyst.thread, /> Мало вариантов, подумайте про мобильных/);
  assert.equal(discussionState(s.db, s.topicNow()).phase.length, 1);
  assert.equal(listProposals(s.db, s.topic.id).at(-1)?.title, "Идея 1");
});

test("остановка по 12 раундам: тема уходит в сведение", async (t) => {
  const s = setup(
    t,
    (turn) => {
      if (turn.role !== "moderator") return { text: "Новое.", actions: [{ type: "propose", title: `Идея ${round(turn.reason)}` }] };
      if (turn.reason.startsWith("открытие")) return { text: "Зову.", actions: [{ type: "invite", roles: ["analyst"] }] };
      if (turn.reason.startsWith("раунд")) return { text: "Слово.", actions: [{ type: "floor", roles: ["analyst"] }] };
      return { text: "Итог.", kind: "summary" };
    },
    ["analyst"],
  );
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "opened");
  for (let i = 1; i <= MAX_ROUNDS; i += 1) assert.equal((await discussionStep(s.deps, s.topic.id)).round, i);
  assert.equal(s.messages().filter((m) => m.kind === "summary").length, MAX_ROUNDS / 3);
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "converge");
  assert.ok(s.messages().some((m) => m.text === `статус: ideas → converge (${MAX_ROUNDS} раундов)`));
});

test("остановка по двум раундам без новых предложений; ведущий не выбирает — роли и слово выбирает движок", async (t) => {
  const s = setup(t, (turn) => (turn.role === "moderator" ? { text: "Слушаю." } : { text: "Без новых идей." }), ["analyst", "techlead"]);
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "opened");
  // ведущий не ответил — зовутся все участники-агенты
  assert.ok(s.messages().some((m) => m.text === "Заходят: Аналитик (@analyst), Техлид (@techlead)"));
  const r1 = await discussionStep(s.deps, s.topic.id);
  assert.deepEqual(r1.floor?.sort(), ["analyst", "techlead"]);
  assert.equal(s.topicNow().status, "ideas");
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "round");
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "converge");
  assert.ok(s.messages().some((m) => m.text === "статус: ideas → converge (2 раунда без новых предложений)"));
  // ведущий так и не пишет вывод — после трёх ходов «нужен владелец», без повторов
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "converging");
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "converging");
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "stuck");
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "stuck");
  assert.equal(s.messages().filter((m) => m.text.startsWith("сведение не закончено:")).length, 1);
  assert.equal(s.topicNow().status, "converge");
});

test("ведущий не отвечает: сбои ставят его на паузу, при сведении движок ждёт человека", async (t) => {
  const s = setup(t, (turn) => (turn.role === "moderator" ? null : { text: "Мысль." }), ["analyst"]);
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "opened");
  assert.ok(s.messages().some((m) => /Ведущий не ответил/.test(m.text)));
  assert.ok(s.messages().some((m) => m.text === "Заходят: Аналитик (@analyst)"));
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "round");
  assert.ok(s.messages().some((m) => m.text.startsWith("роль на паузе:")));
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "round");
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "converge");
  assert.equal((await discussionStep(s.deps, s.topic.id)).result, "waiting");
});

test("правила остановки и срока: дата без времени — конец дня; раунды фазы считаются с последнего «→ ideas»", () => {
  assert.equal(dueAt("2026-12-03"), "2026-12-03 23:59:59");
  assert.equal(dueAt("2026-12-03 15:30"), "2026-12-03 15:30:00");
  assert.equal(dueAt("до пятницы"), null);
  const topic = { due: "2026-12-03" } as Parameters<typeof stopReason>[0];
  const st = (phase: number[], proposals: number, phaseStarted = "2026-12-01 10:00:00") =>
    ({ invited: [], rounds: [], phase: phase.map((p, i) => ({ id: i + 1, num: i + 1, proposals: p, roles: [], created: "" })), phaseStarted, convergeFrom: 0, proposals, messages: [] }) as ReturnType<typeof discussionState>;
  assert.equal(stopReason(topic, st([0], 1), "2026-12-04 00:00:00"), "срок обсуждения");
  assert.equal(stopReason(topic, st([0], 1, "2026-12-04 09:00:00"), "2026-12-04 10:00:00"), null, "после «Доработать» срок не обрывает фазу");
  assert.equal(stopReason(topic, st([0, 1], 2), "2026-12-02 00:00:00"), null);
  assert.equal(stopReason(topic, st([0, 2, 2], 2), "2026-12-02 00:00:00"), "2 раунда без новых предложений");
  assert.equal(stopReason(topic, st(Array.from({ length: 12 }, (_, i) => i), 99), "2026-12-02 00:00:00"), "12 раундов");
  assert.equal(formatConclusion({ decided: "А", rejected: "", open: "", next: "" }), "**Решили:** А\n\n**Отбросили:** —\n\n**Открыто:** —\n\n**Дальше:** —");
  assert.deepEqual(parseConclusion("просто текст"), { decided: "просто текст", rejected: "", open: "", next: "" });
});

test("диспетчер не зовёт агентов в обсуждении: слово даёт ведущий; отложить — только человек", async (t) => {
  const s = setup(t, () => null, ["analyst"]);
  const m = addMessage(s.db, "owner", { room_id: s.room.id, topic_id: s.topic.id, text: "@analyst что скажешь?", time: "2026-12-01 10:01:00" });
  assert.deepEqual(callsForMessage(s.db, m), []);
  assert.throws(() => dropDiscussion(s.db, s.topic.id, { reason: "не время", actor: "agent:1", time: "2026-12-01 10:02:00" }), /только человек/);
  assert.equal(dropDiscussion(s.db, s.topic.id, { reason: "не время", actor: "owner", time: "2026-12-01 10:02:00" }).status, "dropped");
  assert.throws(() => dropDiscussion(s.db, s.topic.id, { reason: "ещё раз", actor: "owner", time: "2026-12-01 10:03:00" }), /не разрешён/);
  // раунды кончились — @роль снова зовёт агента обычным порядком
  const later = addMessage(s.db, "owner", { room_id: s.room.id, topic_id: s.topic.id, text: "@analyst а всё же?", time: "2026-12-01 10:04:00" });
  assert.deepEqual(
    callsForMessage(s.db, later).map((c) => c.role),
    ["analyst"],
  );
});

test("ход обсуждений во времени: перерыв между раундами продлевается, пока люди пишут", async (t) => {
  const s = setup(t, () => null, ["analyst"]);
  const calls: number[] = [];
  let n = 0;
  const flow = startDiscussionFlow({
    ...s.deps,
    breakMs: 40,
    step: async (_d, id) => {
      calls.push(Date.now());
      n += 1;
      return { result: n === 1 ? "round" : n === 2 ? "round" : "concluded" } as const;
    },
  });
  t.after(() => flow.stop());
  assert.equal(ROUND_BREAK_MS, 120_000);
  s.bus.emit({ type: "room.topic", project_id: s.project.id, room_id: s.room.id, topic: { ...s.topicNow(), code: "T-1" } });
  assert.ok(flow.active(s.topic.id));
  // повтор события, пока ведётся, второго хода не запускает
  flow.kick(s.topic.id);
  await new Promise((r) => setTimeout(r, 25));
  // человек пишет в перерыве — перерыв начинается заново
  const m = addMessage(s.db, "owner", { room_id: s.room.id, topic_id: s.topic.id, text: "подождите", time: "2026-12-01 10:01:00" });
  s.bus.emit({ type: "room.message", project_id: s.project.id, room_id: s.room.id, topic_num: 1, message: { ...m, mentions: [] } });
  await flow.idle();
  assert.equal(calls.length, 3);
  assert.ok(calls[1]! - calls[0]! >= 60, `перерыв продлён сообщением: ${calls[1]! - calls[0]!} мс`);
  assert.ok(!flow.active(s.topic.id));
});
