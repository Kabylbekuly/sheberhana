import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { AGENT_PRESETS, ROLE_RIGHTS, STARTUP_ROLES, type Role } from "@sheberhana/shared";
import { json, mockApi, renderAt } from "../../test/helpers.tsx";
import { agent, agentPresets, engineInfo, model } from "../../test/fixtures.ts";
import { pickOption, selectedValue } from "../../test/select.ts";

vi.mock("sonner", async (orig) => ({ ...(await orig<typeof import("sonner")>()), toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const MODELS = [
  model({ id: 1, provider: "anthropic", model_id: "claude-haiku-5-5" }),
  model({ id: 2, provider: "google", model_id: "gemini-pro" }),
  model({ id: 3, provider: "anthropic", model_id: "claude-api-x", connection: "api_key" }),
];
const ROLES: Role[] = STARTUP_ROLES.map((r, i) => ({ ...r, id: i + 1, builtin: true, position: i + 1 }));
const TECHLEAD = ROLES.find((r) => r.key === "techlead")!;
const DEVLEAD = ROLES.find((r) => r.key === "devlead")!;
const BACKEND = ROLES.find((r) => r.key === "backend")!;
const ENGINES =[engineInfo({ name: "claude" }), engineInfo({ name: "antigravity" }), engineInfo({ name: "codex", installed: false })];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/agents": [],
    "GET /api/agents?archived=1": [],
    "GET /api/models": MODELS,
    "GET /api/engines": ENGINES,
    "GET /api/agents/presets": agentPresets(),
    "GET /api/roles": ROLES,
    ...over,
  });
}

/** /agents/new открывается пачкой; поштучная форма — под «Больше настроек». */
async function openNew(user: ReturnType<typeof userEvent.setup>, path = "/agents/new") {
  const r = renderAt(path);
  await user.click(await screen.findByRole("button", { name: "Больше настроек" }));
  return r;
}

function create(): HTMLElement {
  return screen.getAllByRole("button", { name: "Создать" })[0]!;
}

/** Пункты единого `Select`: открыть список, прочитать значение и подпись, закрыть Esc. */
async function optionsOf(user: ReturnType<typeof userEvent.setup>, field: HTMLElement): Promise<{ value: string; label: string }[]> {
  if (field.getAttribute("aria-expanded") !== "true") await user.click(field);
  const items = screen.getAllByRole("option").map((o) => ({
    value: o.getAttribute("data-option-value") ?? "",
    label: o.textContent?.trim() ?? "",
  }));
  await user.keyboard("{Escape}");
  return items;
}

async function modelOptions(user: ReturnType<typeof userEvent.setup>): Promise<string[]> {
  return (await optionsOf(user, screen.getByLabelText(/^Модель/))).map((o) => o.value);
}

test("список: строки, ссылки, потолки и «по умолчанию»", async () => {
  api({
    "GET /api/agents": [
      agent({ id: 3, name: "dev-1", model: "claude-haiku-5-5", budget_usd: 1, budget_tokens: 50000 }),
      agent({ id: 4, name: "rev", role: "reviewer", engine: "antigravity" }),
    ],
  });
  renderAt("/agents");
  const link = await screen.findByRole("link", { name: "dev-1" });
  expect(link.getAttribute("href")).toBe("/agents/3");
  expect(screen.getByRole("heading", { name: /Без роли/ })).toBeTruthy();
  expect(screen.getByText(/Назначьте роль/)).toBeTruthy();
  const dev = within(screen.getByRole("group", { name: "dev-1" }));
  expect(dev.getByText("claude / claude-haiku-5-5")).toBeTruthy();
  expect(dev.getByText("$1.00 · 50 тыс. токенов")).toBeTruthy();
  expect(dev.getByText(/правит код, запускает команды/)).toBeTruthy();
  const rev = within(screen.getByRole("group", { name: "rev" }));
  expect(rev.getByText("по умолчанию")).toBeTruthy();
  expect(rev.getByText("нет")).toBeTruthy();
  expect(rev.getByText(/одобряет или возвращает/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Новый агент" }).getAttribute("href")).toBe("/agents/new");
  expect(screen.getByRole("tab", { name: "Мои агенты" }).getAttribute("aria-selected")).toBe("true");
  expect(document.title).toBe("Шаблоны агентов — SHEBERHANA");
});

test("«Мои агенты»: уровень плашкой и три действия", async () => {
  api({ "GET /api/agents": [agent({ id: 3, name: "dev-1", level: "senior" })] });
  renderAt("/agents");
  const card = within(await screen.findByRole("group", { name: "dev-1" }));
  expect(card.getByText("сеньор").getAttribute("data-level")).toBe("senior");
  expect(card.getByRole("link", { name: "Доработать" }).getAttribute("href")).toBe("/agents/3/edit");
  expect(card.getByRole("link", { name: "Создать копию" }).getAttribute("href")).toBe("/agents/new?copy=3");
  expect(card.getByRole("link", { name: "Открыть" }).getAttribute("href")).toBe("/agents/3");
});

function primaryButtons(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-slot="button"][data-variant="default"]')).map((b) => b.textContent ?? "");
}

test("«Мои агенты» с девятью агентами: одна основная кнопка — «Новый агент», «Доработать» с рамкой", async () => {
  const nine = Array.from({ length: 9 }, (_, i) =>
    agent({ id: 100 + i, name: `agent-${i + 1}`, role: (["worker", "reviewer", "lead"] as const)[i % 3] }),
  );
  api({ "GET /api/agents": nine });
  renderAt("/agents");
  await screen.findByRole("group", { name: "agent-9" });
  expect(primaryButtons()).toEqual(["Новый агент"]);
  const dev = within(screen.getByRole("group", { name: "agent-1" }));
  expect(dev.getByRole("link", { name: "Доработать" }).getAttribute("data-variant")).toBe("outline");
  expect(dev.getByRole("link", { name: "Создать копию" }).getAttribute("data-variant")).toBe("ghost");
  expect(dev.getByRole("link", { name: "Открыть" }).getAttribute("data-variant")).toBe("ghost");
  for (const link of screen.getAllByRole("link", { name: /Доработать|Создать копию|Открыть/ })) {
    expect(link.getAttribute("data-size")).toBe("sm");
  }
  // имя агента — ссылка на страницу агента, растянутая на карточку
  expect(dev.getByRole("link", { name: "agent-1" }).getAttribute("href")).toBe("/agents/100");
});

test("«Готовые» без своих агентов: основная — «Добавить всех», «Новый агент» и «Добавить» с рамкой", async () => {
  api({ "GET /api/agents/presets": agentPresets() });
  renderAt("/agents");
  await screen.findAllByRole("button", { name: "Добавить" });
  expect(primaryButtons()).toEqual(["Добавить всех"]);
  expect(screen.getByRole("link", { name: "Новый агент" }).getAttribute("data-variant")).toBe("outline");
  for (const b of screen.getAllByRole("button", { name: "Добавить" })) expect(b.getAttribute("data-variant")).toBe("outline");
});

test("«Готовые» при своих агентах: основная — «Новый агент»", async () => {
  api({ "GET /api/agents": [agent({ id: 3, name: "dev-1" })], "GET /api/agents/presets": agentPresets() });
  const user = userEvent.setup();
  renderAt("/agents");
  await screen.findByRole("group", { name: "dev-1" });
  await user.click(await screen.findByRole("tab", { name: "Готовые" }));
  await screen.findAllByRole("button", { name: "Добавить" });
  expect(primaryButtons()).toEqual(["Новый агент"]);
});

test("пустой список — открыта «Готовые», девять карточек и строка с «Добавить всех»", async () => {
  api({ "GET /api/agents/presets": agentPresets() });
  renderAt("/agents");
  expect(await screen.findByText("Выберите готовых агентов — их можно доработать после добавления")).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Готовые" }).getAttribute("aria-selected")).toBe("true");
  expect(await screen.findAllByRole("button", { name: "Добавить" })).toHaveLength(9);
  expect(screen.getByRole("button", { name: "Добавить всех" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Новый агент" }).getAttribute("href")).toBe("/agents/new");
  expect(document.title).toBe("Шаблоны агентов — SHEBERHANA");
});

test("«Готовые»: карточки по ролям, уровень, модель, потолок, «когда брать», раскрытие инструкции", async () => {
  api({ "GET /api/agents/presets": agentPresets() });
  const user = userEvent.setup();
  renderAt("/agents");
  const senior = within(await screen.findByRole("group", { name: "Старший разработчик" }));
  expect(senior.getByText("сеньор").getAttribute("data-level")).toBe("senior");
  expect(senior.getByText("claude / claude-opus-5-5")).toBeTruthy();
  expect(senior.getByText("$8.00")).toBeTruthy();
  expect(senior.getByText(/Схема базы, архитектура/)).toBeTruthy();
  expect(senior.queryByText(/Только после плана переходи к коду/)).toBeNull();
  await user.click(senior.getByRole("button", { name: "Показать инструкцию" }));
  expect(senior.getByText(/Только после плана переходи к коду/)).toBeTruthy();
  await user.click(senior.getByRole("button", { name: "Скрыть инструкцию" }));
  expect(senior.queryByText(/Только после плана переходи к коду/)).toBeNull();
  const tones = ["junior", "middle", "senior"].map((l) => document.querySelector(`[data-level="${l}"]`)?.className);
  expect(new Set(tones).size).toBe(3);
  for (const t of ["Исполнители", "Проверяющие", "Lead"]) expect(screen.getByRole("heading", { name: new RegExp(t) })).toBeTruthy();
});

test("«Добавить» — один POST по ключу; карточка становится «Добавлен» со ссылкой «Открыть»", async () => {
  let installed = false;
  const { calls } = api({
    "GET /api/agents/presets": () => json(agentPresets(installed ? ["dev"] : [])),
    "GET /api/agents": () => json(installed ? [agent({ id: 11, name: "dev", level: "middle" })] : []),
    "POST /api/agents/presets/dev": () => {
      installed = true;
      return json(agent({ id: 11, name: "dev", level: "middle" }), 201);
    },
  });
  const user = userEvent.setup();
  renderAt("/agents");
  const card = within(await screen.findByRole("group", { name: "Разработчик" }));
  await user.click(card.getByRole("button", { name: "Добавить" }));
  expect(await card.findByRole("button", { name: "Добавлен" })).toBeTruthy();
  expect(card.getByRole("link", { name: "Открыть" }).getAttribute("href")).toBe("/agents/11");
  expect(calls.filter((c) => c.method === "POST")).toEqual([{ method: "POST", url: "/api/agents/presets/dev", body: undefined }]);
  // агент появился в «Моих»
  await user.click(await screen.findByRole("tab", { name: "Мои агенты" }));
  expect(await screen.findByRole("group", { name: "dev" })).toBeTruthy();
});

test("«Добавить всех» — один POST /presets/install", async () => {
  let installed = false;
  const { calls } = api({
    "GET /api/agents/presets": () => json(agentPresets(installed ? AGENT_PRESETS.map((p) => p.name) : [])),
    "GET /api/agents": () => json(installed ? [agent({ id: 11, name: "dev" })] : []),
    "POST /api/agents/presets/install": () => {
      installed = true;
      return json({ created: [agent({ id: 11, name: "dev" })], skipped: [] });
    },
  });
  const user = userEvent.setup();
  renderAt("/agents");
  await user.click(await screen.findByRole("button", { name: "Добавить всех" }));
  await waitFor(() => expect(screen.queryAllByRole("button", { name: "Добавлен" })).toHaveLength(9));
  expect(calls.filter((c) => c.method === "POST")).toEqual([{ method: "POST", url: "/api/agents/presets/install", body: undefined }]);
  expect(toast.success).toHaveBeenCalledWith("Добавлено агентов: 1", undefined);
});

test("фильтр «сеньор» оставляет только сеньоров, пустая группа скрыта; фильтр по роли", async () => {
  api({ "GET /api/agents/presets": agentPresets() });
  const user = userEvent.setup();
  renderAt("/agents");
  await screen.findByRole("group", { name: "Разработчик" });
  await pickOption(user, screen.getByLabelText("Уровень"), "senior");
  const cards = () => Array.from(document.querySelectorAll<HTMLElement>('[data-slot="card"]'));
  expect(cards().map((g) => g.getAttribute("aria-label")).sort()).toEqual(["Lead", "Старший проверяющий", "Старший разработчик"]);
  for (const g of cards()) expect(within(g).getByText("сеньор")).toBeTruthy();
  expect(screen.getAllByRole("heading", { level: 3 })).toHaveLength(3);
  await pickOption(user, screen.getByLabelText("Роль"), "lead");
  expect(cards().map((g) => g.getAttribute("aria-label"))).toEqual(["Lead"]);
  await pickOption(user, screen.getByLabelText("Уровень"), "junior");
  expect(await screen.findByText("Нет готовых агентов")).toBeTruthy();
});

test("409 «имя занято» — на своей карточке, остальные добавляются", async () => {
  const { calls } = api({
    "GET /api/agents/presets": agentPresets(),
    "POST /api/agents/presets/dev": () => json({ error: "conflict", message: "Агент с именем dev уже есть" }, 409),
    "POST /api/agents/presets/lead": () => json(agent({ id: 12, name: "lead", role: "lead" }), 201),
  });
  const user = userEvent.setup();
  renderAt("/agents");
  const dev = within(await screen.findByRole("group", { name: "Разработчик" }));
  await user.click(dev.getByRole("button", { name: "Добавить" }));
  expect(await dev.findByText(/Агент с именем dev уже есть/)).toBeTruthy();
  expect(screen.getAllByText(/Агент с именем dev уже есть/)).toHaveLength(1);
  expect(dev.getByRole("button", { name: "Добавить" })).toBeTruthy();
  const lead = within(screen.getByRole("group", { name: "Lead" }));
  await user.click(lead.getByRole("button", { name: "Добавить" }));
  expect(await lead.findByRole("button", { name: "Добавлен" })).toBeTruthy();
  expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
});

test("«Создать копию»: форма с теми же ролью, моделью, инструкцией и именем с -2", async () => {
  const a = agent({ id: 3, name: "dev-1", role: "reviewer", model: "claude-haiku-5-5", instruction: "Проверяй", level: "middle", budget_usd: 2 });
  const { calls } = api({ "GET /api/agents": [a], "GET /api/agents/3": a, "POST /api/agents": agent({ id: 9, name: "dev-1-2" }) });
  const user = userEvent.setup();
  const { router } = renderAt("/agents");
  await user.click(within(await screen.findByRole("group", { name: "dev-1" })).getByRole("link", { name: "Создать копию" }));
  expect(((await screen.findByLabelText(/^Имя/)) as HTMLInputElement).value).toBe("dev-1-2");
  expect((screen.getByLabelText(/^Вид прав/) as HTMLSelectElement).value).toBe("reviewer");
  expect((screen.getByLabelText(/^Модель/) as HTMLSelectElement).value).toBe("claude-haiku-5-5");
  expect((screen.getByLabelText(/^Инструкция/) as HTMLTextAreaElement).value).toBe("Проверяй");
  expect((screen.getByLabelText(/^Уровень/) as HTMLSelectElement).value).toBe("middle");
  await user.click(create());
  await waitFor(() => expect(router.state.location.pathname).toBe("/agents/9"));
  expect(calls.find((c) => c.method === "POST")?.body).toEqual({
    name: "dev-1-2",
    role: "reviewer",
    engine: "claude",
    level: "middle",
    model: "claude-haiku-5-5",
    instruction: "Проверяй",
    allowed_commands: [],
    budget_usd: 2,
  });
});

test("форма: «Уровень» уходит в level при создании", async () => {
  const { calls } = api({ "POST /api/agents": agent({ id: 9, name: "dev-9" }) });
  const user = userEvent.setup();
  await openNew(user);
  await user.type(await screen.findByLabelText(/^Имя/), "dev-9");
  const level = screen.getByLabelText(/^Уровень/);
  const levels = await optionsOf(user, level);
  expect(levels.map((o) => o.value)).toEqual(["", "junior", "middle", "senior"]);
  expect(levels[0]!.label).toBe("не задан");
  expect(levels[3]!.label).toContain("сеньор");
  await pickOption(user, level, "junior");
  await user.click(create());
  await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
  expect(calls.find((c) => c.method === "POST")?.body).toMatchObject({ name: "dev-9", level: "junior" });
});

test("правка: смена уровня — level, «не задан» — level: null", async () => {
  const a = agent({ id: 3, name: "dev-1", level: "senior" });
  const { calls } = api({ "GET /api/agents/3": a, "PATCH /api/agents/3": a });
  const user = userEvent.setup();
  const { router } = renderAt("/agents/3/edit");
  const level = (await screen.findByLabelText(/^Уровень/)) as HTMLSelectElement;
  expect(level.value).toBe("senior");
  await pickOption(user, level, "");
  await user.click(screen.getAllByRole("button", { name: "Сохранить" })[0]!);
  await waitFor(() => expect(router.state.location.pathname).toBe("/agents/3"));
  expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ level: null });
});

test("уровень предлагает модель, но уже выбранную без согласия не меняет", async () => {
  api({
    "GET /api/models": [...MODELS, model({ id: 4, provider: "anthropic", model_id: "claude-opus-5-5" })],
  });
  const user = userEvent.setup();
  await openNew(user);
  await pickOption(user, await screen.findByLabelText(/^Модель/), "claude-haiku-5-5");
  await pickOption(user, screen.getByLabelText(/^Уровень/), "senior");
  expect(screen.getByText("Подставить модель для сеньора?")).toBeTruthy();
  expect((screen.getByLabelText(/^Модель/) as HTMLSelectElement).value).toBe("claude-haiku-5-5");
  await user.click(screen.getByRole("button", { name: "Оставить как есть" }));
  expect(screen.queryByText("Подставить модель для сеньора?")).toBeNull();
  expect((screen.getByLabelText(/^Модель/) as HTMLSelectElement).value).toBe("claude-haiku-5-5");
  await pickOption(user, screen.getByLabelText(/^Уровень/), "middle");
  await pickOption(user, screen.getByLabelText(/^Уровень/), "senior");
  await user.click(screen.getByRole("button", { name: "Подставить" }));
  expect((screen.getByLabelText(/^Модель/) as HTMLSelectElement).value).toBe("claude-opus-5-5");
});

test("«Взять инструкцию из готового»: только своей роли; пустое поле — сразу, непустое — с подтверждением", async () => {
  api({ "GET /api/agents/presets": agentPresets() });
  const user = userEvent.setup();
  await openNew(user);
  const text = (await screen.findByLabelText(/^Инструкция/)) as HTMLTextAreaElement;
  await user.click(screen.getByRole("button", { name: "Взять инструкцию из готового" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(await dialog.findByRole("button", { name: /Старший разработчик/ })).toBeTruthy();
  expect(dialog.queryByRole("button", { name: /Проверяющий/ })).toBeNull();
  await user.click(dialog.getByRole("button", { name: /^Разработчик мидл/ }));
  await waitFor(() => expect(text.value).toContain("Ты разработчик среднего уровня"));
  expect(screen.queryByRole("dialog")).toBeNull();

  await user.click(screen.getByRole("button", { name: "Взять инструкцию из готового" }));
  const again = within(await screen.findByRole("dialog"));
  await user.click(await again.findByRole("button", { name: /Старший разработчик/ }));
  expect(again.getByText(/Текущая инструкция будет заменена/)).toBeTruthy();
  expect(text.value).toContain("среднего уровня");
  await user.click(again.getByRole("button", { name: "Назад" }));
  await user.click(again.getByRole("button", { name: /Старший разработчик/ }));
  await user.click(again.getByRole("button", { name: "Заменить" }));
  await waitFor(() => expect(text.value).toContain("Ты старший разработчик"));
});

test("модели фильтруются по движку, смена движка сбрасывает чужую модель", async () => {
  api();
  const user = userEvent.setup();
  await openNew(user);
  const engine = await screen.findByLabelText(/^Движок/);
  expect(selectedValue(engine)).toBe("claude");
  expect(await modelOptions(user)).toEqual(["", "claude-haiku-5-5", "claude-api-x"]);
  expect((await optionsOf(user, engine)).find((o) => o.value === "codex")?.label).toMatch(/не установлен/);

  await pickOption(user, screen.getByLabelText(/^Модель/), "claude-haiku-5-5");
  await pickOption(user, engine, "antigravity");
  expect(await modelOptions(user)).toEqual(["", "gemini-pro"]);
  expect(selectedValue(screen.getByLabelText(/^Модель/))).toBe("");
});

test("модель с ключом API подписана", async () => {
  api();
  const user = userEvent.setup();
  await openNew(user);
  await pickOption(user, await screen.findByLabelText(/^Модель/), "claude-api-x");
  expect(screen.getAllByText(/запуск по ключу API пока не поддерживается/).length).toBeGreaterThan(0);
});

test("текст прав меняется с ролью; у проверяющего команды неактивны", async () => {
  api();
  const user = userEvent.setup();
  await openNew(user);
  await screen.findByLabelText(/^Вид прав/);
  expect(screen.getByTestId("role-text").textContent).toContain(ROLE_RIGHTS.worker.text);
  expect((screen.getByLabelText(/^Разрешённые команды/) as HTMLTextAreaElement).disabled).toBe(false);
  await pickOption(user, screen.getByLabelText(/^Вид прав/), "reviewer");
  expect(screen.getByTestId("role-text").textContent).toContain(ROLE_RIGHTS.reviewer.text);
  expect((screen.getByLabelText(/^Разрешённые команды/) as HTMLTextAreaElement).disabled).toBe(true);
  await pickOption(user, screen.getByLabelText(/^Вид прав/), "lead");
  expect(screen.getByTestId("role-text").textContent).toContain("пока не запускается из приложения");
});

test("команда с && не отправляется, указана строка", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  await openNew(user);
  await user.type(await screen.findByLabelText(/^Имя/), "dev-9");
  await user.type(screen.getByLabelText(/^Разрешённые команды/), "npm test\nls && rm x");
  await user.click(create());
  expect(await screen.findByText(/Строка 2/)).toBeTruthy();
  expect(calls.some((c) => c.method === "POST")).toBe(false);
});

test("неверное имя не отправляется", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  await openNew(user);
  await user.type(await screen.findByLabelText(/^Имя/), "bad name!");
  await user.click(create());
  expect(await screen.findByText(/латиница, цифры/)).toBeTruthy();
  expect(calls.some((c) => c.method === "POST")).toBe(false);
});

test("создание: тело запроса и переход на карточку", async () => {
  const { calls } = api({ "POST /api/agents": agent({ id: 9, name: "dev-9" }) });
  const user = userEvent.setup();
  const { router } = await openNew(user);
  await user.type(await screen.findByLabelText(/^Имя/), "dev-9");
  await pickOption(user, screen.getByLabelText(/^Модель/), "claude-haiku-5-5");
  await user.type(screen.getByLabelText(/^Инструкция/), "Пиши тесты");
  await user.type(screen.getByLabelText(/^Разрешённые команды/), " npm test \n\ngit status");
  await user.type(screen.getByLabelText(/^Потолок, \$/), "1");
  await user.click(create());
  await waitFor(() => expect(router.state.location.pathname).toBe("/agents/9"));
  const post = calls.find((c) => c.method === "POST" && c.url === "/api/agents");
  expect(post?.body).toEqual({
    name: "dev-9",
    role: "worker",
    engine: "claude",
    model: "claude-haiku-5-5",
    instruction: "Пиши тесты",
    allowed_commands: ["npm test", "git status"],
    budget_usd: 1,
  });
});

test("правка: поля заполнены, очищенный потолок уходит как null, name не отправляется", async () => {
  const a = agent({ id: 3, name: "dev-1", budget_usd: 2, budget_tokens: 1000, model: "claude-haiku-5-5" });
  const { calls } = api({
    "GET /api/agents/3": a,
    "PATCH /api/agents/3": { ...a, budget_usd: undefined },
  });
  const user = userEvent.setup();
  const { router } = renderAt("/agents/3/edit");
  const usd = (await screen.findByLabelText(/^Потолок, \$/)) as HTMLInputElement;
  expect(usd.value).toBe("2");
  expect(screen.queryByLabelText(/^Имя/)).toBeNull();
  expect((screen.getByLabelText(/^Модель/) as HTMLSelectElement).value).toBe("claude-haiku-5-5");
  await user.clear(usd);
  await user.click(screen.getAllByRole("button", { name: "Сохранить" })[0]!);
  await waitFor(() => expect(router.state.location.pathname).toBe("/agents/3"));
  const patch = calls.find((c) => c.method === "PATCH");
  expect(patch?.body).toEqual({ budget_usd: null });
  expect(patch?.body).not.toHaveProperty("name");
});

test("Ctrl/Cmd+Enter сохраняет, успех — уведомление", async () => {
  const { calls } = api({ "POST /api/agents": agent({ id: 9, name: "dev-9" }) });
  const user = userEvent.setup();
  const { router } = await openNew(user);
  await user.type(await screen.findByLabelText(/^Имя/), "dev-9");
  await user.keyboard("{Control>}{Enter}{/Control}");
  await user.keyboard("{Meta>}{Enter}{/Meta}");
  await waitFor(() => expect(router.state.location.pathname).toBe("/agents/9"));
  expect(calls.filter((c) => c.method === "POST").length).toBe(1);
  expect(toast.success).toHaveBeenCalledWith("Агент создан", undefined);
});

test("двойной быстрый клик по «Создать» — один POST", async () => {
  const { calls } = api({ "POST /api/agents": agent({ id: 9, name: "dev-9" }) });
  const user = userEvent.setup();
  const { router } = await openNew(user);
  await user.type(await screen.findByLabelText(/^Имя/), "dev-9");
  await user.dblClick(create());
  await waitFor(() => expect(router.state.location.pathname).toBe("/agents/9"));
  expect(calls.filter((c) => c.method === "POST").length).toBe(1);
});

test("409: сообщение сервиса видно", async () => {
  api({ "POST /api/agents": () => json({ error: "conflict", message: "имя dev-1 уже занято" }, 409) });
  const user = userEvent.setup();
  const { router } = await openNew(user);
  await user.type(await screen.findByLabelText(/^Имя/), "dev-1");
  await user.click(create());
  expect(await screen.findByText(/имя dev-1 уже занято/)).toBeTruthy();
  expect(router.state.location.pathname).toBe("/agents/new");
});

test("«Удалить» с подтверждением убирает агента из списка и переносит в свёрнутый «Архив»", async () => {
  const a1 = agent({ id: 3, name: "dev-1" });
  const a2 = agent({ id: 4, name: "dev-2" });
  const a1Arch = agent({ id: 3, name: "dev-1", archived_at: "2026-12-01 11:30:00" });
  let archived = false;
  const { calls } = api({
    "GET /api/agents": () => json(archived ? [a2] : [a1, a2]),
    "GET /api/agents?archived=1": () => json(archived ? [a1Arch] : []),
    "DELETE /api/agents/3": () => {
      archived = true;
      return json(a1Arch);
    },
  });
  const user = userEvent.setup();
  renderAt("/agents");
  const card = within(await screen.findByRole("group", { name: "dev-1" }));
  await user.click(card.getByRole("button", { name: "Удалить" }));
  expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getByText(/Агент больше не будет брать задачи\. Запуски, рейтинг и расход сохранятся; вернуть можно из «Архива»/)).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Удалить" }));
  await waitFor(() => expect(screen.queryByRole("group", { name: "dev-1" })).toBeNull());
  expect(calls.filter((c) => c.method === "DELETE")).toEqual([{ method: "DELETE", url: "/api/agents/3", body: undefined }]);
  expect(toast.success).toHaveBeenCalledWith("Агент убран в архив", { description: "dev-1" });
  expect(screen.getByRole("group", { name: "dev-2" })).toBeTruthy();
  const toggle = await screen.findByRole("button", { name: /Архив\s*1/ });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  await user.click(toggle);
  const archCard = await screen.findByRole("group", { name: "dev-1" });
  expect(archCard.getAttribute("data-archived")).toBe("true");
  expect(within(archCard).getByText(/В архиве с/)).toBeTruthy();
  expect(within(archCard).getByText("01.12.2026")).toBeTruthy();
  expect(within(archCard).getByRole("button", { name: "Вернуть" })).toBeTruthy();
});

test("«Архив N» свёрнут по умолчанию; «Вернуть» возвращает агента в список", async () => {
  const a1 = agent({ id: 3, name: "dev-1" });
  const a1Arch = agent({ id: 3, name: "dev-1", archived_at: "2026-12-01 11:30:00" });
  const a2 = agent({ id: 4, name: "dev-2" });
  let archived = true;
  const { calls } = api({
    "GET /api/agents": () => json(archived ? [a2] : [a2, a1]),
    "GET /api/agents?archived=1": () => json(archived ? [a1Arch] : []),
    "POST /api/agents/3/restore": () => {
      archived = false;
      return json(a1);
    },
  });
  const user = userEvent.setup();
  renderAt("/agents");
  await screen.findByRole("group", { name: "dev-2" });
  const toggle = await screen.findByRole("button", { name: /Архив\s*1/ });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("group", { name: "dev-1" })).toBeNull();
  await user.click(toggle);
  const archCard = within(await screen.findByRole("group", { name: "dev-1" }));
  await user.click(archCard.getByRole("button", { name: "Вернуть" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: /Архив/ })).toBeNull());
  expect(calls.filter((c) => c.method === "POST" && c.url === "/api/agents/3/restore")).toHaveLength(1);
  expect(toast.success).toHaveBeenCalledWith("Агент возвращён", { description: "dev-1" });
  const activeCard = await screen.findByRole("group", { name: "dev-1" });
  expect(activeCard.getAttribute("data-archived")).toBeNull();
});

test("удаление агента: 409 «занят задачей» показан в окне подтверждения", async () => {
  api({
    "GET /api/agents": [agent({ id: 3, name: "dev-1" })],
    "DELETE /api/agents/3": () =>
      json({ error: "conflict", message: "Агент dev-1 выполняет задачу: сначала дождитесь или остановите" }, 409),
  });
  const user = userEvent.setup();
  renderAt("/agents");
  await user.click(within(await screen.findByRole("group", { name: "dev-1" })).getByRole("button", { name: "Удалить" }));
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: "Удалить" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain(
    "Агент dev-1 выполняет задачу: сначала дождитесь или остановите",
  );
  await user.click(within(dialog).getByRole("button", { name: "Отмена" }));
  expect(await screen.findByRole("group", { name: "dev-1" })).toBeTruthy();
});

test("409 при создании агента с именем из архива — причина сервера показана", async () => {
  api({
    "POST /api/agents": () =>
      json(
        { error: "conflict", message: "Имя dev-1 занято агентом в архиве: верните его из архива, иначе история смешается" },
        409,
      ),
  });
  const user = userEvent.setup();
  await openNew(user);
  await user.type(await screen.findByLabelText(/^Имя/), "dev-1");
  await user.click(create());
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Имя dev-1 занято агентом в архиве: верните его из архива, иначе история смешается",
  );
});

test("ошибка загрузки архива показана с кнопкой «Повторить»", async () => {
  let fail = true;
  api({
    "GET /api/agents": [agent({ id: 3, name: "dev-1" })],
    "GET /api/agents?archived=1": () =>
      fail ? json({ error: "internal", message: "база занята" }, 500) : json([agent({ id: 9, name: "old-1", archived_at: "2026-12-01 10:00:00" })]),
  });
  const user = userEvent.setup();
  renderAt("/agents");
  expect(await screen.findByText("Не удалось загрузить архив агентов")).toBeTruthy();
  expect(screen.getByText("база занята")).toBeTruthy();
  fail = false;
  await user.click(screen.getByRole("button", { name: "Повторить" }));
  expect(await screen.findByRole("button", { name: /Архив\s*1/ })).toBeTruthy();
});
