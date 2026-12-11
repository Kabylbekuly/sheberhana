import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { json, mockApi, renderAt, sent } from "../../test/helpers.tsx";
import { LINK_FAILED, resetRedeemedLinks } from "./LoginPage.tsx";

// Экран «Вход»: при ошибке ссылки показывает команду с полным путём (SPR-87-WEB-SHOW_CLI_COMMAND).

const html = (status: number) => () => new Response("", { status, headers: { "Content-Type": "text/html" } });
const UNAUTH = () => json({ error: "unauthorized", message: "войдите" }, 401);

beforeEach(() => resetRedeemedLinks());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("ошибка входа: команда с полным путём показана моноширинным блоком", async () => {
  mockApi({
    "GET /login/OLD": html(403),
    "GET /api/me": UNAUTH,
    "GET /api/cli-hint": { command: "/Users/x/app/bin/sheberhana open" },
  });
  renderAt("/login/OLD");
  expect(await screen.findByText(LINK_FAILED)).toBeTruthy();
  const block = await screen.findByTestId("cli-command");
  expect(block.textContent).toBe("/Users/x/app/bin/sheberhana open");
  expect(block.tagName).toBe("PRE");
});

test("ошибка входа: command null — блока нет", async () => {
  const { calls } = mockApi({ "GET /login/OLD": html(403), "GET /api/me": UNAUTH, "GET /api/cli-hint": { command: null } });
  renderAt("/login/OLD");
  expect(await screen.findByText(LINK_FAILED)).toBeTruthy();
  await waitFor(() => expect(sent(calls, "GET", "/api/cli-hint")).toHaveLength(1));
  expect(screen.queryByTestId("cli-command")).toBeNull();
});

test("ошибка входа: сбой запроса подсказки — блока нет, экран цел", async () => {
  mockApi({ "GET /login/OLD": html(403), "GET /api/me": UNAUTH, "GET /api/cli-hint": () => json({ error: "x", message: "сбой" }, 500) });
  renderAt("/login/OLD");
  expect(await screen.findByText(LINK_FAILED)).toBeTruthy();
  expect(screen.queryByTestId("cli-command")).toBeNull();
});
