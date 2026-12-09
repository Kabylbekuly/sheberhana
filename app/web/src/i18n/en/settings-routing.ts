import type { Dict } from "../index.ts";

/** «Выбор модели» (pages/routing): сводка по сложности и блок «Роль → модель в чате» (ChatModels.tsx). */
export default {
  "По сложности: {rules}": "By complexity: {rules}",
  "Модель по сложности": "Model by complexity",
  "Модель в чате: {model} у {n} {roles}": "Model in chat: {model} for {n} {roles}",
  "роли|ролей|ролей": "role|roles",
  "Сменить для всех": "Change for all",
  "как у всех": "same as all",
  "Как у всех: {title}": "Same as all: {title}",
  "Роли с другой моделью": "Roles with a different model",
  "Отличий нет: все роли на одной модели.": "No differences: all roles are on the same model.",
  "Все роли ({n})": "All roles ({n})",
  "Все роли": "All roles",
  "загрузка моделей ролей…": "loading role models…",
} satisfies Dict;
