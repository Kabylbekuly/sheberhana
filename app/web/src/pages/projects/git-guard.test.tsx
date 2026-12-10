import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { json, mockApi, newClient } from "../../test/helpers.tsx";
import { setLanguageForTests } from "@/i18n";
import { Toaster } from "@/components/ui/sonner";
import { GitGuardPanel } from "./GitGuardPanel.tsx";

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await setLanguageForTests("ru");
});

const GUARD = "/api/projects/1/git-guard";
const base = { trusted: [], current: [], added: [], removed: [], trusted_at: null, trusted_auto: false, pending_accept: false };

function setup(guard: unknown, accept: unknown = base) {
  const api = mockApi({ [`GET ${GUARD}`]: guard, [`POST ${GUARD}/accept`]: accept });
  render(
    <QueryClientProvider client={newClient()}>
      <Toaster />
      <GitGuardPanel pid={1} />
    </QueryClientProvider>,
  );
  return api;
}

test("обычная подтверждённая конфигурация: кнопки нет", async () => {
  setup(base);
  expect(await screen.findByText("Настройка git не менялась с подтверждения.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Подтвердить настройку git" })).toBeNull();
});

test("pending_accept с пустым набором даёт кнопку, принятие без подсказки о паузе", async () => {
  const api = setup({ ...base, pending_accept: true });
  await userEvent.click(await screen.findByRole("button", { name: "Подтвердить настройку git" }));
  expect(await screen.findByText("Настройка git подтверждена")).toBeTruthy();
  expect(screen.queryByText(/Снимите задачи с паузы/)).toBeNull();
  await waitFor(() => expect(screen.queryByRole("button", { name: "Подтвердить настройку git" })).toBeNull());
  expect(api.calls.filter((c) => c.method === "POST")).toHaveLength(1);
});

test("добавленные ключи: после принятия напоминание о паузе", async () => {
  const e = { key: "core.hooksPath", value: "/x", hash: "h" };
  setup({ ...base, added: [e], current: [e] });
  await userEvent.click(await screen.findByRole("button", { name: "Подтвердить настройку git" }));
  expect(await screen.findByText(/Снимите задачи с паузы/)).toBeTruthy();
});

test("ошибка принятия остаётся с повтором", async () => {
  setup({ ...base, pending_accept: true }, () => json({ error: "нет прав" }, 403));
  await userEvent.click(await screen.findByRole("button", { name: "Подтвердить настройку git" }));
  expect(await screen.findByText("Не подтверждено")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Подтвердить настройку git" })).toBeTruthy();
});
