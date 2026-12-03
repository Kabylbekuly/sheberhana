/**
 * Вход человека и его личное «Ждёт меня» (SPR-46-WEB-LOGIN, docs/TEAM-CHAT.md этап 4 «Команда»).
 * «Кто я» (`GET /api/me`) — в `users.ts`; здесь — выход, вход по ссылке из Telegram и личный список
 * (`GET /api/me/waiting`, `POST /api/me/reminders/read`; маршруты — `server/src/api/my-waiting.ts`
 * и `server/src/api/login.ts`). Схемы ответа живут на сервисе (`server/src/rooms/my-waiting.ts`) — здесь их копия.
 */
import { list, obj, request } from "./client.ts";
import type { Parser } from "./client.ts";

/** За чем ждут: сигнал, ответ автора, перепроверка, задача, вывод, срок темы, зов дежурного, упоминание. */
export type MyWaitingKind = "signal" | "author" | "retest" | "task" | "conclusion" | "due" | "duty" | "mention";

export interface MyWaitingItem {
  kind: MyWaitingKind;
  project_id: number;
  project_name: string;
  topic_num: number | null;
  task_id: string | null;
  title: string;
  text: string;
  since: string;
  /** Срок первого напоминания; у упоминаний и зовов — null. */
  deadline: string | null;
  overdue: boolean;
  /** Сколько напоминаний уже ушло (0–3). */
  stage: number;
  /** От кого ждут (имена). */
  who: string[];
  /** Ждут именно меня; false — чужое просроченное (только у владельца). */
  mine: boolean;
  /** Адрес на сайте: тема, общий чат или задача. */
  link: string;
}

export interface MyReminder {
  id: number;
  project_id: number;
  stage: number;
  text: string;
  link: string;
  channel: "dm" | "group" | "site";
  sent: string;
  read: boolean;
}

export interface MyWaiting {
  user: { id: number; name: string; owner: boolean };
  items: MyWaitingItem[];
  reminders: MyReminder[];
  unread: number;
}

const KINDS: readonly MyWaitingKind[] = ["signal", "author", "retest", "task", "conclusion", "due", "duty", "mention"];
const CHANNELS: readonly MyReminder["channel"][] = ["dm", "group", "site"];

const num: Parser<number> = {
  parse(v) {
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error("ожидалось число");
    return v;
  },
};
const str: Parser<string> = {
  parse(v) {
    if (typeof v !== "string") throw new Error("ожидалась строка");
    return v;
  },
};
const bool: Parser<boolean> = {
  parse(v) {
    if (typeof v !== "boolean") throw new Error("ожидалось да/нет");
    return v;
  },
};
const nullable = <T>(p: Parser<T>): Parser<T | null> => ({ parse: (v) => (v === null || v === undefined ? null : p.parse(v)) });
const oneOf = <T extends string>(values: readonly T[]): Parser<T> => ({
  parse(v) {
    if (typeof v !== "string" || !(values as readonly string[]).includes(v)) throw new Error(`неизвестное значение ${String(v)}`);
    return v as T;
  },
});

const ItemSchema = obj<MyWaitingItem>({
  kind: oneOf(KINDS),
  project_id: num,
  project_name: str,
  topic_num: nullable(num),
  task_id: nullable(str),
  title: str,
  text: str,
  since: str,
  deadline: nullable(str),
  overdue: bool,
  stage: num,
  who: list(str),
  mine: bool,
  link: str,
});

const ReminderSchema = obj<MyReminder>({
  id: num,
  project_id: num,
  stage: num,
  text: str,
  link: str,
  channel: oneOf(CHANNELS),
  sent: str,
  read: bool,
});

const MyWaitingSchema = obj<MyWaiting>({
  user: obj<MyWaiting["user"]>({ id: num, name: str, owner: bool }),
  items: list(ItemSchema),
  reminders: list(ReminderSchema),
  unread: num,
});

/** Личное «Ждёт меня»: пункты в своих проектах и последние напоминания. */
export const getMyWaiting = (): Promise<MyWaiting> => request(MyWaitingSchema, "GET", "/api/me/waiting");

/** Отметить напоминания прочитанными (все или до `upTo` включительно). */
export const markRemindersRead = (upTo?: number): Promise<{ marked: number }> =>
  request(obj<{ marked: number }>({ marked: num }), "POST", "/api/me/reminders/read", upTo === undefined ? {} : { up_to: upTo });

/** Выйти: сервис гасит сессию и снимает куку входа. */
export const logout = (): Promise<{ revoked: boolean }> => request(obj<{ revoked: boolean }>({ revoked: bool }), "POST", "/api/logout");

/**
 * Открыть ссылку входа `/login/<код>`: сервис ставит куку и перенаправляет на главную; неверный,
 * просроченный или использованный код — 403. Возвращает, принят ли код.
 */
export async function redeemLoginLink(code: string): Promise<boolean> {
  const res = await fetch(`/login/${encodeURIComponent(code)}`, { credentials: "same-origin", headers: { Accept: "text/html" } });
  return res.ok;
}

export const meKeys = {
  myWaiting: () => ["me", "waiting"] as const,
};
