import { LiveInputResultSchema, LiveSessionSchema } from "@sheberhana/shared";
import type { LiveInputResult, LiveSession } from "@sheberhana/shared";
import { T, request } from "./client.ts";

// Живая сессия агента у задачи — окно «Терминал» (сервис: api/live.ts, runner/live-session.ts).

export const liveKeys = {
  live: (pid: number, id: string) => ["live", pid, id] as const,
};

/** Состояние сессии: работает, ждёт ответа, остановлена; `live: false` — сессии нет. */
export const getLive = (pid: number, id: string): Promise<LiveSession> => request(LiveSessionSchema, "GET", `${T(pid, id)}/live`);

/** Сообщение агенту: в живой процесс, после текущего хода или ответом на вопрос паузы. */
export const sendLive = (pid: number, id: string, text: string): Promise<LiveInputResult> =>
  request(LiveInputResultSchema, "POST", `${T(pid, id)}/live/input`, { text });

export const stopLive = (pid: number, id: string): Promise<LiveSession> => request(LiveSessionSchema, "POST", `${T(pid, id)}/live/stop`, {});

export const continueLive = (pid: number, id: string): Promise<LiveSession> =>
  request(LiveSessionSchema, "POST", `${T(pid, id)}/live/continue`, {});
