import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { setLanguageForTests } from "@/i18n";
import { mockApi, newClient } from "../../test/helpers.tsx";
import { McpKeysPage } from "./McpKeysPage.tsx";

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await setLanguageForTests("ru");
});

test("English: «Внешние ИИ» — пустое состояние, кнопки и форма на английском", async () => {
  await setLanguageForTests("en");
  mockApi({ "GET /api/mcp-keys": [] });
  render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter initialEntries={["/mcp-keys"]}>
        <McpKeysPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("No keys yet")).toBeTruthy();
  expect(screen.getByText("Create a key to connect an external AI to the board.")).toBeTruthy();
  const create = screen.getByRole("button", { name: "Create key" });
  await userEvent.setup().click(create);
  expect(screen.getByRole("form", { name: "New MCP key" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  expect(screen.queryByText("Ключей пока нет")).toBeNull();
});
