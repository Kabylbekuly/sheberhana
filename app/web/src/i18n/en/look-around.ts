import type { Dict } from "../index.ts";

/**
 * «Осмотр»: блок сверху «Ждёт меня» и значок в строке состояния (components/look-around).
 * Заголовки и «почему» предложений пишет сервис по-русски, как тексты пунктов «Ждёт меня».
 */
export default {
  Осмотр: "Look around",
  "Осмотреть сейчас": "Look around now",
  "осмотрено {when}": "checked {when}",
  "осматриваю…": "looking around…",
  "Не сейчас": "Not now",
  Сделано: "Done",
  "Сделано: {text}": "Done: {text}",
  "Не получилось": "Didn't work",
  "Не получилось: {text}": "Didn't work: {text}",
  "Не удалось осмотреть": "Couldn't look around",
  "Не удалось загрузить осмотр: {error}": "Couldn't load look-around: {error}",
  "Осмотр не удался: {error}": "Look-around failed: {error}",
  "Всё спокойно — предложить нечего": "All calm — nothing to suggest",
  "Всё спокойно; отложено «Не сейчас»: {n}": "All calm; snoozed with “Not now”: {n}",
  "Служба перезапустится, когда очередь освободится": "The service will restart once the queue is free",
  "Осмотр: предложений {n}": "Look around: {n} suggestions",
  "Осмотр: всё спокойно": "Look around: all calm",
} satisfies Dict;
