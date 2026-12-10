import type { Dict } from "../index.ts";

/** Срок автоплея: форма и подписи (pages/board/AutoplayButton, AutoplayUntilDialog). */
export default {
  "Укажите дату и время": "Enter a date and time",
  "Некорректные дата и время": "Invalid date and time",
  "Это время уже прошло: выберите будущее": "That time has already passed: pick a future time",
  "Выключить автоплей в": "Turn autoplay off at",
  "Местное время браузера ({zone}); дата нужна, чтобы не путать время после полуночи": "Browser local time ({zone}); the date avoids confusion after midnight",
  "До вечера": "Until evening",
  "Без срока": "No end time",
  "Включить до этого времени": "Turn on until this time",
  "Выберите, когда автоплей выключится сам, или включите его без срока": "Pick when autoplay turns itself off, or turn it on with no end time",
  "Включить автоплей · {name}": "Turn on autoplay · {name}",
  "Включить автоплей везде, где есть задачи": "Turn on autoplay everywhere there are tasks",
  "Автоплей включён до {until} · {name}": "Autoplay on until {until} · {name}",
  "до {until}": "until {until}",
  "Не удалось включить в проектах: {names}": "Could not turn on in projects: {names}",
} satisfies Dict;
