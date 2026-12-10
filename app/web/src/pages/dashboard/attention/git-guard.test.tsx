import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { json, mockApi, newClient } from "../../../test/helpers.tsx";
import { attentionItem } from "../../../test/fixtures.ts";
import { setLanguageForTests } from "@/i18n";
import { AttentionList } from "./AttentionList.tsx";

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await setLanguageForTests("ru");
});

const ITEM = attentionItem({ kind: "git_guard", task_id: null, title: null, text: "путь изменён" });
const GUARD = "/api/projects/1/git-guard";
const view = (over: Record<string, unknown> = {}) => ({
  trusted: [],
  current: [],
  added: [],
  removed: [],
  trusted_at: null,
  trusted_auto: false,
  pending_accept: true,
  ...over,
});

function setup(guard: unknown, accept: unknown) {
  let items = [ITEM];
  const api = mockApi({
    "GET /api/dashboard/attention": () => json({ items }),
    [`GET ${GUARD}`]: guard,
    [`POST ${GUARD}/accept`]: (req: Request) => {
      void req;
      const r = typeof accept === "function" ? (accept as () => Response)() : json(accept);
      if (r.ok) items = [];
      return r;
    },
  });
  render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter>
        <AttentionList />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return api;
}

const open = async () => userEvent.click(await screen.findByRole("button", { name: "Посмотреть набор" }));

test("pending_accept с пустым набором: кнопка подтверждения видна", async () => {
  setup(view(), view({ pending_accept: false }));
  expect(await screen.findByText("Принять")).toBeTruthy();
  await open();
  expect(await screen.findByRole("button", { name: "Подтвердить настройку git" })).toBeTruthy();
  expect(screen.getByText(/нет опасных ключей/)).toBeTruthy();
});

test("принятие: POST accept, пункт исчезает, паузу снимать не просят", async () => {
  const api = setup(view(), view({ pending_accept: false }));
  await open();
  await userEvent.click(await screen.findByRole("button", { name: "Подтвердить настройку git" }));
  await waitFor(() => expect(document.querySelector('li[data-kind="git_guard"]')).toBeNull());
  expect(api.calls.filter((c) => c.method === "POST" && c.url === `${GUARD}/accept`)).toHaveLength(1);
  expect(screen.queryByText(/Снимите задачи с паузы/)).toBeNull();
});

test("ошибка: пункт остаётся, повтор возможен, кнопка не отправляет дважды", async () => {
  let n = 0;
  const api = setup(view(), () => {
    n += 1;
    return n === 1 ? json({ error: "только владелец" }, 403) : json(view({ pending_accept: false }));
  });
  await open();
  const btn = await screen.findByRole("button", { name: "Подтвердить настройку git" });
  await userEvent.click(btn);
  expect(await screen.findByText("Не подтверждено")).toBeTruthy();
  expect(document.querySelector('li[data-kind="git_guard"]')).not.toBeNull();
  await userEvent.click(await screen.findByRole("button", { name: "Подтвердить настройку git" }));
  await waitFor(() => expect(document.querySelector('li[data-kind="git_guard"]')).toBeNull());
  expect(api.calls.filter((c) => c.method === "POST")).toHaveLength(2);
});

test("просмотр набора: показаны записи", async () => {
  const e = { key: "core.hooksPath", value: "/x", hash: "h1" };
  setup(view({ current: [e], added: [e] }), view({ pending_accept: false }));
  await open();
  expect(await screen.findByText("core.hooksPath = /x")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Подтвердить настройку git" })).toBeTruthy();
});
