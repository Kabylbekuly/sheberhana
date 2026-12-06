import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { McpKey } from "@sheberhana/shared";
import { Toaster } from "@/components/ui/sonner";
import { json, mockApi, newClient, sent } from "../../test/helpers.tsx";
import { McpKeysPage, mcpConfig } from "./McpKeysPage.tsx";
import { pickOption } from "../../test/select.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const key = (over: Partial<McpKey> = {}): McpKey => ({
  id: 1,
  name: "Cursor",
  level: "read",
  mode: "auto",
  created: "2026-11-30 10:00:00",
  last_used: null,
  ...over,
});

function mount() {
  render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter initialEntries={["/mcp-keys"]}>
        <Toaster />
        <McpKeysPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

test("список ключей: имя, уровень, режим, последний вызов", async () => {
  mockApi({ "GET /api/mcp-keys": [key(), key({ id: 2, name: "Claude", level: "manage", mode: "ask", last_used: "2026-11-30 09:00:00" })] });
  mount();
  const list = await screen.findByRole("list", { name: "Ключи MCP" });
  const rows = within(list).getAllByRole("listitem");
  expect(rows).toHaveLength(2);
  expect(rows[0]!.textContent).toContain("Cursor");
  expect(rows[0]!.textContent).toContain("Чтение");
  expect(rows[0]!.textContent).toContain("Сам");
  expect(rows[0]!.textContent).toContain("ещё не вызывался");
  expect(rows[1]!.textContent).toContain("Управление");
  expect(rows[1]!.textContent).toContain("Спросить владельца");
  expect(rows[1]!.textContent).toContain("последний вызов");
});

test("пусто и ошибка загрузки", async () => {
  mockApi({ "GET /api/mcp-keys": [] });
  mount();
  expect(await screen.findByText("Ключей пока нет")).toBeTruthy();
  cleanup();
  mockApi({ "GET /api/mcp-keys": () => json({ error: "internal", message: "база упала" }, 500) });
  mount();
  expect(await screen.findByText("Не удалось загрузить ключи")).toBeTruthy();
});

test("создание ключа показывает его один раз — с копированием и конфигурацией MCP", async () => {
  let keys: McpKey[] = [];
  const { calls } = mockApi({
    "GET /api/mcp-keys": () => json(keys),
    "POST /api/mcp-keys": () => {
      keys = [key({ id: 7, name: "Claude Desktop", level: "write", mode: "ask" })];
      return json({ ...keys[0], key: "qjk_SECRET123" }, 201);
    },
  });
  const user = mount();
  await screen.findByText("Ключей пока нет");
  await user.click(screen.getByRole("button", { name: "Создать ключ" }));
  const form = screen.getByRole("form", { name: "Новый ключ MCP" });
  // пустое имя не уходит
  await user.click(within(form).getByRole("button", { name: "Создать ключ" }));
  expect(within(form).getByText("Заполните поле")).toBeTruthy();
  expect(sent(calls, "POST", "/api/mcp-keys")).toHaveLength(0);

  await user.type(within(form).getByLabelText(/Имя/), "Claude Desktop");
  await pickOption(user, within(form).getByLabelText("Уровень"), "write");
  await user.click(within(form).getByRole("button", { name: "Создать ключ" }));
  await waitFor(() => expect(sent(calls, "POST", "/api/mcp-keys")).toHaveLength(1));
  expect(sent(calls, "POST", "/api/mcp-keys")[0]!.body).toEqual({ name: "Claude Desktop", level: "write", mode: "ask" });

  const shown = await screen.findByRole("region", { name: "Новый ключ" });
  expect(within(shown).getByText("qjk_SECRET123")).toBeTruthy();
  expect(within(shown).getByText(/показывается один раз/)).toBeTruthy();
  const config = shown.querySelector("[data-config]")!.textContent!;
  expect(JSON.parse(config)).toEqual({
    mcpServers: { sheberhana: { type: "http", url: `${window.location.origin}/mcp`, headers: { Authorization: "Bearer qjk_SECRET123" } } },
  });

  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await user.click(within(shown).getByRole("button", { name: "Скопировать" }));
  expect(writeText).toHaveBeenCalledWith("qjk_SECRET123");
  await user.click(within(shown).getByRole("button", { name: "Скопировать конфигурацию" }));
  expect(writeText).toHaveBeenLastCalledWith(config);

  // в списке ключ без секрета; после «Готово» секрет больше нигде не виден
  const list = await screen.findByRole("list", { name: "Ключи MCP" });
  expect(within(list).getByText("Claude Desktop")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Готово, ключ сохранён" }));
  expect(screen.queryByText("qjk_SECRET123")).toBeNull();
  expect(screen.queryByRole("region", { name: "Новый ключ" })).toBeNull();
});

test("отзыв ключа — с подтверждением", async () => {
  let keys = [key()];
  const { calls } = mockApi({
    "GET /api/mcp-keys": () => json(keys),
    "DELETE /api/mcp-keys/1": () => {
      keys = [];
      return json({ ok: true });
    },
  });
  const user = mount();
  const list = await screen.findByRole("list", { name: "Ключи MCP" });
  await user.click(within(list).getByRole("button", { name: "Отозвать" }));
  const dialog = await screen.findByRole("alertdialog", { name: "Отозвать ключ?" });
  expect(sent(calls, "DELETE", "/api/mcp-keys/1")).toHaveLength(0);
  await user.click(within(dialog).getByRole("button", { name: "Отозвать ключ" }));
  await waitFor(() => expect(sent(calls, "DELETE", "/api/mcp-keys/1")).toHaveLength(1));
  expect(await screen.findByText("Ключей пока нет")).toBeTruthy();
});

test("mcpConfig: адрес /mcp и ключ в заголовке", () => {
  expect(JSON.parse(mcpConfig("k", "http://127.0.0.1:4100")).mcpServers.sheberhana).toEqual({
    type: "http",
    url: "http://127.0.0.1:4100/mcp",
    headers: { Authorization: "Bearer k" },
  });
});
