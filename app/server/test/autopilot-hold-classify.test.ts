import { test } from "node:test";
import assert from "node:assert/strict";
import type { AttentionItem, TaskEvent } from "@sheberhana/shared";
import { classifyHold } from "../src/autopilot/hold-classify.ts";
import type { HoldClass } from "../src/autopilot/hold-classify.ts";

// Вид паузы → выход (SPR-72-SERVER-HOLD_ROUTER): по примеру на каждый класс и порядок проверок.

const ID = "SPR-1-SERVER-HELD";

function item(extra: Partial<AttentionItem> = {}): AttentionItem {
  return {
    kind: "question",
    project_id: 1,
    project_name: "demo",
    task_id: ID,
    title: "Задача",
    text: "агент ждёт решения владельца",
    time: "2026-12-09 10:00:00",
    who: "dev-1",
    ...extra,
  };
}

function ev(kind: TaskEvent["kind"], text: string): TaskEvent {
  return { id: 1, task_id: ID, time: "2026-12-09 10:00:00", who: "dev-1", text, ...(kind ? { kind } : {}) };
}

const cls = (it: AttentionItem, events: TaskEvent[] = [], details?: string): HoldClass => classifyHold(it, events, details).kind;

test("permission: details разрешения команды — permission, даже когда текст похож на тему доступов", () => {
  const details = JSON.stringify({ kind: "permission", command: "make all", allow: 1, deny: 2 });
  const it = item({ question: "Исполнителю нужна команда `make all`. Разрешить в проекте?", options: ["Разрешить", "Не разрешать"], details: "" });
  assert.equal(cls(it, [], details), "permission");
  // details из самого пункта (не скрыты) — тоже permission
  assert.equal(cls({ ...it, details }), "permission");
  // чужой JSON в details — не разрешение; без details текст вопроса дал бы тему «доступы»
  assert.equal(cls(item({ question: "Какой вариант взять?" }), [], JSON.stringify({ kind: "other" })), "question");
  assert.equal(cls(it, [], JSON.stringify({ kind: "other" })), "owner_only");
});

test("env: сбой окружения, не запустился, 0 токенов, CLI не отвечает, worktree — env", () => {
  const cases = [
    "сбой окружения, повтор на другом движке не поможет — проверь рабочую копию и инструменты (оценка Jev, уверенность 90%)",
    "движок codex не запустился (код 127): command not found",
    "запуск с 0 токенов, CLI не отвечает",
    "не удалось создать worktree /tmp/wt: fatal: invalid reference",
  ];
  for (const text of cases) {
    assert.equal(cls(item({ kind: "stalled", text, question: null }), [ev("hold_auto", text)]), "env", text);
  }
  // вопрос исполнителя про сбой окружения — тоже env
  assert.equal(cls(item({ question: "сбой окружения: не ставятся зависимости, что делать?" })), "env");
});

test("card: противоречие, пустой/неверный scope, неясные критерии — card", () => {
  const cases = [
    "в карточке противоречие: цель требует одно, критерии другое",
    "пустой scope — не могу взять задачу",
    "неверный scope: путей нет в репозитории",
    "неясные критерии готовности",
    "карточка неясна: непонятна цель",
    "карточка не заполнена: пустой scope",
  ];
  for (const text of cases) {
    assert.equal(cls(item({ text, question: text })), "card", text);
  }
  // обычное слово «неясно» без карточки/критериев — не card
  assert.equal(cls(item({ question: "Какой вариант API взять: первый или второй?" })), "question");
});

test("sandbox_check: check_failed и пауза про песочницу/sandbox/EPERM/флаки — sandbox_check", () => {
  assert.equal(cls(item({ kind: "check_failed", text: "проверка не прошла при закрытии", question: null }), [ev("check_failed", "проверка не прошла")]), "sandbox_check");
  const cases = [
    "тесты падают в песочнице: sandbox-exec не применяется",
    "EPERM: operation not permitted при проверке",
    "флаки: тест то падает, то проходит",
    "нестабильные тесты в песочнице проверки",
  ];
  for (const text of cases) {
    assert.equal(cls(item({ kind: "hold", text, question: null }), [ev("hold_auto", text)]), "sandbox_check", text);
  }
});

test("human: свой аккаунт/браузер/глаза, войти, оплатить, подтвердить по почте/SMS — human", () => {
  const cases = [
    "оплатить подписку и проверить сайт в своём аккаунте",
    "проверить сайт глазами в своём браузере",
    "войти в аккаунт сервиса и подтвердить по почте",
    "подтвердить действие по SMS",
    "нужно оплатить подписку",
  ];
  for (const question of cases) {
    assert.equal(cls(item({ question, text: question })), "human", question);
  }
});

test("owner_only: деньги/бюджет, ключи/доступы, удаление, пуш — owner_only с темой", () => {
  const cases: Array<[string, RegExp]> = [
    ["нужен ключ API для сервиса", /ключи и секреты/],
    ["потолок расхода проекта поднят?", /деньги и расход/],
    ["сколько бюджета заложить на план?", /деньги и расход/],
    ["удалить старые данные пользователей?", /удаление данных/],
    ["можно пушить в main?", /пуш и публикац/],
  ];
  for (const [question, topic] of cases) {
    const res = classifyHold(item({ question, text: question }));
    assert.equal(res.kind, "owner_only", question);
    assert.match(res.reason, topic, question);
  }
});

test("порядок: owner_only раньше human — удаление/ключи с «войти в аккаунт» остаются владельцу", () => {
  assert.equal(cls(item({ question: "войти в свой аккаунт и удалить данные пользователей" })), "owner_only");
  assert.equal(cls(item({ question: "войти в аккаунт и выгрузить ключ API" })), "owner_only");
  // но оплата подписки — действие человека, а не вопрос про бюджет
  assert.equal(cls(item({ question: "оплатить подписку и проверить сайт в своём аккаунте" })), "human");
});

test("порядок: технические виды раньше тем владельца — сбой окружения с «доступом» не owner_only", () => {
  assert.equal(cls(item({ kind: "stalled", text: "сбой окружения: нет доступа к сети, движок не запустился", question: null })), "env");
  assert.equal(cls(item({ kind: "check_failed", text: "проверка упала: EPERM, нет доступа", question: null })), "sandbox_check");
});

test("none: пауза владельца и предел возвратов — none; пауза агента — нет", () => {
  const owner = [ev("hold_owner", "HOLD: подожди меня")];
  assert.equal(cls(item({ kind: "hold", text: "подожди меня", question: null }), owner), "none");
  const max = [ev("hold_auto", "HOLD: проверка вернула 2 раза (SHEBER_REVIEW_MAX)")];
  assert.equal(cls(item({ kind: "hold", text: "проверка вернула 2 раза", question: null }), max), "none");
  // более свежая пауза агента перекрывает прежнюю паузу владельца
  const again = [...owner, ev("hold", "HOLD: какой вариант взять?")];
  assert.equal(cls(item({ question: "какой вариант взять?" }), again), "question");
});

test("question: остальное — question (судья SPR-71)", () => {
  assert.equal(cls(item({ question: "Как назвать функцию?", options: ["fetchData", "loadData"] })), "question");
  assert.equal(cls(item({ kind: "hold", text: "зацикливание: агент повторяет одно действие", question: null })), "question");
});
