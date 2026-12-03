import { PassportDraftSchema, PassportSchema } from "@sheberhana/shared";
import type { Passport, PassportDraft, PassportDraftRequest, PassportField } from "@sheberhana/shared";
import { P, request, requestEmpty } from "./client.ts";

// --- паспорт проекта (SPR-40): сводка, черновик от модели, принятие выбранных полей

export const getPassport = (pid: number): Promise<Passport> => request(PassportSchema, "GET", `${P(pid)}/passport`);
/** Запуск черновика: ответ приходит, когда модель дочитала репозиторий (может занять минуты). */
export const startPassportDraft = (pid: number, body: PassportDraftRequest = {}): Promise<PassportDraft> =>
  request(PassportDraftSchema, "POST", `${P(pid)}/passport/draft`, body);
export const getPassportDraft = (pid: number): Promise<PassportDraft> =>
  request(PassportDraftSchema, "GET", `${P(pid)}/passport/draft`);
/** Применить выбранные поля черновика; черновик после этого удаляется, ответ — новый паспорт. */
export const acceptPassportDraft = (pid: number, fields: PassportField[]): Promise<Passport> =>
  request(PassportSchema, "POST", `${P(pid)}/passport/draft/accept`, { fields });
export const rejectPassportDraft = (pid: number): Promise<void> => requestEmpty("DELETE", `${P(pid)}/passport/draft`);

export const passportKeys = {
  passport: (pid: number) => ["projects", pid, "passport"] as const,
  passportDraft: (pid: number) => ["projects", pid, "passport", "draft"] as const,
};
