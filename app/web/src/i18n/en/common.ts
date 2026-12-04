import type { Dict } from "../index.ts";

/**
 * Общие слова сайта: статусы, время, числа, тема и язык. Термины — как в docs/GLOSSARY.md, по-английски так:
 * Доска — Board, Исполнитель — Runner (запущенный процесс), Агент — Agent (настройка: роль + модель),
 * Закрыть задачу — Close, Готово — Done, Влить / Влито — Merge / Merged, Слияние — Merging,
 * Ждёт меня — Waiting for me, Расход — Spending, Линза — Lens, Автоплей — Autoplay.
 */
export default {
  // статусы задач (колонки доски)
  Черновики: "Drafts",
  Новые: "New",
  "В работе": "In progress",
  "На проверке": "In review",
  "На паузе": "On hold",
  Готово: "Done",
  Архив: "Archive",

  // время и числа (format.ts)
  "{n} млн": "{n}M",
  "{n} тыс.": "{n}k",
  "только что": "just now",
  "{n} мин назад": "{n} min ago",
  "{n} ч назад": "{n} h ago",
  "{n} дн назад": "{n} d ago",
  "{s} с": "{s}s",
  "{m} мин {s} с": "{m} min {s}s",
  "{h} ч {m} мин": "{h} h {m} min",

  // тема и язык (layout/theme.ts, Layout.tsx)
  Тема: "Theme",
  "Тема: {name}": "Theme: {name}",
  "как в системе": "system",
  светлая: "light",
  тёмная: "dark",
  Язык: "Language",

  // формы слов для plural(): три русские → две английские
  "задача|задачи|задач": "task|tasks",

  // омонимы с контекстом («строка|контекст»): одно русское слово с разным смыслом
  "Вид|topic": "Type",
} satisfies Dict;
