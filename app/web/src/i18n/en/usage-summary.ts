import type { Dict } from "../index.ts";

/** Сводка расхода (pages/usage/UsageSummary.tsx). */
export default {
  "Сводка расхода": "Spending summary",
  "лимит недели не известен": "weekly limit is unknown",
  оценка: "estimate",
  "{name}: использовано {used}, осталось {left}": "{name}: used {used}, left {left}",
  "{name}: использовано {used}": "{name}: used {used}",
  "Выход: {n}": "Output: {n}",
  "неудачных: {n}": "failed: {n}",
  "{day}: {cost} · {tokens} токенов": "{day}: {cost} · {tokens} tokens",
} satisfies Dict;
