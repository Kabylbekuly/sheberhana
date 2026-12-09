import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { QueryClientProvider } from "@tanstack/react-query";
import type { OwnerTodo } from "@sheberhana/shared";
import { json, mockApi, newClient, sent } from "../../../test/helpers.tsx";
import { dashboardProject } from "../../../test/fixtures.ts";
import { ownerTodosKeys } from "../../../api/owner-todos.ts";
import { OwnerTodos } from "./OwnerTodos.tsx";

const todo: OwnerTodo = {
  id: 1, project_id: 1, task_id: "SPR-72-WEB-DOMAIN", text: "Оплатить домен для сайта",
  created: "2026-12-08 10:00:00", done_at: null, done_by: null,
};

function mount() {
  const client = newClient();
  render(<QueryClientProvider client={client}><MemoryRouter>
    <OwnerTodos project={1} projects={[dashboardProject({ id: 1, name: "alpha" })]} />
  </MemoryRouter></QueryClientProvider>);
  return client;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

test("два открытых пункта: текст, задача-ссылка, проект и время; «Сделано» шлёт POST и пункт пропадает", async () => {
  let list: OwnerTodo[] = [todo, { ...todo, id: 2, task_id: null, text: "Позвонить в банк", created: "2026-12-08 11:00:00" }];
  const { calls } = mockApi({
    "GET /api/owner-todos": () => json(list),
    "POST /api/owner-todos/1/done": () => {
      list = list.filter((t) => t.id !== 1);
      return json({ ...todo, done_at: "2026-12-09 12:00:00", done_by: "owner" });
    },
  });
  mount();
  const section = await screen.findByTestId("owner-todos");
  expect(within(section).getAllByRole("listitem")).toHaveLength(2);
  expect(within(section).getByText("Оплатить домен для сайта")).toBeTruthy();
  expect(within(section).getByText("Позвонить в банк")).toBeTruthy();
  expect(within(section).getByRole("link", { name: /SPR-72-WEB-DOMAIN/ }).getAttribute("href")).toBe("/p/1/tasks/SPR-72-WEB-DOMAIN");
  expect(within(section).getAllByRole("link", { name: "alpha" })[0]?.getAttribute("href")).toBe("/p/1");
  expect(within(section).getByTitle(todo.created)).toBeTruthy();
  expect(calls[0]?.url).toBe("/api/owner-todos?open=1&project=1");

  const user = userEvent.setup();
  const row = section.querySelector<HTMLElement>('[data-todo-id="1"]')!;
  await user.click(within(row).getByRole("button", { name: "Сделано" }));
  await waitFor(() => expect(screen.queryByText("Оплатить домен для сайта")).toBeNull());
  expect(sent(calls, "POST", "/api/owner-todos/1/done")).toHaveLength(1);
  expect(screen.getByText("Позвонить в банк")).toBeTruthy();
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
});

test("пустой список — блока нет", async () => {
  mockApi({ "GET /api/owner-todos": [] });
  const client = mount();
  await waitFor(() => expect(client.getQueryState(ownerTodosKeys.ownerTodos(1))?.status).toBe("success"));
  expect(screen.queryByText("Дела владельца")).toBeNull();
  expect(screen.queryByTestId("owner-todos")).toBeNull();
});

test("загрузка и ошибка списка с повторной попыткой", async () => {
  mockApi({ "GET /api/owner-todos": () => json({ error: "Сбой списка" }, 500) });
  mount();
  expect(screen.getByText("Загружаю дела владельца…")).toBeTruthy();
  expect(await screen.findByText("Не удалось загрузить дела владельца")).toBeTruthy();
  mockApi({ "GET /api/owner-todos": [todo] });
  await userEvent.setup().click(screen.getByRole("button", { name: "Повторить" }));
  expect(await screen.findByText("Оплатить домен для сайта")).toBeTruthy();
});

test("ошибка POST «Сделано» показана у строки, кнопка остаётся", async () => {
  mockApi({
    "GET /api/owner-todos": [todo],
    "POST /api/owner-todos/1/done": () => json({ error: "conflict", message: "Дело уже закрыто" }, 409),
  });
  mount();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Сделано" }));
  const row = screen.getByTestId("owner-todos").querySelector<HTMLElement>('[data-todo-id="1"]')!;
  expect(await within(row).findByText("Дело уже закрыто")).toBeTruthy();
  expect(within(row).getByRole("button", { name: "Сделано" })).toBeTruthy();
});

test("синхронный throw при «Сделано» обработан и не ломает блок", async () => {
  mockApi({ "GET /api/owner-todos": [todo] });
  mount();
  const user = userEvent.setup();
  await screen.findByRole("button", { name: "Сделано" });
  vi.stubGlobal("fetch", () => {
    throw new Error("Синхронный сбой сети");
  });
  await user.click(screen.getByRole("button", { name: "Сделано" }));
  const row = screen.getByTestId("owner-todos").querySelector<HTMLElement>('[data-todo-id="1"]')!;
  expect(await within(row).findByText("Синхронный сбой сети")).toBeTruthy();
  expect(within(row).getByRole("button", { name: "Сделано" })).toBeTruthy();
});
