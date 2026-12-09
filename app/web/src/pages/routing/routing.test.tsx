import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MODEL_PRECEDENCE, MODEL_SOURCE_LABEL, type ExamSummaryRow } from "@sheberhana/shared";
import { json, mockApi, renderAt, sent } from "../../test/helpers.tsx";
import { complexityUsage, engineInfo, model, routingSettings } from "../../test/fixtures.ts";
import { examHint } from "./exam-hint.ts";
import { openList, pickOption, selectedValue } from "../../test/select.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const MODELS = [
  model({ id: 1, model_id: "claude-sonnet-5-5" }),
  model({ id: 2, model_id: "claude-haiku-5-5" }),
  model({ id: 3, model_id: "claude-opus-5-5" }),
  model({ id: 4, provider: "openai", model_id: "gpt-x" }),
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/routing": routingSettings(),
    "GET /api/engines": [engineInfo({ name: "claude" }), engineInfo({ name: "codex" })],
    "GET /api/models": MODELS,
    "PUT /api/routing": (r: Request) => r.json().then((b) => json(b)),
    "GET /api/usage/complexity": complexityUsage(),
    "GET /api/fallback": { links: [], retries: 1 },
    "PUT /api/fallback": (r: Request) => r.json().then((b) => json(b)),
    "GET /api/role-models": [],
    ...over,
  });
}

/** Блок «Запасная цепочка» свёрнут: раскрыть и вернуть его содержимое. */
async function chainBlock(): Promise<HTMLElement> {
  await userEvent.click(await screen.findByRole("button", { name: "Запасная цепочка" }));
  return screen.findByRole("region", { name: "Запасная цепочка" });
}
const select = (name: string) => screen.getByLabelText(name) as HTMLButtonElement;
/** Значения пунктов списка: открывает его, читает `data-option-value` и закрывает по Esc. */
async function optionValues(user: ReturnType<typeof userEvent.setup>, field: HTMLElement): Promise<(string | null)[]> {
  await user.click(field);
  const values = within(openList()).getAllByRole("option").map((o) => o.getAttribute("data-option-value"));
  await user.keyboard("{Escape}");
  return values;
}

const summary = (over: Partial<ExamSummaryRow>): ExamSummaryRow => ({
  engine: "claude",
  model: "claude-sonnet-5-5",
  complexity: "normal",
  passed: 9,
  total: 10,
  avg_cost_usd: 0.4,
  avg_seconds: 120,
  ...over,
});

test("подсказка из экзаменов у строки сложности: модель правила первой, дальше — кто прошёл больше", async () => {
  api({
    "GET /api/models": [...MODELS.slice(1), model({ id: 1, model_id: "claude-sonnet-5-5", name: "Sonnet" })],
    "GET /api/usage/complexity": complexityUsage({
      exams: [
        summary({ model: "claude-haiku-5-5", passed: 10, total: 10, avg_cost_usd: 0.1 }),
        summary({}),
        summary({ complexity: "hard", model: "claude-opus-5-5", passed: 3, total: 5, avg_cost_usd: 2.5 }),
      ],
    }),
  });
  renderAt("/routing");
  await screen.findByLabelText("Модель: обычная");
  const normal = await screen.findByText(/^экзамен: Sonnet прошёл 9 из 10 обычных за \$0\.40 в среднем/);
  expect(normal.textContent).toBe(
    "экзамен: Sonnet прошёл 9 из 10 обычных за $0.40 в среднем; claude-haiku-5-5 прошёл 10 из 10 обычных за $0.10 в среднем",
  );
  expect(normal.closest("[data-level]")?.getAttribute("data-level")).toBe("normal");
  const hard = screen.getByText("экзамен: claude-opus-5-5 прошёл 3 из 5 сложных за $2.50 в среднем");
  expect(hard.closest("[data-level]")?.getAttribute("data-level")).toBe("hard");
  // у лёгких экзаменов не было — подсказки нет
  expect(document.querySelectorAll("[data-slot=rule-hint]")).toHaveLength(2);
  expect(screen.queryByText(/Экзаменов моделей ещё не было/)).toBeNull();
});

test("экзаменов нет — пояснение со ссылкой на «Рейтинг»; сводка не загрузилась — правила работают", async () => {
  api();
  renderAt("/routing");
  await screen.findByLabelText("Модель: обычная");
  const note = await screen.findByText(/Экзаменов моделей ещё не было/);
  expect(within(note).getByRole("link", { name: "«Рейтинг»" }).getAttribute("href")).toBe("/ratings");
  expect(examHint(undefined, "normal", null, [])).toBeNull();
  cleanup();

  api({ "GET /api/usage/complexity": () => json({ error: "internal", message: "упало" }, 500) });
  renderAt("/routing");
  expect(await screen.findByLabelText("Модель: обычная")).toBeTruthy();
  expect(await screen.findByText(/Итоги экзаменов моделей не загрузились/)).toBeTruthy();
  expect(document.querySelectorAll("[data-slot=rule-hint]")).toHaveLength(0);
});

test("объяснение доступно до загрузки правил, заглушка — только на месте правил", async () => {
  api({ "GET /api/routing": () => new Promise<Response>(() => {}) });
  const user = userEvent.setup();
  renderAt("/routing");
  const how = await screen.findByRole("button", { name: "Как выбирается модель" });
  expect(how.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("list", { name: "Порядок выбора модели" })).toBeNull();
  await user.click(how);
  expect(screen.getByRole("list", { name: "Порядок выбора модели" })).toBeTruthy();
  expect(screen.getByText("загрузка правил…").closest("[role=status]")).toBeTruthy();
  expect(screen.queryByLabelText("Модель: лёгкая")).toBeNull();
  // без правил нет и сводки по сложности
  expect(document.querySelector("[data-slot=routing-summary]")).toBeNull();
});

test("сверху сводка правил по сложности одной строкой", async () => {
  api({
    "GET /api/models": [...MODELS.slice(1), model({ id: 1, model_id: "claude-sonnet-5-5", name: "Sonnet" })],
    "GET /api/routing": routingSettings({
      rules: { ...routingSettings().rules, hard: null },
    }),
  });
  renderAt("/routing");
  await screen.findByLabelText("Модель: обычная");
  await waitFor(() =>
    expect(document.querySelector("[data-slot=routing-summary]")?.textContent).toBe(
      "По сложности: лёгкая — claude-haiku-5-5 · обычная — Sonnet · сложная — модель движка по умолчанию",
    ),
  );
});

test("запасная цепочка свёрнута: GET /api/fallback уходит только после раскрытия", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/routing");
  await screen.findByLabelText("Модель: обычная");
  const toggle = screen.getByRole("button", { name: "Запасная цепочка" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("region", { name: "Запасная цепочка" })).toBeNull();
  expect(sent(calls, "GET", "/api/fallback")).toHaveLength(0);
  await user.click(toggle);
  expect(await screen.findByRole("button", { name: "Сохранить цепочку" })).toBeTruthy();
  expect(sent(calls, "GET", "/api/fallback")).toHaveLength(1);
});

test("показаны значения по умолчанию", async () => {
  api();
  renderAt("/routing");
  const easy = await screen.findByLabelText("Модель: лёгкая");
  expect(selectedValue(easy)).toBe("claude-haiku-5-5");
  expect(selectedValue(screen.getByLabelText("Модель: обычная"))).toBe("claude-sonnet-5-5");
  expect(selectedValue(screen.getByLabelText("Модель: сложная"))).toBe("claude-opus-5-5");
  expect(selectedValue(screen.getByLabelText("Движок: лёгкая"))).toBe("claude");
  expect((screen.getByLabelText(/Повышать после/) as HTMLInputElement).value).toBe("2");
});

test("смена модели лёгкой и сохранение", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/routing");
  await pickOption(user, await screen.findByLabelText("Модель: лёгкая"), "claude-sonnet-5-5");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  expect((await screen.findAllByText("Сохранено")).length).toBeGreaterThan(0);
  const put = calls.find((c) => c.method === "PUT");
  const base = routingSettings();
  expect(put?.body).toEqual({
    ...base,
    rules: { ...base.rules, easy: { engine: "claude", model: "claude-sonnet-5-5" } },
  });
});

test("вид работы: без by_area пояснение и пустая таблица, тело без by_area", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/routing");
  expect(await screen.findByText(/Правило вида работы сильнее правила сложности, кроме повышения после возвратов/)).toBeTruthy();
  expect(screen.getByText(/Таблица пуста/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await screen.findAllByText("Сохранено");
  expect(calls.find((c) => c.method === "PUT")?.body).not.toHaveProperty("by_area");
});

test("вид работы: добавить, изменить и сохранить — тело с by_area", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/routing");
  await user.click(await screen.findByRole("button", { name: "Добавить вид работы" }));
  await user.type(screen.getByLabelText("Вид работы"), "web");
  await pickOption(user, screen.getByLabelText("Модель вида работы WEB"), "claude-opus-5-5");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await screen.findAllByText("Сохранено");
  expect(calls.find((c) => c.method === "PUT")?.body).toMatchObject({
    by_area: { WEB: { engine: "claude", model: "claude-opus-5-5" } },
  });
});

test("вид работы: пустое имя не уходит, удаление строки отправляет пустую таблицу", async () => {
  const { calls } = api({
    "GET /api/routing": routingSettings({ by_area: { DOCS: { engine: "claude", model: "claude-haiku-5-5" } } }),
  });
  const user = userEvent.setup();
  renderAt("/routing");
  expect(selectedValue(await screen.findByLabelText("Движок вида работы DOCS"))).toBe("claude");
  await user.click(screen.getByRole("button", { name: "Добавить вид работы" }));
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Вид работы");
  expect(calls.some((c) => c.method === "PUT")).toBe(false);
  await user.click(screen.getByRole("button", { name: "Убрать вид работы" }));
  await user.click(screen.getByRole("button", { name: "Убрать вид работы DOCS" }));
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await screen.findAllByText("Сохранено");
  expect(calls.find((c) => c.method === "PUT")?.body).toMatchObject({ by_area: {} });
});

test("«нет правила» сохраняется как null", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/routing");
  await pickOption(user, await screen.findByLabelText("Движок: обычная"), "");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
  const put = calls.find((c) => c.method === "PUT");
  expect((put?.body as { rules: { normal: unknown } }).rules.normal).toBeNull();
});

test("смена движка сбрасывает модель на первую подходящую", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/routing");
  await pickOption(user, await screen.findByLabelText("Движок: сложная"), "codex");
  expect(selectedValue(screen.getByLabelText("Модель: сложная"))).toBe("gpt-x");
});

test("порог 0 или 11 не отправляется", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/routing");
  const input = await screen.findByLabelText(/Повышать после/);
  for (const v of ["0", "11"]) {
    await user.clear(input);
    await user.type(input, v);
    await user.click(screen.getByRole("button", { name: "Сохранить" }));
    expect(await screen.findByText("Число от 1 до 10")).toBeTruthy();
  }
  expect(calls.some((c) => c.method === "PUT")).toBe(false);
});

test("ошибка сервиса показана", async () => {
  api({ "PUT /api/routing": () => json({ error: "bad_request", message: "неизвестная модель: zzz" }, 400) });
  const user = userEvent.setup();
  renderAt("/routing");
  await user.click(await screen.findByRole("button", { name: "Сохранить" }));
  const alert = await screen.findByRole("alert");
  expect(within(alert).getByText("неизвестная модель: zzz")).toBeTruthy();
});

test("порядок выбора: 5 пунктов в порядке MODEL_PRECEDENCE", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/routing");
  await user.click(await screen.findByRole("button", { name: "Как выбирается модель" }));
  const list = await screen.findByRole("list", { name: "Порядок выбора модели" });
  const items = within(list).getAllByRole("listitem");
  expect(items).toHaveLength(5);
  MODEL_PRECEDENCE.forEach((source, i) => {
    expect(items[i]?.textContent).toContain(MODEL_SOURCE_LABEL[source]);
  });
});

test("запасная цепочка: звенья загружены и показаны по порядку", async () => {
  const user = userEvent.setup();
  api({
    "GET /api/fallback": { links: [{ engine: "codex", model: "gpt-x" }, { engine: "claude" }], retries: 2 },
  });
  renderAt("/routing");
  const block = await chainBlock();
  expect(within(block).getByText(/если движок упал, вышел, не закрыв задачу, или упёрся в лимит/)).toBeTruthy();
  const rows = await within(block).findAllByRole("listitem");
  expect(rows).toHaveLength(2);
  expect(select("Движок звена 1").value).toBe("codex");
  expect(select("Модель звена 1").value).toBe("gpt-x");
  expect(select("Движок звена 2").value).toBe("claude");
  // модель не задана — «модель движка по умолчанию»
  expect(select("Модель звена 2").value).toBe("");
  expect(select("Модель звена 2").textContent).toBe("модель движка по умолчанию");
  // модели — только своего движка
  expect(await optionValues(user, select("Модель звена 1"))).toEqual(["", "gpt-x"]);
  expect(select("Попыток на звено").value).toBe("2");
  expect(await optionValues(user, select("Попыток на звено"))).toEqual(["1", "2", "3"]);
  expect((screen.getByRole("button", { name: "Звено 1 выше" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "Звено 2 ниже" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole("button", { name: "Убрать звено 2" })).toBeTruthy();
  expect(document.querySelector("[data-slot=fallback-default]")).toBeNull();
});

test("запасная цепочка: пустой список подписан как порядок по умолчанию и сохраняется пустым", async () => {
  const { calls } = api({ "GET /api/fallback": { links: [{ engine: "claude" }], retries: 1 } });
  const user = userEvent.setup();
  renderAt("/routing");
  const block = await chainBlock();
  await user.click(await within(block).findByRole("button", { name: "Убрать звено 1" }));
  expect(
    within(block).getByText(/по умолчанию: движки агентов-исполнителей, затем остальные движки сервиса/),
  ).toBeTruthy();
  expect(within(block).queryAllByRole("listitem")).toHaveLength(0);
  await pickOption(user, select("Попыток на звено"), "3");
  await user.click(screen.getByRole("button", { name: "Сохранить цепочку" }));
  expect((await screen.findAllByText("Цепочка сохранена")).length).toBeGreaterThan(0);
  expect(sent(calls, "PUT", "/api/fallback").map((c) => c.body)).toEqual([{ links: [], retries: 3 }]);
});

test("запасная цепочка: добавить звено, поднять выше, сохранить — тело в новом порядке", async () => {
  const { calls } = api({
    "GET /api/fallback": { links: [{ engine: "claude", model: "claude-opus-5-5" }], retries: 1 },
  });
  const user = userEvent.setup();
  renderAt("/routing");
  const block = await chainBlock();
  await user.click(await within(block).findByRole("button", { name: "Добавить звено" }));
  // новое звено — первый движок, которого с моделью по умолчанию ещё нет
  expect(select("Движок звена 2").value).toBe("claude");
  expect(select("Модель звена 2").value).toBe("");
  await pickOption(user, select("Движок звена 2"), "codex");
  await pickOption(user, select("Модель звена 2"), "gpt-x");
  await user.click(screen.getByRole("button", { name: "Звено 2 выше" }));
  expect(select("Движок звена 1").value).toBe("codex");
  expect(select("Движок звена 2").value).toBe("claude");
  await user.click(screen.getByRole("button", { name: "Сохранить цепочку" }));
  expect((await screen.findAllByText("Цепочка сохранена")).length).toBeGreaterThan(0);
  expect(sent(calls, "PUT", "/api/fallback").map((c) => c.body)).toEqual([
    {
      links: [
        { engine: "codex", model: "gpt-x" },
        { engine: "claude", model: "claude-opus-5-5" },
      ],
      retries: 1,
    },
  ]);
  // правила выбора модели этой кнопкой не отправляются
  expect(sent(calls, "PUT", "/api/routing")).toHaveLength(0);
});

test("запасная цепочка: 400 от сервиса — текст под блоком, правка звена его убирает", async () => {
  api({
    "GET /api/fallback": { links: [{ engine: "codex" }], retries: 1 },
    "PUT /api/fallback": () => json({ error: "bad_request", message: "звено 1: движка codex нет в сервисе" }, 400),
  });
  const user = userEvent.setup();
  renderAt("/routing");
  const block = await chainBlock();
  await user.click(await within(block).findByRole("button", { name: "Сохранить цепочку" }));
  const alert = await within(block).findByRole("alert");
  expect(within(alert).getByText("звено 1: движка codex нет в сервисе")).toBeTruthy();
  await pickOption(user, select("Движок звена 1"), "claude");
  expect(within(block).queryByRole("alert")).toBeNull();
});

test("запасная цепочка: повтор пары движок+модель подсвечен и не отправляется", async () => {
  const { calls } = api({
    "GET /api/fallback": { links: [{ engine: "claude" }, { engine: "codex" }], retries: 1 },
  });
  const user = userEvent.setup();
  renderAt("/routing");
  const block = await chainBlock();
  await within(block).findAllByRole("listitem");
  await pickOption(user, select("Движок звена 2"), "claude");
  const rows = within(block).getAllByRole("listitem");
  expect(rows.map((r) => r.getAttribute("data-duplicate"))).toEqual(["true", "true"]);
  expect(within(block).getAllByText("такое звено уже есть в цепочке")).toHaveLength(2);
  expect(select("Движок звена 2").getAttribute("aria-invalid")).toBe("true");
  const save = screen.getByRole("button", { name: "Сохранить цепочку" }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  await user.click(save);
  expect(sent(calls, "PUT", "/api/fallback")).toHaveLength(0);
  // другая модель у того же движка — уже не повтор
  await pickOption(user, select("Модель звена 2"), "claude-haiku-5-5");
  expect(within(block).queryByText("такое звено уже есть в цепочке")).toBeNull();
  expect(save.disabled).toBe(false);
});

test("запасная цепочка: девятое звено добавить нельзя", async () => {
  const seven = [
    { engine: "claude" },
    { engine: "claude", model: "claude-sonnet-5-5" },
    { engine: "claude", model: "claude-haiku-5-5" },
    { engine: "claude", model: "claude-opus-5-5" },
    { engine: "codex" },
    { engine: "codex", model: "gpt-x" },
    { engine: "codex", model: "gpt-y" },
  ];
  api({ "GET /api/fallback": { links: seven, retries: 1 } });
  const user = userEvent.setup();
  renderAt("/routing");
  const block = await chainBlock();
  const add = (await within(block).findByRole("button", { name: "Добавить звено" })) as HTMLButtonElement;
  expect(within(block).getAllByRole("listitem")).toHaveLength(7);
  // модель, которой нет в каталоге, остаётся в списке своей строки
  expect(select("Модель звена 7").value).toBe("gpt-y");
  expect(add.disabled).toBe(false);
  await user.click(add);
  expect(within(block).getAllByRole("listitem")).toHaveLength(8);
  expect(add.disabled).toBe(true);
  expect(within(block).getByText("В цепочке не больше 8 звеньев.")).toBeTruthy();
  await user.click(add);
  expect(within(block).getAllByRole("listitem")).toHaveLength(8);
});

test("запасная цепочка: не загрузилась — ошибка с «Повторить», правила при этом работают", async () => {
  let fail = true;
  api({
    "GET /api/fallback": () =>
      fail ? json({ error: "internal", message: "цепочка не прочиталась" }, 500) : json({ links: [], retries: 1 }),
  });
  const user = userEvent.setup();
  renderAt("/routing");
  const block = await chainBlock();
  expect(await within(block).findByText("цепочка не прочиталась")).toBeTruthy();
  expect(screen.getByLabelText("Модель: обычная")).toBeTruthy();
  expect(within(block).queryByRole("button", { name: "Сохранить цепочку" })).toBeNull();
  fail = false;
  await user.click(within(block).getByRole("button", { name: "Повторить" }));
  expect(await within(block).findByRole("button", { name: "Сохранить цепочку" })).toBeTruthy();
});
