import type { Dict } from "../index.ts";

/**
 * Лимиты подписок провайдеров: кнопка внизу меню и сводка (components/plan-usage), верх «Расхода» (pages/usage/PlanUsageSection).
 */
export default {
  // кнопка и сводка
  "Лимиты подписок: {summary}": "Plan limits: {summary}",
  Использование: "Usage",
  "Лимит исчерпан": "Limit reached",
  "Вход слетел": "Signed out",
  "все агенты": "all agents",
  "Обновить лимиты": "Refresh limits",
  "Не удалось загрузить лимиты: {error}": "Could not load limits: {error}",
  "обновлено {when}": "updated {when}",
  "Расход и история": "Spending and history",
  Подробно: "Detailed",
  Компактно: "Compact",
  Показывать: "Show",
  Использовано: "Used",
  Осталось: "Left",
  "{n}% использовано": "{n}% used",
  "{n}% осталось": "{n}% left",
  "{name}: {what}": "{name}: {what}",
  "{name} · {account}": "{name} · {account}",
  "Аккаунт: {account}": "Account: {account}",
  "5 часов": "5 hours",
  Окно: "Window",
  "сброс {when}": "resets {when}",
  "данные {when}": "data {when}",
  сейчас: "now",
  "через {m} мин": "in {m} min",
  "через {h} ч {m} мин": "in {h} h {m} min",
  "через {d} дн {h} ч": "in {d} d {h} h",

  // «Расход»
  "Лимиты подписок": "Plan limits",
  "Не удалось загрузить лимиты": "Could not load limits",
  "Запущено агентов": "Agents launched",
  "Время работы агентов": "Agent run time",
  "Влито задач": "Tasks merged",
  "за {n} дн": "over {n} days",
  "Не давать новые задачи агенту, если подписка использована на, %": "Don't give new tasks to an agent whose plan is used at, %",
  "Не удалось сохранить порог": "Could not save the threshold",
} satisfies Dict;
