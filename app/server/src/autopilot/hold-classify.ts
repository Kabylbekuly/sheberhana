import type { AttentionItem, TaskEvent } from "@sheberhana/shared";
import { eventKind } from "../core/event-kind.ts";
import { parsePermissionDetails } from "../core/permission-request.ts";
import { forbiddenTopic } from "./judge-rules.ts";

// Вид паузы «Ждёт меня» (SPR-72): по тексту причины, вопросу и журналу задачи — какой автоматический выход
// применим. Только чтение: решение и действие — decide.ts и ACT-модули. Порядок проверок: служебные паузы
// (none) и разрешение команды раньше остальных; технические виды раньше тем владельца; owner_only раньше human.

export const HOLD_CLASSES = ["permission", "env", "card", "sandbox_check", "human", "owner_only", "question", "none"] as const;
export type HoldClass = (typeof HOLD_CLASSES)[number];

export interface HoldClassification {
  kind: HoldClass;
  /** Почему такой вид: тема для владельца, короткая причина для журнала. */
  reason: string;
}

/** Сбой окружения/движка: повтор на другом движке/модели (act-env.ts). */
const ENV_RE = [/сбой окружения/i, /не запустился/i, /0 токенов/i, /CLI не отвечает/i, /не удалось создать worktree/i];

// Окончания русских слов: \w их не видит (только латиница), поэтому класс букв с кириллицей.
const W = "[\\wа-яё]";

/** Карточка неясна: противоречие, пустой/неверный scope, неясные критерии (act-card.ts). */
const CARD_RE = [
  /противореч/i,
  new RegExp(`пуст${W}* scope|scope пуст`, "i"),
  new RegExp(`неверн${W}* scope|scope неверен`, "i"),
  new RegExp(`неясн${W}* (?:критери|карточк|цел|задач|требован)|(?:критери|карточк|цел|задач|требован)${W}* неясн`, "i"),
  new RegExp(`непонятн${W}* (?:критери|карточк|цел|задач|требован)|(?:критери|карточк|цел|задач|требован)${W}* непонятн`, "i"),
  /карточка не заполнена/i,
];

/** Проверка в песочнице: падение проверки, sandbox/EPERM, нестабильные тесты (act-recheck.ts). */
const SANDBOX_RE = new RegExp(`песочниц|sandbox|EPERM|флаки|нестабильн${W}* тест|тест${W}* нестабильн`, "i");

/** Нужен человек в реальном мире: свой аккаунт/браузер/глаза, вход, оплата, подтверждение по почте/SMS. */
const HUMAN_RE = [
  new RegExp(`сво${W}+ аккаунт`, "i"),
  /браузер/i,
  /глазами/i,
  /войти|залогин/i,
  /оплатить|оплати\b|оплата подписк/i,
  new RegExp(`подтверд${W}* (?:по )?(?:почте|почту|sms|смс|телефон)`, "i"),
  /(?:по почте|по sms|по смс)/i,
];

const REVIEW_MAX_RE = /SHEBER_REVIEW_MAX/;
/** Тема денег forbiddenTopic: оплата подписки — действие человека, а не вопрос про бюджет. */
const MONEY_TOPIC_RE = /деньги и расход/;

function kindOf(e: TaskEvent): string {
  return e.kind ?? eventKind(e.text, e.who);
}

/**
 * Вид паузы по пункту «Ждёт меня» и журналу задачи. details — строка task_questions (у пункта question
 * внимание скрывает details разрешения команды, поэтому decide передаёт их сам); не заданы — item.details.
 */
export function classifyHold(item: AttentionItem, events: TaskEvent[] = [], details?: string): HoldClassification {
  const last = events.findLast((e) => ["hold", "hold_auto", "hold_owner"].includes(kindOf(e)));
  if (last !== undefined && kindOf(last) === "hold_owner") return { kind: "none", reason: "пауза владельца — решает владелец" };
  if (last !== undefined && kindOf(last) === "hold_auto" && REVIEW_MAX_RE.test(last.text)) {
    return { kind: "none", reason: "пауза после предела возвратов проверки" };
  }
  if (parsePermissionDetails(details ?? item.details ?? "") !== null) {
    return { kind: "permission", reason: "вопрос о разрешении команды" };
  }
  const question = item.question ?? "";
  const options = item.options ?? [];
  const text = [item.text, question, ...options].join("\n");
  if (item.kind === "check_failed" || SANDBOX_RE.test(text)) {
    return { kind: "sandbox_check", reason: item.kind === "check_failed" ? "проверка при закрытии не прошла" : "пауза про песочницу/нестабильные тесты" };
  }
  if (ENV_RE.some((re) => re.test(text))) return { kind: "env", reason: "сбой окружения/движка" };
  if (CARD_RE.some((re) => re.test(text))) return { kind: "card", reason: "карточка неясна" };
  const topic = forbiddenTopic({ question: question !== "" ? question : item.text, options, details: details ?? item.details ?? "" });
  // оплата подписки и проверка в своём аккаунте — дело человека (human), а не вопрос про бюджет
  if (topic !== null && !(MONEY_TOPIC_RE.test(topic) && HUMAN_RE.some((re) => re.test(text)))) {
    return { kind: "owner_only", reason: topic };
  }
  if (HUMAN_RE.some((re) => re.test(text))) return { kind: "human", reason: "нужен человек в реальном мире" };
  return { kind: "question", reason: "вопрос исполнителя — решает судья" };
}
