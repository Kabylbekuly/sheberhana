import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ModelAreaReport as Report, RuleProposal } from "@sheberhana/shared";
import { json, mockApi, sent } from "../../test/helpers.tsx";
import { ModelAreaReport } from "./ModelAreaReport.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const REPORT: Report = [
  {
    area: "WEB",
    engine: "claude",
    model: "claude-sonnet-5-5",
    exam: { passed: 7, total: 10, avg_file_match: 0.85, avg_cost_usd: 0.5, avg_seconds: 90 },
    real: { tasks: 4, avg_returns: 1.5, avg_cost_usd: 1.25, avg_seconds: 600 },
  },
  { area: "SERVER", engine: "claude", model: "claude-haiku-5-5", exam: null, real: null },
];

const PROPOSAL: RuleProposal = {
  area: "WEB",
  engine: "claude",
  model: "claude-sonnet-5-5",
  current: null,
  reason: "прошла 7 из 10 дешевле остальных",
};

const VIEW = {
  project_id: 1,
  override: { rules: { easy: null, normal: null, hard: null }, escalate_after: null },
  effective: {
    rules: {
      easy: { rule: null, from: "none" },
      normal: { rule: null, from: "none" },
      hard: { rule: null, from: "none" },
    },
    escalate_after: 2,
    escalate_from: "global",
  },
};

function view(project?: number) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ModelAreaReport project={project} />
    </QueryClientProvider>,
  );
}

test("таблица: экзамен и факт отдельными колонками", async () => {
  mockApi({
    "GET /api/projects/1/exam-report": REPORT,
    "GET /api/projects/1/rule-proposals": [],
    "GET /api/models": [],
  });
  view(1);
  const table = await screen.findByRole("table", { name: "Вид работы × модель" });
  const row = within(table).getByText("WEB").closest("tr")!;
  expect(row.textContent).toContain("7 из 10");
  expect(row.textContent).toContain("85%");
  expect(row.textContent).toContain("$0.50");
  expect(row.textContent).toContain("1.5");
  expect(row.textContent).toContain("$1.25");
  const empty = within(table).getByText("SERVER").closest("tr")!;
  expect(empty.textContent).toContain("—");
  expect(screen.queryByText("Предложения правил")).toBeNull();
});

test("пустое состояние", async () => {
  mockApi({ "GET /api/projects/1/exam-report": [], "GET /api/projects/1/rule-proposals": [], "GET /api/models": [] });
  view(1);
  expect(await screen.findByText("Экзаменов и задач по видам работы пока нет.")).toBeTruthy();
  expect(screen.queryByRole("table")).toBeNull();
});

test("без проекта запросов нет", () => {
  const { calls } = mockApi({});
  view();
  expect(screen.getByText("Выберите проект, чтобы увидеть модели по видам работы.")).toBeTruthy();
  expect(calls).toEqual([]);
});

test("«Применить» шлёт POST с телом и обновляет список", async () => {
  let proposals: RuleProposal[] = [PROPOSAL];
  const { calls } = mockApi({
    "GET /api/projects/1/exam-report": REPORT,
    "GET /api/projects/1/rule-proposals": () => json(proposals),
    "GET /api/models": [],
    "POST /api/projects/1/rule-proposals/apply": () => {
      proposals = [];
      return json(VIEW);
    },
  });
  view(1);
  expect(await screen.findByText("прошла 7 из 10 дешевле остальных")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Применить" }));
  await waitFor(() => expect(screen.queryByText("прошла 7 из 10 дешевле остальных")).toBeNull());
  const posts = sent(calls, "POST", "/api/projects/1/rule-proposals/apply");
  expect(posts).toHaveLength(1);
  expect(posts[0]!.body).toEqual({ area: "WEB", engine: "claude", model: "claude-sonnet-5-5" });
});

test("ошибка применения показана, предложение остаётся", async () => {
  mockApi({
    "GET /api/projects/1/exam-report": REPORT,
    "GET /api/projects/1/rule-proposals": [PROPOSAL],
    "GET /api/models": [],
    "POST /api/projects/1/rule-proposals/apply": () => json({ error: "boom", message: "сломалось" }, 500),
  });
  view(1);
  fireEvent.click(await screen.findByRole("button", { name: "Применить" }));
  expect(await screen.findByText("Не удалось применить правило")).toBeTruthy();
  expect(screen.getByText("прошла 7 из 10 дешевле остальных")).toBeTruthy();
});

test("синхронный throw до запроса не роняет страницу", async () => {
  mockApi({
    "GET /api/projects/1/exam-report": REPORT,
    "GET /api/projects/1/rule-proposals": [{ ...PROPOSAL, area: "web" }],
    "GET /api/models": [],
  });
  view(1);
  fireEvent.click(await screen.findByRole("button", { name: "Применить" }));
  expect(await screen.findByText("Не удалось применить правило")).toBeTruthy();
});
