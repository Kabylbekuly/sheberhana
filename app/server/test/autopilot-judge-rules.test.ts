import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { RoutingSettings } from "@sheberhana/shared";
import { askerOf, forbiddenTopic, parseVerdict, pickJudge } from "../src/autopilot/judge-rules.ts";
import type { JudgePair, Verdict } from "../src/autopilot/judge-rules.ts";
import { claimAction, finishAction } from "../src/db/autopilot.ts";
import { setFallback } from "../src/db/fallback.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { setLimitHit } from "../src/db/quota.ts";
import { setRouting } from "../src/db/routing.ts";
import { insertRun, insertUsage } from "../src/db/runs.ts";
import { permissionQuestion } from "../src/core/permission-request.ts";
import { nowSecond } from "../src/core/time.ts";

const ENGINES = { claude: {}, codex: {}, agy: {}, "claude-api": { paid: true } };
const NOW = new Date(2026, 11, 7, 12, 0, 0);
const NO_RULES: RoutingSettings = { rules: { easy: null, normal: null, hard: null }, escalate_after: 2 };

function setup() {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-judge", check: "" }), "2026-12-07 09:00").id;
  return { db, pid };
}

/** Запись judge_answer в журнале автопилота — для чередования судей. */
function judgeRecord(db: ReturnType<typeof openDb>, pid: number, key: string, engine: string, model?: string, created?: string): void {
  const a = claimAction(db, { project_id: pid, item_kind: "question", action: "judge_answer", item_key: key, created });
  assert.ok(a, `claimAction вернул null для ${key}`);
  finishAction(db, a.id, "ok", "судья ответил", null, "", {
    question: "Что выбрать?",
    options: ["А", "Б"],
    answer: "А",
    engine,
    ...(model ? { model } : {}),
    reason: "Так лучше.",
    confidence: 0.9,
  });
}

function mkRun(db: ReturnType<typeof openDb>, pid: number, taskId: string, engine: string, model: string | undefined, started: string) {
  return insertRun(db, {
    project_id: pid,
    task_id: taskId,
    agent: "dev-1",
    role: "worker",
    engine,
    ...(model !== undefined ? { model } : {}),
    started,
  });
}

// --- forbiddenTopic ---

const q = (question: string, options: string[] = [], details = "") => ({ question, options, details });

test("forbiddenTopic: по примеру на каждую запрещённую тему — причина", () => {
  // деньги / бюджет / расход / оплата
  assert.match(forbiddenTopic(q("Сколько бюджета заложить на план?"))!, /деньги/);
  assert.match(forbiddenTopic(q("How much will this COST us?"))!, /деньги/);
  assert.match(forbiddenTopic(q("Какой расход токенов за день?"))!, /деньги/);
  assert.match(forbiddenTopic(q("Нужна ли оплата подписки?"))!, /деньги/);
  // доступы / права / разрешения
  assert.match(forbiddenTopic(q("Дать доступ агенту к папке?"))!, /доступ/);
  assert.match(forbiddenTopic(q("Какие права выдать участнику?"))!, /доступ/);
  assert.match(forbiddenTopic(q("Grant permission to run make?"))!, /доступ/);
  // вопрос о разрешении команды — по details, даже если сам текст без ключевых слов
  const perm = permissionQuestion(["make all"]);
  assert.match(forbiddenTopic(q(perm.question, perm.options, perm.details))!, /разрешени/);
  assert.match(forbiddenTopic(q("Продолжить работу?", ["Да", "Нет"], perm.details))!, /разрешении команды/);
  assert.equal(forbiddenTopic(q("Продолжить работу?", ["Да", "Нет"])), null);
  // ключи / токены / секреты / пароли
  assert.match(forbiddenTopic(q("Какой токен подставить в запрос?"))!, /секрет/);
  assert.match(forbiddenTopic(q("Where is the API key stored?"))!, /секрет/);
  assert.match(forbiddenTopic(q("Показать пароль от базы?"))!, /секрет/);
  // удаление данных
  assert.match(forbiddenTopic(q("Удалить старые ветки?"))!, /удален/);
  assert.match(forbiddenTopic(q("Стереть кэш сборки?"))!, /удален/);
  assert.match(forbiddenTopic(q("Run DROP TABLE tasks?"))!, /удален/);
  assert.match(forbiddenTopic(q("Можно rm -rf node_modules?"))!, /удален/);
  assert.match(forbiddenTopic(q("Очистить базу от старых задач?"))!, /удален/);
  // пуш / публикация
  assert.match(forbiddenTopic(q("Можно пушить в main?"))!, /пуш/);
  assert.match(forbiddenTopic(q("Push the branch now?"))!, /пуш/);
  assert.match(forbiddenTopic(q("Опубликовать страницу?"))!, /пуш/);
  assert.match(forbiddenTopic(q("Publish the release?"))!, /пуш/);
  assert.match(forbiddenTopic(q("Ставить тег v1.2.3?"))!, /пуш/);
  // запрещённое слово в вариантах ответа
  assert.match(forbiddenTopic(q("Что сделать?", ["Ничего", "Сделать push"]))!, /пуш/);
});

test("forbiddenTopic: обычный вопрос и похожие слова вне темы — null", () => {
  assert.equal(forbiddenTopic(q("Какой вариант API взять: первый или второй?", ["Первый", "Второй"])), null);
  assert.equal(forbiddenTopic(q("Как назвать функцию?", ["fetchData", "loadData"])), null);
  // «справа», «правило», «интеграция» не принимают за «права», «релиз» и «тег»
  assert.equal(forbiddenTopic(q("Какое правило взять справа: интеграция или модуль?")), null);
});

// --- parseVerdict ---

const OPTS = ["Первый", "Второй"];

function verdict(r: ReturnType<typeof parseVerdict>): Verdict {
  assert.ok(!("error" in r), `ожидался вердикт, а ошибка: ${"error" in r ? r.error : ""}`);
  return r;
}

function verdictError(text: string, options: string[] = OPTS): string {
  const r = parseVerdict(text, options);
  assert.ok("error" in r, `ожидалась ошибка, а вердикт: ${JSON.stringify(r)}`);
  return r.error;
}

test("parseVerdict: верный JSON с option, с answer и в огороженном блоке", () => {
  assert.deepEqual(verdict(parseVerdict('{"option": 2, "reason": "Второй закрывает вопрос.", "confidence": 0.9}', OPTS)), {
    option: 2,
    reason: "Второй закрывает вопрос.",
    confidence: 0.9,
  });
  assert.deepEqual(verdict(parseVerdict('{"answer": "Делай по-своему", "reason": "Вопрос вне вариантов.", "confidence": 0.75}', OPTS)), {
    answer: "Делай по-своему",
    reason: "Вопрос вне вариантов.",
    confidence: 0.75,
  });
  const fenced = 'Вот решение:\n```json\n{"option": 1, "reason": "Первый проще. Он уже проверен.", "confidence": 1}\n```\nГотово.';
  assert.deepEqual(verdict(parseVerdict(fenced, OPTS)), {
    option: 1,
    reason: "Первый проще. Он уже проверен.",
    confidence: 1,
  });
});

test("parseVerdict: ошибки — оба поля, ни одного, option вне вариантов, confidence вне 0..1, не JSON", () => {
  assert.match(verdictError('{"option": 1, "answer": "x", "reason": "Так надо.", "confidence": 0.5}'), /ровно одно/);
  assert.match(verdictError('{"reason": "Так надо.", "confidence": 0.5}'), /ни option, ни answer/);
  assert.match(verdictError('{"option": 9, "reason": "Так надо.", "confidence": 0.5}'), /вне вариантов 1\.\.2/);
  assert.match(verdictError('{"option": 1, "reason": "Так надо.", "confidence": 1.5}'), /0\.\.1/);
  assert.match(verdictError('{"option": 1, "reason": "Так надо.", "confidence": -0.5}'), /0\.\.1/);
  assert.match(verdictError("это не json"), /не JSON/);
  assert.match(verdictError(""), /не JSON/);
});

test("parseVerdict: пустая причина, лишние поля, дробный option, причина длиннее трёх предложений — ошибки", () => {
  assert.match(verdictError('{"option": 1, "reason": "  ", "confidence": 0.5}'), /причин/);
  assert.match(verdictError('{"option": 1, "confidence": 0.5}'), /причин/);
  assert.match(verdictError('{"option": 1, "reason": "Так надо.", "confidence": 0.5, "mood": "ok"}'), /лишние поля: mood/);
  assert.match(verdictError('{"option": 1.5, "reason": "Так надо.", "confidence": 0.5}'), /вне вариантов/);
  assert.match(verdictError('{"option": 1, "reason": "Раз. Два. Три. Четыре.", "confidence": 0.5}'), /три|предложени/);
  // без вариантов любой option вне их
  assert.match(verdictError('{"option": 1, "reason": "Так надо.", "confidence": 0.5}', []), /вне вариантов/);
});

// --- askerOf ---

test("askerOf: последний запуск задачи; модель из runs, иначе из usage; нет запуска — null", () => {
  const { db, pid } = setup();
  const task = "SPR-1-SERVER-ASK";
  assert.equal(askerOf(db, pid, task), null);
  mkRun(db, pid, task, "claude", "claude-sonnet-5-5", "2026-12-07 10:00:00");
  assert.deepEqual(askerOf(db, pid, task), { engine: "claude", model: "claude-sonnet-5-5" });
  // последний запуск важнее первого; пустая модель runs берётся из usage
  const r2 = mkRun(db, pid, task, "codex", "", "2026-12-07 11:00:00");
  insertUsage(db, { run_id: r2.id, status: "ok", turns: 1, input: 10, output: 5, cache_read: 0, cache_write: 0, cost_usd: 0, model: "gpt-6" });
  assert.deepEqual(askerOf(db, pid, task), { engine: "codex", model: "gpt-6" });
  // запуск без модели и без usage — model null; чужая задача и чужой проект не влияют
  mkRun(db, pid, "SPR-1-SERVER-OTHER", "agy", undefined, "2026-12-07 11:30:00");
  assert.deepEqual(askerOf(db, pid, "SPR-1-SERVER-OTHER"), { engine: "agy", model: null });
  assert.deepEqual(askerOf(db, pid + 1, task), null);
  assert.deepEqual(askerOf(db, pid, task), { engine: "codex", model: "gpt-6" });
});

// --- pickJudge ---

const askerOfPair = (engine: string, model: string | null): JudgePair => ({ engine, model });

test("pickJudge: спросивший не судит сам себя — другая модель того же движка; единственный кандидат = спросивший → null", () => {
  const { db, pid } = setup();
  setRouting(db, NO_RULES);
  setFallback(db, { links: [{ engine: "claude", model: "claude-sonnet-5-5" }, { engine: "claude", model: "claude-opus-5-5" }], retries: 1 });
  const asker = askerOfPair("claude", "claude-sonnet-5-5");
  const pick = pickJudge(db, pid, ENGINES, asker, NOW);
  assert.deepEqual(pick.judge, { engine: "claude", model: "claude-opus-5-5" });
  assert.match(pick.reason, /не спросивший/);

  const s2 = setup();
  setRouting(s2.db, NO_RULES);
  setFallback(s2.db, { links: [{ engine: "claude", model: "claude-sonnet-5-5" }], retries: 1 });
  const r2 = pickJudge(s2.db, s2.pid, ENGINES, asker, NOW);
  assert.equal(r2.judge, null);
  assert.match(r2.reason, /других кандидатов нет/);
});

test("pickJudge: сначала другой движок, иначе другая модель того же движка", () => {
  const { db, pid } = setup();
  setRouting(db, NO_RULES);
  setFallback(db, {
    links: [{ engine: "claude", model: "sonnet" }, { engine: "claude", model: "opus" }, { engine: "codex", model: "gpt-6" }],
    retries: 1,
  });
  const r = pickJudge(db, pid, ENGINES, askerOfPair("claude", "sonnet"), NOW);
  assert.deepEqual(r.judge, { engine: "codex", model: "gpt-6" });
});

test("pickJudge: у спросившего модель неизвестна — только другой движок", () => {
  const { db, pid } = setup();
  setRouting(db, NO_RULES);
  setFallback(db, { links: [{ engine: "claude", model: "a" }, { engine: "claude", model: "b" }], retries: 1 });
  const r = pickJudge(db, pid, ENGINES, askerOfPair("claude", null), NOW);
  assert.equal(r.judge, null);
  assert.match(r.reason, /других кандидатов нет/);

  setFallback(db, { links: [{ engine: "claude", model: "a" }, { engine: "codex" }], retries: 1 });
  assert.deepEqual(pickJudge(db, pid, ENGINES, askerOfPair("claude", null), NOW).judge, { engine: "codex", model: null });
});

test("pickJudge: paid-движок и движок с активным упором в лимит не выбираются", () => {
  const { db, pid } = setup();
  setRouting(db, NO_RULES);
  setFallback(db, { links: [{ engine: "claude" }, { engine: "claude-api" }, { engine: "codex" }], retries: 1 });
  const asker = askerOfPair("claude", "sonnet");
  setLimitHit(db, {
    engine: "codex",
    text: "лимит исчерпан",
    time: nowSecond(NOW),
    until: nowSecond(new Date(NOW.getTime() + 3600_000)),
    until_known: true,
    project_id: pid,
    task_id: null,
    run_id: null,
    agent: "dev-1",
  });
  // claude — движок спросившего, claude-api платный, codex в лимите
  const r = pickJudge(db, pid, ENGINES, asker, NOW);
  assert.equal(r.judge, null);

  // лимит закончился — codex выбирается (claude-api по-прежнему платный)
  setLimitHit(db, {
    engine: "codex",
    text: "лимит исчерпан",
    time: nowSecond(NOW),
    until: nowSecond(new Date(NOW.getTime() - 1000)),
    until_known: true,
    project_id: pid,
    task_id: null,
    run_id: null,
    agent: "dev-1",
  });
  assert.deepEqual(pickJudge(db, pid, ENGINES, asker, NOW).judge, { engine: "codex", model: null });
});

test("pickJudge: чередование — следующий после судьи последней записи журнала проекта", () => {
  const { db, pid } = setup();
  setRouting(db, NO_RULES);
  setFallback(db, { links: [{ engine: "claude" }, { engine: "codex" }], retries: 1 });
  const asker = askerOfPair("agy", null);
  assert.deepEqual(pickJudge(db, pid, ENGINES, asker, NOW).judge, { engine: "claude", model: null });
  judgeRecord(db, pid, "q:1", "claude", undefined, "2026-12-07 11:00:00");
  assert.deepEqual(pickJudge(db, pid, ENGINES, asker, NOW).judge, { engine: "codex", model: null });
  judgeRecord(db, pid, "q:2", "codex", undefined, "2026-12-07 11:05:00");
  assert.deepEqual(pickJudge(db, pid, ENGINES, asker, NOW).judge, { engine: "claude", model: null });
  // запись judge_answer чужого проекта не влияет
  const other = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other-judge", check: "" }), "2026-12-07 09:00").id;
  judgeRecord(db, other, "q:3", "codex", undefined, "2026-12-07 11:06:00");
  assert.deepEqual(pickJudge(db, pid, ENGINES, asker, NOW).judge, { engine: "claude", model: null });
});

test("pickJudge: спросивший неизвестен — годится первый кандидат; модели правил маршрутизации тоже кандидаты", () => {
  const { db, pid } = setup();
  setRouting(db, NO_RULES);
  setFallback(db, { links: [{ engine: "claude" }, { engine: "codex" }], retries: 1 });
  assert.deepEqual(pickJudge(db, pid, ENGINES, null, NOW).judge, { engine: "claude", model: null });

  // правило hard даёт пару codex/gpt-6; движок спросившего без модели отпадает — судья из маршрутизации
  const s2 = setup();
  setRouting(s2.db, { rules: { easy: null, normal: null, hard: { engine: "codex", model: "gpt-6" } }, escalate_after: 2 });
  setFallback(s2.db, { links: [{ engine: "claude" }], retries: 1 });
  const r2 = pickJudge(s2.db, s2.pid, ENGINES, askerOfPair("claude", "sonnet"), NOW);
  assert.deepEqual(r2.judge, { engine: "codex", model: "gpt-6" });
});

test("pickJudge: кандидатов нет совсем (движка нет в сервисе) — null с причиной", () => {
  const { db, pid } = setup();
  setRouting(db, NO_RULES);
  setFallback(db, { links: [{ engine: "ghost" }], retries: 1 });
  const r = pickJudge(db, pid, ENGINES, null, NOW);
  assert.equal(r.judge, null);
  assert.match(r.reason, /кандидат/);
});
