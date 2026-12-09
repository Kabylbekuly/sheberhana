import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockApi, renderAt, sent } from "../../test/helpers.tsx";
import { model } from "../../test/fixtures.ts";
import { pickOption } from "../../test/select.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const ENGINES = [
  { name: "claude", installed: true, version: "2.1.0" },
  { name: "antigravity", installed: false, message: "CLI не найден" },
];
const A = model({ id: 1, model_id: "claude-sonnet-5-5", engine: "claude", name: "Sonnet", tier: "mid" });
const B = model({
  id: 2,
  model_id: "claude-haiku-5-5",
  engine: "claude",
  name: "Haiku",
  tier: "cheap",
  price_input: 0,
  price_output: 0,
  price_cache_read: 0,
  price_cache_write: 0,
});
const OPUS = model({ id: 4, model_id: "claude-opus-5-5", engine: "claude", name: "Opus", tier: "strong" });
const FABLE = model({ id: 5, model_id: "claude-fable-5-2", engine: "claude", name: "Fable", tier: "strong" });
const GEM_PRO = model({
  id: 6,
  provider: "google",
  model_id: "gemini-4-neon-high",
  engine: "antigravity",
  name: "Gemini 4 Neon",
  tier: "strong",
});
const GEM_FLASH = model({
  id: 7,
  provider: "google",
  model_id: "gemini-3.8-flash-medium",
  engine: "antigravity",
  name: "Gemini 3.8 Flash",
  tier: "mid",
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/models": [A, B],
    "GET /api/engines": ENGINES,
    ...over,
  });
}

function section(name: string) {
  return within(screen.getByRole("region", { name }));
}

/** Кнопки «Добавить модель»: первая — в шапке страницы, остальные — в пустых разделах. */
function addButtons() {
  return screen.getAllByRole("button", { name: "Добавить модель" });
}

test("разделы по движку: Claude с моделями, Antigravity с двумя моделями Gemini, пустой Codex; статус без ссылки на движки", async () => {
  api({ "GET /api/models": [GEM_PRO, GEM_FLASH, OPUS, FABLE, A, B] });
  renderAt("/models");
  await screen.findByText("Gemini 4 Neon");
  expect(screen.queryByRole("region", { name: "Gemini" })).toBeNull();
  const claude = section("Claude");
  for (const name of ["Opus", "Fable", "Sonnet", "Haiku"]) expect(claude.getByText(name)).toBeTruthy();
  const agy = section("Antigravity");
  expect(agy.getByText("Gemini 4 Neon")).toBeTruthy();
  expect(agy.getByText("Gemini 3.8 Flash")).toBeTruthy();
  expect(agy.getByText("не установлен")).toBeTruthy();
  expect(claude.getByText("установлен")).toBeTruthy();
  const codex = section("Codex");
  expect(codex.getByText("Моделей нет")).toBeTruthy();
  expect(codex.getByRole("button", { name: "Добавить модель" })).toBeTruthy();
});

test("нет ссылки на /engines; есть ссылка «Рейтинг моделей» на /ratings", async () => {
  api();
  renderAt("/models");
  await screen.findByText("Sonnet");
  expect(screen.queryByRole("link", { name: "Движки" })).toBeNull();
  expect(document.querySelector('a[href="/engines"]')).toBeNull();
  expect(screen.getByRole("link", { name: "Рейтинг моделей" }).getAttribute("href")).toBe("/ratings");
});

test("внутри раздела: сильные, средние, дешёвые, без уровня", async () => {
  // Вход в перемешанном порядке: порядок по уровню, при равном — по id.
  api({ "GET /api/models": [B, A, FABLE, OPUS, model({ id: 9, model_id: "claude-x", engine: "claude", name: "X" })] });
  renderAt("/models");
  await screen.findByText("Opus");
  const rows = section("Claude").getAllByRole("row").slice(1);
  // Первая строка ячейки модели — короткое имя (крупно), дальше идёт model_id.
  const names = rows.map((r) => within(r).getAllByRole("cell")[0]!.querySelector("div")!.textContent);
  expect(names).toEqual(["Opus", "Fable", "Sonnet", "Haiku", "X"]);
});

test("пустой каталог: три пустых раздела известных движков", async () => {
  api({ "GET /api/models": [] });
  renderAt("/models");
  expect(await screen.findAllByText("Моделей нет")).toHaveLength(3);
});

test("добавление из пустого раздела: движок выбран, тело запроса и обновлённый список", async () => {
  const created = model({
    id: 3,
    provider: "google",
    model_id: "gemini-4-neon-high",
    engine: "antigravity",
    name: "Gemini 4 Neon",
    tier: "strong",
    price_input: 1.5,
    price_output: 0,
    price_cache_read: 0,
    price_cache_write: 0,
  });
  let items = [A, B];
  const { calls } = api({
    "GET /api/models": () => json(items),
    "POST /api/models": () => {
      items = [...items, created];
      return json(created, 201);
    },
  });
  const user = userEvent.setup();
  renderAt("/models");
  await screen.findByText("Sonnet");
  await user.click(section("Antigravity").getByRole("button", { name: "Добавить модель" }));
  expect((screen.getByLabelText(/Движок/) as HTMLSelectElement).value).toBe("antigravity");
  expect((screen.getByLabelText(/Провайдер/) as HTMLInputElement).value).toBe("google");
  await user.type(screen.getByLabelText(/Идентификатор/), "gemini-4-neon-high");
  await user.type(screen.getByLabelText(/Имя/), "Gemini 4 Neon");
  await pickOption(user, screen.getByLabelText("Уровень"), "strong");
  await user.type(screen.getByLabelText(/Цена входа/), "1,5");
  await user.click(screen.getByRole("button", { name: "Добавить" }));
  expect(await screen.findByText("Gemini 4 Neon")).toBeTruthy();
  const post = calls.find((c) => c.method === "POST");
  expect(post?.body).toEqual({
    engine: "antigravity",
    provider: "google",
    model_id: "gemini-4-neon-high",
    name: "Gemini 4 Neon",
    tier: "strong",
    connection: "cli",
    price_input: 1.5,
    price_output: 0,
    price_cache_read: 0,
    price_cache_write: 0,
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(await screen.findByText("Модель добавлена")).toBeTruthy();
});

test("409 показан в окне", async () => {
  api({ "POST /api/models": () => json({ error: "conflict", message: "такая модель уже есть" }, 409) });
  const user = userEvent.setup();
  renderAt("/models");
  await screen.findByText("Sonnet");
  await user.click(addButtons()[0]!);
  await user.type(screen.getByLabelText(/Идентификатор/), "claude-sonnet-5-5");
  await user.type(screen.getByLabelText(/Имя/), "Sonnet");
  await user.click(screen.getByRole("button", { name: "Добавить" }));
  const alert = await screen.findByRole("alert");
  expect(within(alert).getByText("такая модель уже есть")).toBeTruthy();
});

test("правка шлёт имя, уровень, подключение и цены", async () => {
  const { calls } = api({
    "PATCH /api/models/1": () => json({ ...A, name: "Sonnet 5", tier: "strong", connection: "api_key", price_input: 4 }),
  });
  const user = userEvent.setup();
  renderAt("/models");
  await screen.findByText("Sonnet");
  await user.click(screen.getByRole("button", { name: "Изменить claude-sonnet-5-5" }));
  expect(screen.queryByLabelText(/Провайдер/)).toBeNull();
  expect(screen.queryByLabelText("Движок")).toBeNull();
  const name = screen.getByLabelText(/Имя/) as HTMLInputElement;
  expect(name.value).toBe("Sonnet");
  expect((screen.getByLabelText("Уровень") as HTMLSelectElement).value).toBe("mid");
  await user.clear(name);
  await user.type(name, "Sonnet 5");
  await pickOption(user, screen.getByLabelText("Уровень"), "strong");
  await pickOption(user, screen.getByLabelText("Подключение"), "api_key");
  const input = screen.getByLabelText(/Цена входа/);
  await user.clear(input);
  await user.type(input, "4");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(await screen.findByText("Сохранено")).toBeTruthy();
  const patch = calls.find((c) => c.method === "PATCH");
  expect(patch?.body).toEqual({
    name: "Sonnet 5",
    tier: "strong",
    connection: "api_key",
    price_input: 4,
    price_output: 15,
    price_cache_read: 0.3,
    price_cache_write: 3.75,
  });
});

test("правка: уровень «без уровня» шлёт null", async () => {
  const { calls } = api({ "PATCH /api/models/1": () => json({ ...A, tier: null }) });
  const user = userEvent.setup();
  renderAt("/models");
  await screen.findByText("Sonnet");
  await user.click(screen.getByRole("button", { name: "Изменить claude-sonnet-5-5" }));
  await pickOption(user, screen.getByLabelText("Уровень"), "");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(calls.find((c) => c.method === "PATCH")?.body).toMatchObject({ tier: null });
});

test("пустое имя не отправляется", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/models");
  await screen.findByText("Sonnet");
  await user.click(screen.getByRole("button", { name: "Изменить claude-sonnet-5-5" }));
  await user.clear(screen.getByLabelText(/Имя/));
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  expect(await screen.findByText("Укажите имя")).toBeTruthy();
  expect(calls.some((c) => c.method === "PATCH")).toBe(false);
});

test("отрицательная цена не отправляется", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/models");
  await screen.findByText("Sonnet");
  await user.click(addButtons()[0]!);
  await user.type(screen.getByLabelText(/Идентификатор/), "gpt-x");
  await user.type(screen.getByLabelText(/Имя/), "GPT X");
  await user.type(screen.getByLabelText(/Цена выхода/), "-1");
  await user.click(screen.getByRole("button", { name: "Добавить" }));
  expect(await screen.findByText("Цена — число не меньше 0")).toBeTruthy();
  expect(calls.some((c) => c.method === "POST")).toBe(false);
});

test("«Найти новые модели»: новые по движкам, ошибка, движки без списка; добавляются только отмеченные", async () => {
  const SOL = { provider: "openai", model_id: "gpt-6.2-sol", name: "GPT-6.2-Sol" };
  const LUNA = { provider: "openai", model_id: "gpt-6-luna", name: "GPT-6-Luna" };
  let items = [A, B];
  const { calls } = api({
    "GET /api/models": () => json(items),
    "GET /api/models/discover": [
      { engine: "claude", supported: false, total: 0, fresh: [] },
      { engine: "codex", supported: true, total: 8, fresh: [SOL, LUNA] },
      { engine: "qwen", supported: true, total: 3, fresh: [] },
      { engine: "antigravity", supported: true, error: "agy: нет входа", total: 0, fresh: [] },
    ],
    "POST /api/models": async (req: Request) => {
      const body = (await req.json()) as { model_id: string; name: string };
      const created = model({ id: 10, provider: "openai", engine: "codex", tier: null, ...body });
      items = [...items, created];
      return json(created, 201);
    },
  });
  const user = userEvent.setup();
  renderAt("/models");
  await screen.findByText("Sonnet");
  await user.click(screen.getByRole("button", { name: "Найти новые модели" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(await dialog.findByText("GPT-6.2-Sol")).toBeTruthy();
  expect(dialog.getByText("Новых нет — все 3 моделей CLI уже в списке.")).toBeTruthy();
  expect(dialog.getByText("Список не получен: agy: нет входа")).toBeTruthy();
  expect(dialog.getByText(/Claude: CLI не показывает список моделей/)).toBeTruthy();
  expect((dialog.getByRole("button", { name: "Добавить выбранные" }) as HTMLButtonElement).disabled).toBe(true);
  await user.click(dialog.getByLabelText(/GPT-6.2-Sol/));
  await user.click(dialog.getByRole("button", { name: "Добавить выбранные (1)" }));
  expect(await screen.findByText("Модель добавлена")).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  const posts = calls.filter((c) => c.method === "POST");
  expect(posts.map((c) => c.body)).toEqual([
    { engine: "codex", provider: "openai", model_id: "gpt-6.2-sol", name: "GPT-6.2-Sol", tier: null, connection: "cli" },
  ]);
  expect(await section("Codex").findByText("GPT-6.2-Sol")).toBeTruthy();
});

// --- сводка движков и «Дополнительно» (SPR-73-WEB-MODELS_ENGINES_MERGE)

/** Кнопка раскрытия в теле страницы, а не в левой навигации «Настроек» (там тоже есть «Дополнительно»). */
function pageToggle(name: string): HTMLElement {
  const btn = screen.getAllByRole("button", { name }).find((b) => !b.closest("nav"));
  if (!btn) throw new Error(`нет кнопки «${name}» вне навигации`);
  return btn;
}

function summaryRow(engine: string): HTMLElement {
  const summary = within(screen.getByRole("region", { name: "Движки" }));
  const row = summary.getByText(engine).closest("tr");
  if (!row) throw new Error(`нет строки ${engine}`);
  return row;
}

const MEMORY = {
  total_bytes: 16 * 2 ** 30,
  available_bytes: Math.round(2.3 * 2 ** 30),
  min_free_mb: 2048,
  auto_min_free_mb: 2048,
  custom: false,
  agent_mb: 512,
};
const LIMITS = {
  run_silent_min: 25,
  run_max_min: 120,
  default_silent_min: 25,
  default_max_min: 120,
  custom_silent: false,
  custom_max: false,
  machine: { load1: 3.58, cores: 12, load_limit: 24, pressure: "normal", swap_used_bytes: 3.5 * 2 ** 30, swap_total_bytes: 5 * 2 ** 30, overloaded: null },
};
const RELIABILITY = { settings: { window: 20, min_runs: 5, max_failure_share: 0.25, overrides: {} }, items: [] };

test("сводка сверху: установлен с версией, число моделей, не установлен — кнопка выключена", async () => {
  api();
  renderAt("/models");
  await screen.findByText("Sonnet");
  const claude = summaryRow("claude");
  expect(within(claude).getByText("установлен")).toBeTruthy();
  expect(within(claude).getByText("2.1.0")).toBeTruthy();
  expect(within(claude).getByText("2")).toBeTruthy();
  expect((within(claude).getByRole("button", { name: "Проверить подключение" }) as HTMLButtonElement).disabled).toBe(false);
  const agy = summaryRow("antigravity");
  expect(within(agy).getByText("не установлен")).toBeTruthy();
  expect(within(agy).getByText("CLI не найден")).toBeTruthy();
  expect((within(agy).getByRole("button", { name: "Проверить подключение" }) as HTMLButtonElement).disabled).toBe(true);
});

test("сводка: пустой список движков", async () => {
  api({ "GET /api/engines": [] });
  renderAt("/models");
  expect(await screen.findByText("у сервиса нет движков")).toBeTruthy();
});

test("сводка: ошибка загрузки движков и повтор; имя движка из прототипа не ломает заголовок", async () => {
  let fail = true;
  api({
    "GET /api/engines": () =>
      fail
        ? json({ error: "internal", message: "движки недоступны" }, 500)
        : json([...ENGINES, { name: "toString", installed: true, version: "1.0.0" }]),
    "GET /api/models": [A, model({ id: 8, model_id: "custom-1", engine: "toString", name: "Custom 1" })],
  });
  const user = userEvent.setup();
  renderAt("/models");
  const summary = within(await screen.findByRole("region", { name: "Движки" }));
  expect(await summary.findByText("движки недоступны")).toBeTruthy();
  fail = false;
  await user.click(summary.getByRole("button", { name: "Повторить" }));
  expect(await summary.findByText("2.1.0")).toBeTruthy();
  expect(section("toString").getByText("Custom 1")).toBeTruthy();
});

test("«Проверить подключение» у установленного движка шлёт POST (по умолчанию и с выбранной моделью) и показывает результат", async () => {
  const { calls } = api({ "POST /api/engines/claude/ping": { name: "claude", ok: true, message: "ok", seconds: 3 } });
  const user = userEvent.setup();
  renderAt("/models");
  await screen.findByText("Sonnet");
  const claude = summaryRow("claude");
  await user.click(within(claude).getByRole("button", { name: "Проверить подключение" }));
  expect(await within(claude).findByText("отвечает")).toBeTruthy();
  expect(sent(calls, "POST", "/api/engines/claude/ping")).toHaveLength(1);
  expect(sent(calls, "POST", "/api/engines/claude/ping")[0]?.body).toEqual({});
  await user.click(within(claude).getByRole("button", { name: "Модель" }));
  await pickOption(user, await within(claude).findByLabelText("Модель для claude"), "claude-sonnet-5-5");
  await user.click(within(claude).getByRole("button", { name: "Проверить подключение" }));
  await vi.waitFor(() => expect(sent(calls, "POST", "/api/engines/claude/ping")).toHaveLength(2));
  expect(sent(calls, "POST", "/api/engines/claude/ping")[1]?.body).toEqual({ model: "claude-sonnet-5-5" });
});

test("при открытии запрашиваются только модели и движки; служебные — после раскрытия «Дополнительно»", async () => {
  const { calls } = api({
    "GET /api/engines/memory": MEMORY,
    "GET /api/engines/run-limits": LIMITS,
    "GET /api/engines/reliability": RELIABILITY,
  });
  const user = userEvent.setup();
  renderAt("/models");
  await screen.findByText("Sonnet");
  expect(sent(calls, "GET", "/api/models")).toHaveLength(1);
  expect(sent(calls, "GET", "/api/engines")).toHaveLength(1);
  expect(sent(calls, "GET", "/api/engines/run-limits")).toHaveLength(0);
  expect(sent(calls, "GET", "/api/engines/memory")).toHaveLength(0);
  expect(sent(calls, "GET", "/api/engines/reliability")).toHaveLength(0);
  await user.click(pageToggle("Дополнительно"));
  await vi.waitFor(() => expect(sent(calls, "GET", "/api/engines/run-limits")).toHaveLength(1));
  expect(sent(calls, "GET", "/api/engines/memory")).toHaveLength(1);
  expect(sent(calls, "GET", "/api/engines/reliability")).toHaveLength(1);
  expect(await screen.findByRole("region", { name: "Сторож запуска" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "Память машины" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "Надёжность" })).toBeTruthy();
});
