import type { Dict } from "../index.ts";

/** Состояние агента на карточке исполнителя (pages/agents/AgentStateBadge). */
export default {
  Работает: "Working",
  "Ждёт разрешения": "Waiting for permission",
  "Задал вопрос": "Asked a question",
  "Закончил ход": "Finished its turn",
  "Состояние агента неизвестно": "Agent state unknown",
  "Пауза: нехватка памяти": "Paused: low memory",
  "Исполнитель продолжит сам, когда память освободится.": "The runner will resume on its own when memory frees up.",
  "Время работы:": "Working time:",
} satisfies Dict;
