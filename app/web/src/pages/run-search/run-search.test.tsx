import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockApi, renderAt } from "../../test/helpers.tsx";
import { project } from "../../test/fixtures.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const hit = (over: Record<string, unknown> = {}) => ({
  kind: "task",
  taskId: "SPR-1-WEB-A",
  runId: null,
  title: "Первая задача",
  status: "done",
  files: ["a.ts", "b.ts"],
  snippet: "нашлось слово",
  outcome: "Сделано",
  at: "2026-12-01 10:00:00",
  ...over,
});
const result = (over: Record<string, unknown> = {}) => ({ hits: [hit()], total: 1, indexed: 5, pending: 0, ...over });

function api(search: unknown) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1": project({ id: 1, name: "alpha" }),
    "GET /api/projects/1/search/runs": search,
  });
}

test("ввод → запрос → карточка со ссылкой, файлами и итогом", async () => {
  const { calls } = api(result());
  renderAt("/p/1/search");
  await userEvent.type(await screen.findByRole("searchbox"), "слово");
  const list = await screen.findByRole("list", { name: "Результаты поиска" });
  expect(within(list).getByRole("link", { name: "Первая задача" }).getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-A");
  expect(within(list).getByText("Сделано")).toBeTruthy();
  expect(within(list).getByText("нашлось слово")).toBeTruthy();
  expect(within(list).getByText("a.ts")).toBeTruthy();
  expect(calls.some((c) => c.url.includes("q=%D1%81%D0%BB%D0%BE%D0%B2%D0%BE"))).toBe(true);
});

test("запрос из ?q= сразу ищется; файлов больше 5 — «ещё N»", async () => {
  const files = ["1", "2", "3", "4", "5", "6", "7"].map((n) => `f${n}.ts`);
  const { calls } = api(result({ hits: [hit({ files })] }));
  renderAt("/p/1/search?q=abc");
  await screen.findByText("f5.ts");
  expect(screen.queryByText("f6.ts")).toBeNull();
  expect(screen.getByText("ещё 2")).toBeTruthy();
  expect(calls.some((c) => c.url.includes("q=abc"))).toBe(true);
});

test("пустой результат", async () => {
  api(result({ hits: [], total: 0 }));
  renderAt("/p/1/search?q=zzz");
  expect(await screen.findByText("Ничего не нашлось")).toBeTruthy();
});

test("pending > 0 — подпись «ещё индексируется»", async () => {
  api(result({ pending: 3 }));
  renderAt("/p/1/search?q=abc");
  expect(await screen.findByText("ещё индексируется 3")).toBeTruthy();
});

test("ошибка сервера — состояние ошибки", async () => {
  api(() => json({ error: { code: "boom", message: "сломалось" } }, 500));
  renderAt("/p/1/search?q=abc");
  expect(await screen.findByText("Поиск не удался")).toBeTruthy();
});

test("фильтр «Запуски» добавляет kind=run", async () => {
  const { calls } = api(result());
  renderAt("/p/1/search?q=abc");
  await screen.findByRole("list", { name: "Результаты поиска" });
  await userEvent.click(screen.getByRole("button", { name: "Запуски" }));
  await waitFor(() => expect(calls.some((c) => c.url.includes("kind=run"))).toBe(true));
});

test("пункт меню «Поиск по запускам» есть", async () => {
  api(result());
  renderAt("/p/1/search");
  expect((await screen.findAllByText("Поиск по запускам")).length).toBeGreaterThan(0);
});
