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

type User = ReturnType<typeof userEvent.setup>;

/** Карточка движка живёт в раскрытии: раскрыть и вернуть её содержимое. */
async function openEngine(user: User, name: string) {
  await user.click(await screen.findByRole("button", { name }));
  return within(await screen.findByRole("region", { name }));
}

test("пустые настройки: три свёрнутых движка, в раскрытии — выключенный переключатель", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/limits");
  for (const name of ["claude", "codex", "antigravity"]) {
    expect(screen.queryByRole("region", { name })).toBeNull();
    const c = await openEngine(user, name);
    expect(c.getByRole("switch", { name: `Учитывать лимиты ${name}` }).getAttribute("aria-checked")).toBe("false");
  }
});

test("значения по умолчанию — серой подсказкой под полем, поля узкой сеткой", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/limits");
  const c = await openEngine(user, "claude");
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
  const c = await openEngine(user, "claude");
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
  const c = await openEngine(user, "antigravity");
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
  const c0 = await openEngine(user, "claude");
  await user.click(c0.getByRole("switch", { name: /^Учитывать лимиты / }));
  const hours = c0.getByLabelText("Окно, часов");
  await user.clear(hours);
  await user.type(hours, "0");
  await user.type(c0.getByLabelText("На окно: токенов"), "abc");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  // ошибка проверки пересоздаёт раскрытие — карточку берём заново
  const c = within(await screen.findByRole("region", { name: "claude" }));
  expect(await c.findByText("Целое число от 1 до 168")).toBeTruthy();
  expect(c.getByText("Целое число больше 0 или пусто")).toBeTruthy();
  expect(calls.some((x) => x.method === "PUT")).toBe(false);
});

test("ошибка проверки раскрывает свёрнутую карточку движка", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/limits");
  const c = await openEngine(user, "claude");
  await user.click(c.getByRole("switch", { name: /^Учитывать лимиты / }));
  await user.type(c.getByLabelText("На окно: токенов"), "abc");
  await user.click(screen.getByRole("button", { name: "claude" }));
  expect(screen.queryByRole("region", { name: "claude" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  const again = within(await screen.findByRole("region", { name: "claude" }));
  expect(again.getByText("Целое число больше 0 или пусто")).toBeTruthy();
  expect((again.getByLabelText("На окно: токенов") as HTMLInputElement).value).toBe("abc");
  expect(calls.some((x) => x.method === "PUT")).toBe(false);
});

test("выключенный ранее заданный движок не попадает в PUT", async () => {
  const { calls } = api({
    "GET /api/limits": engineLimits({ engines: { claude: engineLimit(), codex: engineLimit({ window_hours: 3 }) } }),
  });
  const user = userEvent.setup();
  renderAt("/limits");
  const c = await openEngine(user, "claude");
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

test("строка текущего запаса у включённого движка — в раскрытии", async () => {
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
  const user = userEvent.setup();
  renderAt("/limits");
  await openEngine(user, "claude");
  // строки запаса — под карточкой в том же раскрытии, вне region карточки
  expect(await screen.findByText("окно: потрачено 120 тыс. из 500 тыс., сброс в 15:00")).toBeTruthy();
});

test("сводка: потолок и расход по каждому движку; форма движка не видна, пока не раскрыта", async () => {
  api({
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
  });
  const user = userEvent.setup();
  renderAt("/limits");
  const summary = await screen.findByRole("region", { name: "Сводка по движкам" });
  await waitFor(() => expect(summary.textContent).toContain("потрачено:"));
  expect(summary.textContent).toContain("потолок: окно: 500 тыс., неделя: $40.00");
  expect(summary.textContent).toContain("потрачено: окно: 120 тыс. / $0.00, неделя: 0 / $5.00");
  expect(summary.textContent).toContain("codex");
  expect(summary.textContent).toContain("antigravity");
  expect(summary.textContent!.match(/не задан/g)).toHaveLength(2);
  // формы движков свёрнуты и не смонтированы
  expect(screen.queryByLabelText("Окно, часов")).toBeNull();
  expect(screen.queryByRole("switch", { name: /Учитывать лимиты/ })).toBeNull();
  const c = await openEngine(user, "claude");
  expect(c.getByLabelText("Окно, часов")).toBeTruthy();
});

test("потолок превышен — карточка движка раскрыта сама, сводка помечает превышение", async () => {
  api({
    "GET /api/limits": engineLimits(),
    "GET /api/quota": quota({
      engines: [
        engineQuota({ engine: "claude", configured: true, level: "over" }),
        engineQuota({ engine: "codex" }),
        engineQuota({ engine: "antigravity" }),
      ],
    }),
  });
  renderAt("/limits");
  expect(await screen.findByRole("region", { name: "claude" })).toBeTruthy();
  expect(screen.queryByRole("region", { name: "codex" })).toBeNull();
  const summary = await screen.findByRole("region", { name: "Сводка по движкам" });
  expect(summary.textContent).toContain("потолок превышен");
});

test("пояснения свёрнуты в «Как считается» и появляются при раскрытии", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/limits");
  const how = await screen.findByRole("button", { name: "Как считается" });
  expect(how.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText(/Приложение считает расход/)).toBeNull();
  await user.click(how);
  expect(screen.getByText(/Приложение считает расход/)).toBeTruthy();
  expect(screen.getByText(/Токены считаются как на странице «Расход»/)).toBeTruthy();
});
