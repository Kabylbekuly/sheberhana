import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { setLanguageForTests } from "@/i18n";

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await setLanguageForTests("ru");
});

test("English: settings menu and More contain translated labels", async () => {
  await setLanguageForTests("en");
  // Import menu constants after language selection, just as at app startup.
  const { SettingsLayout } = await import("./SettingsLayout.tsx");
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    actor: { kind: "owner", user_id: 1, name: "Owner" }, user: null, projects: [],
  }), { headers: { "Content-Type": "application/json" } })));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/models"]}><SettingsLayout /></MemoryRouter></QueryClientProvider>);
  const nav = screen.getByRole("navigation", { name: "Settings tabs" });
  expect([...nav.querySelectorAll("a")].map((a) => a.textContent)).toEqual([
    "Roles and agents", "Models and engines", "Model choice", "Limits", "Notifications",
  ]);
  const more = screen.getByRole("button", { name: "More" });
  expect(more.getAttribute("aria-expanded")).toBe("false");
  await userEvent.setup().click(more);
  await screen.findByRole("link", { name: "People" });
  expect([...nav.querySelectorAll("a")].slice(5).map((a) => a.textContent)).toEqual([
    "People", "External AIs", "Backup", "Journal",
  ]);
  expect(nav.textContent).not.toMatch(/[А-Яа-яЁё]/);
});
