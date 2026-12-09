import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { DEFAULT_NOTIFICATION_SETTINGS } from "@sheberhana/shared";
import { setLanguageForTests } from "@/i18n";
import { json, mockApi, newClient } from "../../test/helpers.tsx";
import { NotificationSettingsPage } from "./NotificationSettingsPage.tsx";

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await setLanguageForTests("ru");
});

function renderPage() {
  return render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter initialEntries={["/notifications"]}>
        <NotificationSettingsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

test("English: сводка «Уведомлений» без кириллицы; раскрытия и список проектов по-английски", async () => {
  await setLanguageForTests("en");
  mockApi({
    "GET /api/notifications/settings": {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      telegram: { configured: true, bot: "sheber_bot", paired: true, pairing: false, last_error: null, last_error_at: null },
    },
    "GET /api/notifications/unread-count": { count: 0 },
    "GET /api/projects": [],
    "GET /api/pair/sessions": { items: [] },
  });
  renderPage();
  const summary = await screen.findByRole("region", { name: "Summary" });
  expect(summary.textContent).toContain("browser: off");
  expect(summary.textContent).toContain("Telegram linked");
  expect(summary.textContent).toContain("quiet hours off");
  expect(summary.textContent).toContain("all projects");
  expect(summary.textContent).not.toMatch(/[а-яё]/i);
  expect(screen.getByRole("button", { name: "Phone" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Telegram" })).toBeTruthy();
  const projects = screen.getByRole("button", { name: "Projects" });
  // сводка выбора — рядом с кнопкой раскрытия
  expect(projects.parentElement!.textContent).toContain("all projects");
  await userEvent.setup().click(projects);
  expect(await screen.findByText("No projects yet.")).toBeTruthy();
  expect(screen.getByRole("table", { name: "Event kinds and channels" })).toBeTruthy();
});
