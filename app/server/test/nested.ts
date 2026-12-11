import { test } from "node:test";

import type { TestContext } from "node:test";

type TestFn = (t: TestContext) => void | Promise<void>;

// Вложенные тесты: настоящий Seatbelt и проверки, которые внутри песочницы исполнителя падают не по его вине.
// Внутри исполнителя (SHEBERHANA_SANDBOXED=1) они пропускаются; при слиянии и в CI идут (SHEBER_RUN_NESTED=1 или вне песочницы).

export const NESTED_SKIP_REASON = "вложенный тест: внутри песочницы исполнителя пропущен, идёт при слиянии и в CI (SHEBER_RUN_NESTED=1)";

/** Причина пропуска или false. Чистая функция от окружения — проверяется тестом. */
export function nestedSkip(env: NodeJS.ProcessEnv = process.env): string | false {
  if (env.SHEBER_RUN_NESTED === "1") return false;
  return env.SHEBERHANA_SANDBOXED === "1" ? NESTED_SKIP_REASON : false;
}

// Окружение читаем при загрузке: часть тестов потом стирает маркер песочницы у себя.
const SKIP_AT_LOAD = nestedSkip();

export interface NestedOpts {
  /** Свой пропуск (например, нет sandbox-exec) — действует вместе с вложенным. */
  skip?: string | boolean;
}

type Fn = TestFn;

export function nestedTest(name: string, fn: Fn): void;
export function nestedTest(name: string, opts: NestedOpts, fn: Fn): void;
export function nestedTest(name: string, a: NestedOpts | Fn, b?: Fn): void {
  const opts: NestedOpts = typeof a === "function" ? {} : a;
  const fn = (typeof a === "function" ? a : b) as Fn;
  const own = opts.skip;
  const skip = SKIP_AT_LOAD || (typeof own === "string" ? own : own === true ? true : false);
  test(name, { skip }, fn);
}
