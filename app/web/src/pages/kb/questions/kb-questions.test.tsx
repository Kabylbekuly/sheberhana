import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockApi, renderAt } from "../../../test/helpers.tsx";
import { kbQuestion, kbTree, project } from "../../../test/fixtures.ts";
import { pickOption } from "../../../test/select.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function api(extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1": project({ id: 1, name: "alpha" }),
    "GET /api/projects/1/kb": kbTree(),
    "GET /api/projects/1/kb/questions?status=open": [kbQuestion()],
    "GET /api/projects/1/kb/questions?status=answered": [
      kbQuestion({
        id: 8,
        status: "answered",
        answer: "Да, по паролю.",
        answered_by: "owner",
        answered: "2026-11-21 10:00:00",
      }),
    ],
    "GET /api/projects/1/kb/questions": [kbQuestion(), kbQuestion({ id: 8, status: "answered", answer: "Да" })],
    ...extra,
  });
}

test("по умолчанию открытые; фильтры меняют status", async () => {
  const user = userEvent.setup();
  const { calls } = api();
  renderAt("/p/1/kb/questions");
  expect(await screen.findByText("Нужен ли вход по паролю?")).toBeTruthy();
  expect(calls.some((c) => c.url === "/api/projects/1/kb/questions?status=open")).toBe(true);
  await user.click(screen.getByRole("radio", { name: "Отвеченные" }));
  expect(await screen.findByText("Да, по паролю.")).toBeTruthy();
  expect(calls.some((c) => c.url === "/api/projects/1/kb/questions?status=answered")).toBe(true);
  await user.click(screen.getByRole("radio", { name: "Все" }));
  await waitFor(() => expect(calls.some((c) => c.url === "/api/projects/1/kb/questions")).toBe(true));
});

test("«Ответить» шлёт ответ, пустой не шлёт", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "POST /api/projects/1/kb/questions/7/answer": kbQuestion({ status: "answered", answer: "Да" }),
  });
  renderAt("/p/1/kb/questions");
  const btn = await screen.findByRole("button", { name: "Ответить" });
  expect((btn as HTMLButtonElement).disabled).toBe(true);
  await user.type(screen.getByLabelText("Ответ на вопрос 7"), "Да");
  await user.click(btn);
  await waitFor(() =>
    expect(calls.find((c) => c.method === "POST")).toMatchObject({
      url: "/api/projects/1/kb/questions/7/answer",
      body: { answer: "Да" },
    }),
  );
});

test("«Задать вопрос» шлёт text и page_id", async () => {
  const user = userEvent.setup();
  const { calls } = api({ "POST /api/projects/1/kb/questions": kbQuestion({ id: 9 }) });
  renderAt("/p/1/kb/questions");
  await screen.findByText("Нужен ли вход по паролю?");
  await user.type(screen.getByLabelText("Текст вопроса"), "Что с деплоем?");
  await pickOption(user, screen.getByLabelText("Страница"), "3");
  await user.click(screen.getByRole("button", { name: "Задать вопрос" }));
  await waitFor(() =>
    expect(calls.find((c) => c.method === "POST")).toMatchObject({
      url: "/api/projects/1/kb/questions",
      body: { text: "Что с деплоем?", page_id: 3 },
    }),
  );
});

test("вопрос из плана ссылается на план", async () => {
  api({ "GET /api/projects/1/kb/questions?status=open": [kbQuestion({ plan_id: 5, asked_by: "lead" })] });
  renderAt("/p/1/kb/questions");
  const link = await screen.findByRole("link", { name: "№5" });
  expect(link.getAttribute("href")).toBe("/p/1/plans/5");
});

test("якорь #q-7 ставит фокус в поле ответа", async () => {
  api({ "GET /api/projects/1/kb/questions?status=open": [kbQuestion({ id: 6, text: "Другой" }), kbQuestion()] });
  renderAt("/p/1/kb/questions#q-7");
  const area = await screen.findByLabelText("Ответ на вопрос 7");
  await waitFor(() => expect(document.activeElement).toBe(area));
});
