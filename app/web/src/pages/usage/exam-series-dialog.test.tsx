import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { json, mockApi } from "../../test/helpers.tsx";
import { engineInfo, model } from "../../test/fixtures.ts";
import { ModelAreaReport } from "./ModelAreaReport.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SERIES = {
  id: 5,
  project_id: 1,
  models: [{ engine: "claude", model: "claude-sonnet-5-5" }],
  areas: ["WEB"],
  size: 3,
  budget_usd: 5,
  status: "stopped",
  reason: "лимит подписки: остановлено",
  cost_usd: 1.5,
  exam_ids: [],
  started: "2026-12-11 10:00:00",
  finished: "2026-12-11 10:05:00",
};

const base = {
  "GET /api/projects/1/exam-report": [
    { area: "WEB", engine: "claude", model: "claude-sonnet-5-5", exam: null, real: null },
  ],
  "GET /api/projects/1/rule-proposals": [],
  "GET /api/models": [model({ name: "Sonnet 5.5" })],
  "GET /api/engines": [engineInfo()],
};

function view() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ModelAreaReport project={1} />
    </QueryClientProvider>,
  );
}

async function openAndPick() {
  fireEvent.click(await screen.findByRole("button", { name: "Серия экзаменов" }));
  fireEvent.click(await screen.findByLabelText(/Sonnet 5\.5/));
}

test("форма отправляет нужное тело", async () => {
  const api = mockApi({
    ...base,
    "GET /api/projects/1/exam-series": [],
    "POST /api/projects/1/exam-series": { ...SERIES, status: "running", reason: "" },
  });
  view();
  await openAndPick();
  fireEvent.click(screen.getByLabelText("WEB"));
  fireEvent.change(screen.getByLabelText("Общий бюджет, $"), { target: { value: "7,5" } });
  fireEvent.click(screen.getByRole("button", { name: "Запустить серию" }));
  await waitFor(() => expect(api.calls.some((c) => c.method === "POST")).toBe(true));
  const post = api.calls.find((c) => c.method === "POST")!;
  expect(post.body).toMatchObject({
    models: [{ engine: "claude", model: "claude-sonnet-5-5" }],
    areas: ["WEB"],
    budget_usd: 7.5,
  });
});

test("ошибка 409 показана", async () => {
  mockApi({
    ...base,
    "GET /api/projects/1/exam-series": [],
    "POST /api/projects/1/exam-series": () => json({ error: "conflict", message: "серия уже идёт" }, 409),
  });
  view();
  await openAndPick();
  fireEvent.click(screen.getByRole("button", { name: "Запустить серию" }));
  expect(await screen.findByText(/серия уже идёт/)).toBeTruthy();
});

test("причина остановки по лимиту видна", async () => {
  mockApi({ ...base, "GET /api/projects/1/exam-series": [SERIES] });
  view();
  expect(await screen.findByText("лимит подписки: остановлено")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Остановить" })).toBeNull();
});
