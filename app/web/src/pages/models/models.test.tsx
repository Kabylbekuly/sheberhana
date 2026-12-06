import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockApi, renderAt } from "../../test/helpers.tsx";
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

test("разделы по движку: Claude с моделями, Antigravity с двумя моделями Gemini, пустой Codex; статус и ссылка на движки", async () => {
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
  for (const engine of ["Claude", "Codex", "Antigravity"]) {
    expect(section(engine).getByRole("link", { name: "Движки" }).getAttribute("href")).toBe("/engines");
  }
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
