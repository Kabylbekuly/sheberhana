import { LookActResultSchema, LookAroundSchema } from "@sheberhana/shared";
import type { LookActResult, LookAround, LookAroundSettings } from "@sheberhana/shared";
import { request } from "./client.ts";

// --- «Осмотр»: до трёх предложений сверху «Ждёт меня» и значок в строке состояния

/** Последний осмотр из кэша сервиса; прохода ещё не было — сервис начинает его в фоне (`running`). */
export const getLookAround = (): Promise<LookAround> => request(LookAroundSchema, "GET", "/api/look-around");
/** Осмотреть сейчас и дождаться. */
export const runLookAround = (): Promise<LookAround> => request(LookAroundSchema, "POST", "/api/look-around/run");
/** Нажать кнопку предложения. */
export const actLookAround = (id: string): Promise<LookActResult> => request(LookActResultSchema, "POST", "/api/look-around/act", { id });
/** «Не сейчас»: скрыть, пока факты те же. */
export const dismissLookAround = (id: string): Promise<LookAround> => request(LookAroundSchema, "POST", "/api/look-around/dismiss", { id });
export const setLookAroundSettings = (s: LookAroundSettings): Promise<LookAround> =>
  request(LookAroundSchema, "PUT", "/api/look-around/settings", s);

export const lookAroundKeys = {
  lookAround: () => ["look-around"] as const,
};
