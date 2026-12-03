/**
 * Общая проверка вызовов для тестов областей (`api/<область>.test.ts`): метод, адрес, тело запроса
 * и разбор ответа по схеме.
 */
import { expect, test } from "vitest";
import { mockApi } from "../test/helpers.tsx";

/** [название, вызов, метод, адрес, тело запроса, ответ] */
export type ApiCase = [string, () => Promise<unknown>, string, string, unknown, unknown];

export function checkCases(cases: ApiCase[]): void {
  test.each(cases)("%s — метод, адрес, тело, ответ по схеме", async (_name, call, method, url, body, response) => {
    const { calls } = mockApi({ [`${method} ${url}`]: response });
    await expect(call()).resolves.toEqual(response);
    expect(calls).toEqual([{ method, url, body }]);
  });
}

/** Адрес проекта 1 и задачи в нём — общие для тестов областей. */
export const P = "/api/projects/1";
export const ID = "SPR-1-WEB-ADD_X";
export const T = `${P}/tasks/${ID}`;
