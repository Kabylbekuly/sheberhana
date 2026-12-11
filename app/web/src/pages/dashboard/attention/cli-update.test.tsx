import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { json, mockApi, newClient, sent } from "../../../test/helpers.tsx";
import { attentionItem } from "../../../test/fixtures.ts";
import { setLanguageForTests } from "@/i18n";
import { AttentionList } from "./AttentionList.tsx";

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await setLanguageForTests("ru");
});

const ITEM = attentionItem({
  kind: "cli_outdated",
  task_id: null,
  title: null,
  engine: "claude",
  cli_installed: "1.0.0",
  cli_required: "2.0.0",
  cli_update_command: "npm i -g claude@latest",
});
const URL_UPDATE = "/api/engines/claude/update-cli";

function setup(update: () => Response) {
  let items = [ITEM];
  const api = mockApi({
    "GET /api/dashboard/attention": () => json({ items }),
    [`POST ${URL_UPDATE}`]: () => {
      const r = update();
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

test("карточка показывает команду и кнопку", async () => {
  setup(() => json({ ok: true }));
  expect(await screen.findByText("npm i -g claude@latest")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Обновить" })).toBeTruthy();
});

test("клик шлёт POST, успех убирает пункт из списка", async () => {
  const api = setup(() => json({ ok: true }));
  await userEvent.click(await screen.findByRole("button", { name: "Обновить" }));
  await waitFor(() => expect(screen.queryByText("npm i -g claude@latest")).toBeNull());
  expect(sent(api.calls, "POST", URL_UPDATE)).toHaveLength(1);
});

test("отказ показывает текст сервера, кнопка остаётся", async () => {
  setup(() => json({ error: "busy", message: "на движке идут запуски" }, 409));
  await userEvent.click(await screen.findByRole("button", { name: "Обновить" }));
  expect(await screen.findByText(/на движке идут запуски/)).toBeTruthy();
  expect((screen.getByRole("button", { name: "Обновить" }) as HTMLButtonElement).disabled).toBe(false);
});
