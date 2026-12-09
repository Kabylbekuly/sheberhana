import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { QueryClientProvider } from "@tanstack/react-query";
import type { AutopilotAction } from "@sheberhana/shared";
import { json, mockApi, newClient, sent } from "../../../test/helpers.tsx";
import { dashboardProject } from "../../../test/fixtures.ts";
import { qk } from "../../../api.ts";
import { JudgedQuestions } from "./JudgedQuestions.tsx";

const decision: AutopilotAction = {
  id: 7, project_id: 1, task_id: "SPR-71", plan_id: null, question_id: null,
  item_kind: "question", item_key: "question:7", action: "judge_answer", status: "ok",
  text: "Выбран SQLite", error: "", created: "2026-12-08 10:00:00",
  undone_at: null, undone_by: null, undoable: true,
  judge: { question: "Какое хранилище?", options: ["SQLite"], answer: "SQLite",
    option: 1, engine: "claude", model: "opus", reason: "Подходит для локальной работы", confidence: 0.95 },
};

function mount() {
  const client = newClient();
  render(<QueryClientProvider client={client}><MemoryRouter>
    <JudgedQuestions project={1} projects={[dashboardProject({ id: 1, name: "alpha" })]} />
  </MemoryRouter></QueryClientProvider>);
  return client;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

test("только успешные ответы судьи: задача, проект, вопрос, ответ, модель, причина, уверенность и время", async () => {
  const { calls } = mockApi({ "GET /api/autopilot/actions": [decision,
    { ...decision, id: 8, status: "failed" }, { ...decision, id: 9, action: "merge", judge: null }] });
  mount();
  const section = await screen.findByTestId("judged-questions");
  expect(within(section).getAllByRole("listitem")).toHaveLength(1);
  for (const text of ["Какое хранилище?", "SQLite", "claude/opus", "Подходит для локальной работы", "95%", "alpha"])
    expect(within(section).getByText(text)).toBeTruthy();
  expect(within(section).getByRole("link", { name: /SPR-71/ }).getAttribute("href")).toBe("/p/1/tasks/SPR-71");
  expect(within(section).getByTitle(decision.created)).toBeTruthy();
  expect(calls[0]?.url).toBe("/api/autopilot/actions?project=1");
});

test("отмена требует подтверждения, отправляет POST и обновляет список и Ждёт меня", async () => {
  let current = decision;
  const { calls } = mockApi({
    "GET /api/autopilot/actions": () => json([current]),
    "POST /api/autopilot/actions/7/undo": () => {
      current = { ...decision, undone_at: "2026-12-08 11:00:00", undone_by: "owner", undoable: false };
      return json(current);
    },
  });
  const client = mount();
  client.setQueryData(qk.dashboard(), {});
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Отменить" }));
  expect(sent(calls, "POST", "/api/autopilot/actions/7/undo")).toHaveLength(0);
  await user.click(screen.getByRole("button", { name: "Отменить решение" }));
  expect(await screen.findByText("Отменено")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Отменить" })).toBeNull();
  expect(sent(calls, "POST", "/api/autopilot/actions/7/undo")).toHaveLength(1);
  await waitFor(() => expect(client.getQueryState(qk.dashboard())?.isInvalidated).toBe(true));
});

test("ошибка 409 показана в строке", async () => {
  mockApi({ "GET /api/autopilot/actions": [decision],
    "POST /api/autopilot/actions/7/undo": () => json({ error: "conflict", message: "Задача уже продолжена" }, 409) });
  mount();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Отменить" }));
  await user.click(screen.getByRole("button", { name: "Отменить решение" }));
  expect(await within(screen.getByRole("listitem")).findByText("Задача уже продолжена")).toBeTruthy();
});

test("нет решений судьи — блок скрыт", async () => {
  mockApi({ "GET /api/autopilot/actions": [{ ...decision, status: "failed" }] });
  const client = mount();
  await waitFor(() => expect(client.getQueryState(qk.autopilotActions(1))?.status).toBe("success"));
  expect(screen.queryByText("Решено без вас")).toBeNull();
});

test("выходы из пауз: успешные judge_permission и retry_env показаны с подписью и текстом, failed и merge — нет", async () => {
  const exit = (over: Partial<AutopilotAction>): AutopilotAction => ({ ...decision, judge: null, item_kind: "hold", ...over });
  mockApi({ "GET /api/autopilot/actions": [
    exit({ id: 20, action: "judge_permission", text: "Разрешена команда npm test: безопасная проверка" }),
    exit({ id: 21, action: "retry_env", task_id: "SPR-72", text: "Повтор на gemini после сбоя окружения" }),
    exit({ id: 22, action: "retry_env", status: "failed", text: "Повтор не удался" }),
    exit({ id: 23, action: "merge", text: "Влита ветка задачи" }),
  ] });
  mount();
  const section = await screen.findByTestId("judged-questions");
  expect(within(section).getAllByRole("listitem")).toHaveLength(2);
  for (const text of ["Разрешил команду", "Разрешена команда npm test: безопасная проверка",
    "Повтор на другом движке", "Повтор на gemini после сбоя окружения"])
    expect(within(section).getByText(text)).toBeTruthy();
  expect(within(section).queryByText("Повтор не удался")).toBeNull();
  expect(within(section).queryByText("Влита ветка задачи")).toBeNull();
});

test("все виды выхода из пауз показаны со своими подписями", async () => {
  const exits: [AutopilotAction["action"], string][] = [
    ["judge_permission", "Разрешил команду"],
    ["retry_env", "Повтор на другом движке"],
    ["repair_env", "Задача-починка"],
    ["rewrite_card", "Карточка переписана"],
    ["recheck_sandbox", "Закрыто по правилу"],
    ["close_owner_todo", "Осталось владельцу"],
  ];
  mockApi({ "GET /api/autopilot/actions": exits.map(([action], i) =>
    ({ ...decision, id: 30 + i, judge: null, item_kind: "hold", action, text: `текст ${action}` })) });
  mount();
  const section = await screen.findByTestId("judged-questions");
  expect(within(section).getAllByRole("listitem")).toHaveLength(exits.length);
  for (const [action, label] of exits) {
    expect(within(section).getByText(label)).toBeTruthy();
    expect(within(section).getByText(`текст ${action}`)).toBeTruthy();
  }
});

test("«Отменить» у close_owner_todo шлёт POST …/undo и помечает строку отменённой", async () => {
  const exit: AutopilotAction = { ...decision, id: 40, judge: null, item_kind: "hold",
    action: "close_owner_todo", text: "Осталось владельцу: оплатить домен" };
  let current = exit;
  const { calls } = mockApi({
    "GET /api/autopilot/actions": () => json([current]),
    "POST /api/autopilot/actions/40/undo": () => {
      current = { ...exit, undone_at: "2026-12-09 12:00:00", undone_by: "owner", undoable: false };
      return json(current);
    },
  });
  const client = mount();
  client.setQueryData(qk.dashboard(), {});
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Отменить" }));
  expect(sent(calls, "POST", "/api/autopilot/actions/40/undo")).toHaveLength(0);
  await user.click(screen.getByRole("button", { name: "Отменить решение" }));
  expect(await screen.findByText("Отменено")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Отменить" })).toBeNull();
  expect(sent(calls, "POST", "/api/autopilot/actions/40/undo")).toHaveLength(1);
});

test("загрузка и ошибка списка с повторной попыткой", async () => {
  mockApi({ "GET /api/autopilot/actions": () => json({ error: "Сбой журнала" }, 500) });
  mount();
  expect(screen.getByText("Загружаю ответы судьи…")).toBeTruthy();
  expect(await screen.findByText("Не удалось загрузить ответы судьи")).toBeTruthy();
  mockApi({ "GET /api/autopilot/actions": [decision] });
  await userEvent.setup().click(screen.getByRole("button", { name: "Повторить" }));
  expect(await screen.findByText("Какое хранилище?")).toBeTruthy();
});
