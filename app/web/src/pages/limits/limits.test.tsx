import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockApi, renderAt } from "../../test/helpers.tsx";
import { engineLimit, engineLimits, engineQuota, quota, quotaPeriod } from "../../test/fixtures.ts";
import { pickOption } from "../../test/select.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/limits": { engines: {} },
    "GET /api/quota": quota(),
    "PUT /api/limits": (r: Request) => r.json().then((b) => json(b)),
    ...over,
  });
}

const card = async (name: string) => within(await screen.findByRole("region", { name }));

test("пустые настройки: три карточки с выключенным переключателем", async () => {
  api();
  renderAt("/limits");
  for (const name of ["claude", "codex", "antigravity"]) {
    const c = await card(name);
    expect(c.getByRole("switch", { name: `Учитывать лимиты ${name}` }).getAttribute("aria-checked")).toBe("false");
  }
});

test("значения по умолчанию — серой подсказкой под полем, поля узкой сеткой", async () => {
  api();
  renderAt("/limits");
  const c = await card("claude");
  expect(c.getByLabelText("Окно, часов").getAttribute("aria-describedby")).toBeTruthy();
  expect(c.getByText("по умолчанию 5")).toBeTruthy();
  expect(c.getByText("по умолчанию пн")).toBeTruthy();
  expect(c.getByText("по умолчанию 00:00")).toBeTruthy();
  expect(c.getByTestId("limit-fields").className).toContain("160px");
});

test("включить claude, заполнить и сохранить", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/limits");
  const c = await card("claude");
  await user.click(c.getByRole("switch", { name: /^Учитывать лимиты / }));
  const hours = c.getByLabelText("Окно, часов");
  await user.clear(hours);
  await user.type(hours, "5");
  await user.type(c.getByLabelText("На окно: токенов"), "500000");
  await user.type(c.getByLabelText("На неделю: $"), "40");
  await pickOption(user, c.getByLabelText("Неделя начинается: день"), "1");
  const time = c.getByLabelText("Неделя начинается: время");
  await user.clear(time);
  await user.type(time, "09:00");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  expect((await screen.findAllByText("Сохранено")).length).toBeGreaterThan(0);
  const puts = calls.filter((x) => x.method === "PUT");
  expect(puts).toHaveLength(1);
  expect(puts[0]?.body).toEqual({
    engines: {
      claude: {
        window_hours: 5,
        window_tokens: 500000,
        window_usd: null,
        week_tokens: null,
        week_usd: 40,
        week_start: { weekday: 1, time: "09:00" },
      },
    },
  });
});

test("запятая как десятичный разделитель", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/limits");
  const c = await card("antigravity");
  await user.click(c.getByRole("switch", { name: /^Учитывать лимиты / }));
  await user.type(c.getByLabelText("На окно: $"), "2,5");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.some((x) => x.method === "PUT")).toBe(true));
  const body = calls.find((x) => x.method === "PUT")?.body as { engines: { antigravity: { window_usd: number } } };
  expect(body.engines.antigravity.window_usd).toBe(2.5);
});

test("окно 0 и токены «abc» — ошибка под полем, запроса нет", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/limits");
  const c = await card("claude");
  await user.click(c.getByRole("switch", { name: /^Учитывать лимиты / }));
  const hours = c.getByLabelText("Окно, часов");
  await user.clear(hours);
  await user.type(hours, "0");
  await user.type(c.getByLabelText("На окно: токенов"), "abc");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  expect(await c.findByText("Целое число от 1 до 168")).toBeTruthy();
  expect(c.getByText("Целое число больше 0 или пусто")).toBeTruthy();
  expect(calls.some((x) => x.method === "PUT")).toBe(false);
});

test("выключенный ранее заданный движок не попадает в PUT", async () => {
  const { calls } = api({
    "GET /api/limits": engineLimits({ engines: { claude: engineLimit(), codex: engineLimit({ window_hours: 3 }) } }),
  });
  const user = userEvent.setup();
  renderAt("/limits");
  const c = await card("claude");
  await user.click(c.getByRole("switch", { name: /^Учитывать лимиты / }));
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.some((x) => x.method === "PUT")).toBe(true));
  const body = calls.find((x) => x.method === "PUT")?.body as { engines: Record<string, unknown> };
  expect(Object.keys(body.engines)).toEqual(["codex"]);
});

test("ошибка 400 показана на странице", async () => {
  api({
    "GET /api/limits": engineLimits(),
    "PUT /api/limits": () => json({ error: "bad_request", message: "неверные лимиты" }, 400),
  });
  const user = userEvent.setup();
  renderAt("/limits");
  await user.click(await screen.findByRole("button", { name: "Сохранить" }));
  const alert = await screen.findByRole("alert");
  expect(within(alert).getByText("неверные лимиты")).toBeTruthy();
});

test("строка текущего запаса у включённого движка", async () => {
  api({
    "GET /api/limits": engineLimits({ engines: { claude: engineLimit({ window_tokens: 500000 }) } }),
    "GET /api/quota": quota({
      engines: [
        engineQuota({
          engine: "claude",
          configured: true,
          window: quotaPeriod({
            spent_tokens: 120000,
            limit_tokens: 500000,
            resets_at: "2026-11-20 15:00:00",
            level: "ok",
          }),
        }),
      ],
    }),
  });
  renderAt("/limits");
  expect(await screen.findByText("окно: потрачено 120 тыс. из 500 тыс., сброс в 15:00")).toBeTruthy();
});
