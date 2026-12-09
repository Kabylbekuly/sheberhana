import type { Dict } from "../index.ts";

/**
 * Окно «Терминал» задачи: живая сессия агента, сообщения владельца, «Остановить» и «Продолжить» —
 * pages/task/TaskTerminal.tsx; ожидание ответа в настройках сторожа запуска — pages/engines/RunLimits.tsx.
 * «Остановить», «Продолжить», «Отправить», «Ответ отправлен», «в очереди: {n}» уже переведены в других файлах.
 */
export default {
  Терминал: "Terminal",
  "Терминал агента": "Agent terminal",
  "Агент ждёт вашего ответа до {time} — процесс жив": "The agent is waiting for your answer until {time} — the process is alive",
  "Агент остановлен — ждёт «Продолжить» или сообщения до {time}": "The agent is stopped — waiting for “Continue” or a message until {time}",
  "Агент работает — можно писать ему в любой момент": "The agent is working — you can write to it at any time",
  "Сессия закрыта, задача на паузе: ответ продолжит ту же сессию агента":
    "The session is closed and the task is on hold: your answer will continue the same agent session",
  "Живой сессии нет: агент не запущен": "No live session: the agent isn't running",
  "Отправлено агенту": "Sent to the agent",
  "Дойдёт агенту после текущего шага": "Will reach the agent after the current step",
  "Ответ отправлен, агент продолжает ту же сессию": "Answer sent, the agent continues the same session",
  "Ответ агенту": "Answer to the agent",
  "Сообщение агенту": "Message to the agent",
  "⌘/Ctrl+Enter — отправить. Например: «стоп, делай иначе: …»": "⌘/Ctrl+Enter to send. For example: “stop, do it differently: …”",
  "Писать можно, пока агент работает или ждёт ответа": "You can write while the agent is working or waiting for an answer",
  "Ожидание ответа, мин": "Answer wait, min",
  "Сколько живая сессия агента ждёт вашего ответа на вопрос, прежде чем задача встанет на паузу; 0 — не ждать.":
    "How long a live agent session waits for your answer before the task goes on hold; 0 — don't wait.",
} satisfies Dict;
