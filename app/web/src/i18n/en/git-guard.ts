import type { Dict } from "../index.ts";

/** Принятие настройки git после смены пути проекта (pages/dashboard/attention/GitGuardCard.tsx, pages/projects/GitGuardPanel.tsx). */
export default {
  "Путь проекта изменён. Подтвердите настройку git новой папки, прежде чем исполнители начнут в ней работу.":
    "The project path changed. Confirm the git configuration of the new folder before agents start working in it.",
  "В новой папке нет опасных ключей настройки git.": "The new folder has no dangerous git configuration keys.",
  "Путь проекта изменён — настройка git новой папки ждёт подтверждения": "The project path changed — the new folder's git configuration awaits confirmation",
  "подтвердить настройку git": "confirm git configuration",
  "Посмотреть набор": "View the set",
  "Скрыть набор": "Hide the set",
} satisfies Dict;
