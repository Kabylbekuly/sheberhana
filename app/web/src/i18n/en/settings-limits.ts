import type { Dict } from "../index.ts";

/** Сводки и раскрытия на «Лимитах» и «Уведомлениях» (SPR-73). Строки самих форм — в settings.ts и notifications.ts. */
export default {
  // лимиты: сводка и раскрытия
  "Сводка по движкам": "Engine summary",
  "потолок: {caps}": "cap: {caps}",
  "потрачено: {spent}": "spent: {spent}",
  "окно: {value}": "window: {value}",
  "неделя: {value}": "week: {value}",
  "потолок превышен": "cap exceeded",
  "Как считается": "How it's counted",
  "расход не загрузился": "spending didn't load",

  // уведомления: сводка
  "браузер: вкл": "browser: on",
  "браузер: выкл": "browser: off",
  "Telegram привязан": "Telegram linked",
  "Telegram не привязан": "Telegram not linked",
  "тихие часы {from}–{to}": "quiet hours {from}–{to}",
  "тихие часы выключены": "quiet hours off",
  "проектов: {n}": "projects: {n}",
} satisfies Dict;
