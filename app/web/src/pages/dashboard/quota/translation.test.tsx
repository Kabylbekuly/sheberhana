import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { setLanguageForTests } from "@/i18n";
import { mockApi, newClient } from "../../../test/helpers.tsx";
import { engineQuota, quota, quotaPeriod } from "../../../test/fixtures.ts";
import { QuotaTiles } from "./QuotaTiles.tsx";

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await setLanguageForTests("ru");
});

test("English quota keeps reset and limit times readable", async () => {
  await setLanguageForTests("en");
  mockApi({
    "GET /api/quota": quota({
      now: "2026-11-20 10:15:00",
      engines: [engineQuota({
        engine: "claude",
        configured: true,
        level: "over",
        window_hours: 5,
        window: quotaPeriod({
          since: "2026-11-20 08:00:00",
          resets_at: "2026-11-20 13:00:00",
          used_pct: 100,
          left_pct: 0,
          level: "over",
          source: "engine",
        }),
        hit: {
          engine: "claude", text: "server text", time: "2026-11-20 10:00:00",
          until: "2026-11-21 15:00:00", until_known: false,
          project_id: 1, task_id: null, run_id: null, agent: "dev-1",
        },
      })],
    }),
  });
  render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter><QuotaTiles /></MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("5 h window")).toBeTruthy();
  expect(screen.getByText("resets in 2 h 45 min (at 13:00)")).toBeTruthy();
  expect(screen.getByText("quota reached, until about 21.11 15:00")).toBeTruthy();
  expect(screen.getByText("used 100% · remaining 0%")).toBeTruthy();
  expect(screen.getByRole("progressbar", { name: "quota used" })).toBeTruthy();
});
