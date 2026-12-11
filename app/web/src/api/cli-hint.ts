/**
 * Подсказка экрану «Вход» (`GET /api/cli-hint`, сервис — `server/src/api/cli-hint.ts`): готовая команда
 * с полным путём к `sheberhana`. Сервис отдаёт её только запросам с этой машины, иначе `command: null`.
 */
import { obj, request } from "./client.ts";
import type { Parser } from "./client.ts";

export interface CliHint {
  command: string | null;
}

const command: Parser<string | null> = {
  parse(v) {
    if (v === null || v === undefined) return null;
    if (typeof v !== "string") throw new Error("ожидалась строка");
    return v === "" ? null : v;
  },
};

export const getCliHint = (): Promise<CliHint> => request(obj<CliHint>({ command }), "GET", "/api/cli-hint");
