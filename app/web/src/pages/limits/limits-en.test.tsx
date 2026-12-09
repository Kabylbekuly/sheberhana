import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { setLanguageForTests } from "@/i18n";
import { json, mockApi, renderAt } from "../../test/helpers.tsx";
import { engineLimit, engineLimits, engineQuota, quota, quotaPeriod } from "../../test/fixtures.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await setLanguageForTests("ru");
});

test("English: сводка «Лимитов» без кириллицы — потолок, расход, «не задан» и раскрытия по-английски", async () => {
  await setLanguageForTests("en");
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/limits": engineLimits({ engines: { claude: engineLimit({ window_tokens: 500000, week_usd: 40 }) } }),
    "GET /api/quota": quota({
      engines: [
        engineQuota({
          engine: "claude",
          configured: true,
          window: quotaPeriod({ spent_tokens: 120000, limit_tokens: 500000 }),
          week: quotaPeriod({ spent_usd: 5, limit_usd: 40 }),
        }),
        engineQuota({ engine: "codex" }),
        engineQuota({ engine: "antigravity" }),
      ],
    }),
    "PUT /api/limits": (r: Request) => r.json().then((b) => json(b)),
  });
  renderAt("/limits");
  const summary = await screen.findByRole("region", { name: "Engine summary" });
  await waitFor(() => expect(summary.textContent).toContain("spent:"));
  expect(summary.textContent).toContain("cap: window: 500k, week: $40.00");
  expect(summary.textContent).toContain("spent: window: 120k / $0.00, week: 0 / $5.00");
  expect(summary.textContent!.match(/not set/g)).toHaveLength(2);
  expect(summary.textContent).not.toMatch(/[а-яё]/i);
  expect(screen.getByRole("button", { name: "How it's counted" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
});
