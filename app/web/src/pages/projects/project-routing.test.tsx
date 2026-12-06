import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockApi, renderAt, sent } from "../../test/helpers.tsx";
import type { FallbackView, ProjectFallback, Role } from "@sheberhana/shared";
import { dirListing, engineInfo, model, project, projectRoutingView, routingSettings } from "../../test/fixtures.ts";
import { pickOption } from "../../test/select.ts";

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

const role = (id: number, key: string, title: string, rights: Role["rights"] = "worker"): Role => ({
  id,
  key,
  title,
  rights,
  summary: "",
  instruction: "",
  builtin: true,
  position: id,
});
const ROLES = [role(1, "backend", "Бэкенд"), role(2, "frontend", "Фронтенд"), role(3, "writer", "Писатель"), role(4, "devlead", "Девлид", "reviewer")];
const AREA_ROLES = { WEB: "frontend", SERVER: "backend", DOCS: "writer" };

const GLOBAL_FALLBACK = {
  links: [{ engine: "codex", model: "gpt-x" }, { engine: "claude" }],
  retries: 2,
};

function fallbackView(over: Partial<FallbackView> = {}): FallbackView {
  const global = over.global ?? GLOBAL_FALLBACK;
  const proj = over.project ?? { links: null, retries: null };
  const from = over.from ?? (proj.links !== null || proj.retries !== null ? "project" : "global");
  const effective = over.effective ?? {
    links: proj.links ?? global.links,
    retries: proj.retries ?? global.retries,
  };
  return { project: proj, global, effective, from };
}

function putFallbackOk(global = GLOBAL_FALLBACK) {
  return (r: Request) =>
    r.json().then((body: ProjectFallback) =>
      json(fallbackView({ project: body, global })),
    );
}

function api(view = projectRoutingView(), over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [],
    "GET /api/fs/dirs": dirListing(),
    "GET /api/projects/1": project({ id: 1, name: "alpha", agent_pick: "off", area_roles: AREA_ROLES }),
    "GET /api/roles": ROLES,
    "GET /api/projects/1/routing": view,
    "GET /api/routing": routingSettings(),
    "GET /api/projects/1/fallback": fallbackView(),
    "PUT /api/projects/1/fallback": putFallbackOk(),
    "GET /api/engines": [engineInfo({ name: "claude" }), engineInfo({ name: "codex" })],
    "GET /api/models": MODELS,
    "PUT /api/projects/1/routing": (r: Request) => r.json().then(() => json(view)),
    ...over,
  });
}

test("блок есть на правке и нет в мастере", async () => {
  api();
  renderAt("/projects/1/edit?section=models");
  // пункт меню называется так же, поэтому ищем заголовок блока
  const title = { selector: "[data-slot=card-title]" };
  expect(await screen.findByText("Модель по сложности", title)).toBeTruthy();
  expect(await screen.findByRole("link", { name: "Общие правила" })).toBeTruthy();
  cleanup();
  renderAt("/projects/new");
  await screen.findByText(/Выберите корень/);
  expect(screen.queryByText("Модель по сложности", title)).toBeNull();
});

test("«как в общих» показывает общую модель и источник", async () => {
  api();
  renderAt("/projects/1/edit?section=models");
  const engine = (await screen.findByLabelText("Движок: лёгкая")) as HTMLSelectElement;
  expect(engine.value).toBe("");
  expect(within(engine).getByText("как в общих: claude-haiku-5-5")).toBeTruthy();
  const now = screen.getByRole("region", { name: "Сейчас действует" });
  expect(within(now).getByText(/claude-haiku-5-5/).textContent).toContain("общее");
  expect(screen.getByPlaceholderText("как в общих (2)")).toBeTruthy();
});

test("переопределение лёгкой и сохранение — PUT с телом", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/projects/1/edit?section=models");
  await pickOption(user, await screen.findByLabelText("Движок: лёгкая"), "claude");
  await pickOption(user, screen.getByLabelText("Модель: лёгкая"), "claude-sonnet-5-5");
  await user.click(screen.getByRole("button", { name: "Сохранить правила" }));
  expect((await screen.findAllByText("Правила сохранены")).length).toBeGreaterThan(0);
  const put = calls.find((c) => c.method === "PUT");
  expect(put?.url).toBe("/api/projects/1/routing");
  expect(put?.body).toEqual({
    rules: { easy: { engine: "claude", model: "claude-sonnet-5-5" }, normal: null, hard: null },
    escalate_after: null,
  });
});

test("сброс в «как в общих» → null, пустой порог → null", async () => {
  const view = projectRoutingView({
    override: { rules: { easy: { engine: "claude", model: "claude-sonnet-5-5" }, normal: null, hard: null }, escalate_after: 3 },
  });
  const { calls } = api(view);
  const user = userEvent.setup();
  renderAt("/projects/1/edit?section=models");
  const input = (await screen.findByLabelText(/Повышать после/)) as HTMLInputElement;
  expect(input.value).toBe("3");
  await pickOption(user, screen.getByLabelText("Движок: лёгкая"), "");
  await user.clear(input);
  await user.click(screen.getByRole("button", { name: "Сохранить правила" }));
  await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
  expect(calls.find((c) => c.method === "PUT")?.body).toEqual({
    rules: { easy: null, normal: null, hard: null },
    escalate_after: null,
  });
});

test("вид работы в проекте: без by_area тело как раньше", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/projects/1/edit?section=models");
  expect(await screen.findByText(/Правило вида работы сильнее правила сложности/)).toBeTruthy();
  await user.click(await screen.findByRole("button", { name: "Сохранить правила" }));
  await waitFor(() => expect(calls.some((c) => c.method === "PUT" && c.url === "/api/projects/1/routing")).toBe(true));
  expect(calls.find((c) => c.method === "PUT" && c.url === "/api/projects/1/routing")?.body).not.toHaveProperty("by_area");
});

test("вид работы в проекте: изменить и добавить строку", async () => {
  const view = projectRoutingView({
    override: {
      rules: { easy: null, normal: null, hard: null },
      escalate_after: null,
      by_area: { DOCS: { engine: "claude", model: "claude-haiku-5-5" } },
    },
  });
  const { calls } = api(view);
  const user = userEvent.setup();
  renderAt("/projects/1/edit?section=models");
  await pickOption(user, await screen.findByLabelText("Модель вида работы DOCS"), "claude-opus-5-5");
  await user.click(screen.getByRole("button", { name: "Добавить вид работы" }));
  const inputs = screen.getAllByLabelText("Вид работы");
  await user.type(inputs[inputs.length - 1]!, "web");
  await user.click(screen.getByRole("button", { name: "Сохранить правила" }));
  await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
  expect(calls.find((c) => c.method === "PUT")?.body).toMatchObject({
    by_area: { DOCS: { engine: "claude", model: "claude-opus-5-5" }, WEB: { engine: "claude" } },
  });
});

test("вид работы в проекте: удаление строки отправляет пустую таблицу", async () => {
  const view = projectRoutingView({
    override: {
      rules: { easy: null, normal: null, hard: null },
      escalate_after: null,
      by_area: { DOCS: { engine: "claude", model: "claude-haiku-5-5" } },
    },
  });
  const { calls } = api(view);
  const user = userEvent.setup();
  renderAt("/projects/1/edit?section=models");
  await user.click(await screen.findByRole("button", { name: "Убрать вид работы DOCS" }));
  await user.click(screen.getByRole("button", { name: "Сохранить правила" }));
  await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
  expect(calls.find((c) => c.method === "PUT")?.body).toMatchObject({ by_area: {} });
});

test("ошибка сервиса показана", async () => {
  api(projectRoutingView(), {
    "PUT /api/projects/1/routing": () => json({ error: "bad_request", message: "неизвестная модель: zzz" }, 400),
  });
  const user = userEvent.setup();
  renderAt("/projects/1/edit?section=models");
  await user.click(await screen.findByRole("button", { name: "Сохранить правила" }));
  expect(await screen.findByText("неизвестная модель: zzz")).toBeTruthy();
});

const patchOk = (r: Request) => r.json().then((b: object) => json(project({ id: 1, name: "alpha", agent_pick: "off", area_roles: AREA_ROLES, ...b })));

test("выбор агента: три режима с пояснением, таблица «область → роль» из проекта", async () => {
  api();
  renderAt("/projects/1/edit?section=models");
  const block = await screen.findByRole("region", { name: "Выбор агента" });
  const off = (await within(block).findByRole("radio", { name: /Выключено/ })) as HTMLInputElement;
  expect(off.checked).toBe(true);
  expect(within(block).getByRole("radio", { name: /Агент по роли/ })).toBeTruthy();
  expect(within(block).getByRole("radio", { name: /Чередование моделей.*загруженный меньше/})).toBeTruthy();
  const table = within(block).getByRole("region", { name: "Область → роль" });
  const areas = within(table).getAllByLabelText("Область") as HTMLInputElement[];
  expect(areas.map((a) => a.value)).toEqual(["WEB", "SERVER", "DOCS"]);
  expect((within(table).getByLabelText("Роль для WEB") as HTMLSelectElement).value).toBe("frontend");
});

test("выбор агента: режим, правка роли, новая область и удаление — PATCH проекта", async () => {
  const { calls } = api(projectRoutingView(), { "PATCH /api/projects/1": patchOk });
  const user = userEvent.setup();
  renderAt("/projects/1/edit?section=models");
  const block = await screen.findByRole("region", { name: "Выбор агента" });
  await user.click(await within(block).findByRole("radio", { name: /Чередование моделей/ }));
  await pickOption(user, within(block).getByLabelText("Роль для DOCS"), "backend");
  await user.click(within(block).getByRole("button", { name: "Убрать область SERVER" }));
  await user.click(within(block).getByRole("button", { name: "Добавить область" }));
  const areas = within(block).getAllByLabelText("Область");
  await user.type(areas.at(-1)!, "api");
  await pickOption(user, within(block).getByLabelText("Роль для API"), "writer");
  await user.click(within(block).getByRole("button", { name: "Сохранить выбор агента" }));
  expect((await screen.findAllByText("Выбор агента сохранён")).length).toBeGreaterThan(0);
  const patch = calls.find((c) => c.method === "PATCH");
  expect(patch?.url).toBe("/api/projects/1");
  expect(patch?.body).toEqual({ agent_pick: "rotate", area_roles: { WEB: "frontend", DOCS: "backend", API: "writer" } });
});

test("выбор агента: неверная и повторная область не уходят на сервис; «Таблица по умолчанию» шлёт null", async () => {
  const { calls } = api(projectRoutingView(), { "PATCH /api/projects/1": patchOk });
  const user = userEvent.setup();
  renderAt("/projects/1/edit?section=models");
  const block = await screen.findByRole("region", { name: "Выбор агента" });
  await user.click(await within(block).findByRole("button", { name: "Добавить область" }));
  const save = within(block).getByRole("button", { name: "Сохранить выбор агента" });
  await user.click(save);
  expect(within(block).getByRole("alert").textContent).toMatch(/латиница в верхнем регистре/);
  await user.type(within(block).getAllByLabelText("Область").at(-1)!, "web");
  await user.click(save);
  expect(within(block).getByRole("alert").textContent).toBe("Область WEB указана дважды");
  expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  await user.click(within(block).getByRole("button", { name: "Таблица по умолчанию" }));
  await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
  expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ agent_pick: "off", area_roles: null });
});

test("выбор агента: ошибка сервиса показана", async () => {
  api(projectRoutingView(), {
    "PATCH /api/projects/1": () => json({ error: "bad_request", message: "Нет ролей: wizard" }, 400),
  });
  const user = userEvent.setup();
  renderAt("/projects/1/edit?section=models");
  const block = await screen.findByRole("region", { name: "Выбор агента" });
  await user.click(await within(block).findByRole("button", { name: "Сохранить выбор агента" }));
  expect(await within(block).findByText("Нет ролей: wizard")).toBeTruthy();
});

const fallbackBlock = () => screen.findByRole("region", { name: "Запасная цепочка" });

test("запасная цепочка: наследование показывает общие звенья только для чтения и источник «из общих настроек»", async () => {
  api();
  renderAt("/projects/1/edit?section=models");
  const block = await fallbackBlock();
  const inherit = (await within(block).findByRole("radio", { name: /Как в общих настройках/ })) as HTMLInputElement;
  expect(inherit.checked).toBe(true);
  const source = block.querySelector("[data-slot=fallback-source]");
  expect(source?.textContent).toContain("из общих настроек");
  expect(source?.textContent).toContain("codex · gpt-x");
  expect(within(block).getByText("Действующие звенья (из общих настроек)")).toBeTruthy();
  const list = within(block).getByRole("list", { name: "Звенья из общих настроек" });
  const items = within(list).getAllByRole("listitem");
  expect(items.map((el) => el.textContent)).toEqual([
    "1.codex · gpt-x",
    "2.claude · модель движка по умолчанию",
  ]);
  expect(within(block).getByText(/Попыток на звено:/).textContent).toContain("2");
  expect(within(block).queryByLabelText("Движок звена 1")).toBeNull();
  expect(within(block).getByRole("link", { name: "Общая цепочка" }).getAttribute("href")).toBe("/routing");
});

test("запасная цепочка: пустая общая цепочка подписана порядком по умолчанию", async () => {
  api(projectRoutingView(), {
    "GET /api/projects/1/fallback": fallbackView({ global: { links: [], retries: 1 } }),
  });
  renderAt("/projects/1/edit?section=models");
  const block = await fallbackBlock();
  expect(
    await within(block).findByText(/по умолчанию: движки агентов-исполнителей, затем остальные движки сервиса/),
  ).toBeTruthy();
  expect(block.querySelector("[data-slot=fallback-source]")?.textContent).toContain("из общих настроек");
});

test("запасная цепочка: переключение на свою и сохранение — PUT с телом links и retries", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/projects/1/edit?section=models");
  const block = await fallbackBlock();
  await user.click(await within(block).findByRole("radio", { name: /Своя цепочка/ }));
  expect((within(block).getByLabelText("Движок звена 1") as HTMLSelectElement).value).toBe("codex");
  expect((within(block).getByLabelText("Модель звена 1") as HTMLSelectElement).value).toBe("gpt-x");
  await user.click(within(block).getByRole("button", { name: "Убрать звено 1" }));
  await pickOption(user, within(block).getByLabelText("Модель звена 1"), "claude-opus-5-5");
  await pickOption(user, within(block).getByLabelText("Попыток на звено"), "3");
  await user.click(within(block).getByRole("button", { name: "Сохранить цепочку" }));
  expect((await screen.findAllByText("Цепочка сохранена")).length).toBeGreaterThan(0);
  expect(sent(calls, "PUT", "/api/projects/1/fallback").map((c) => c.body)).toEqual([
    { links: [{ engine: "claude", model: "claude-opus-5-5" }], retries: 3 },
  ]);
  expect(block.querySelector("[data-slot=fallback-source]")?.textContent).toContain("своя цепочка проекта");
  expect(block.querySelector("[data-slot=fallback-source]")?.textContent).toContain("claude · claude-opus-5-5");
});

test("запасная цепочка: переключение обратно на «как в общих» отправляет links: null и retries: null", async () => {
  const custom = fallbackView({
    project: { links: [{ engine: "claude", model: "claude-opus-5-5" }], retries: 3 },
  });
  const { calls } = api(projectRoutingView(), { "GET /api/projects/1/fallback": custom });
  const user = userEvent.setup();
  renderAt("/projects/1/edit?section=models");
  const block = await fallbackBlock();
  const own = (await within(block).findByRole("radio", { name: /Своя цепочка/ })) as HTMLInputElement;
  expect(own.checked).toBe(true);
  expect(block.querySelector("[data-slot=fallback-source]")?.textContent).toContain("своя цепочка проекта");
  await user.click(within(block).getByRole("radio", { name: /Как в общих настройках/ }));
  expect(within(block).getByRole("list", { name: "Звенья из общих настроек" })).toBeTruthy();
  await user.click(within(block).getByRole("button", { name: "Сохранить цепочку" }));
  expect((await screen.findAllByText("Цепочка сохранена")).length).toBeGreaterThan(0);
  expect(sent(calls, "PUT", "/api/projects/1/fallback").map((c) => c.body)).toEqual([{ links: null, retries: null }]);
  expect(block.querySelector("[data-slot=fallback-source]")?.textContent).toContain("из общих настроек");
});

test("запасная цепочка: 400 от сервиса — текст виден под блоком, правка его убирает", async () => {
  api(projectRoutingView(), {
    "PUT /api/projects/1/fallback": () =>
      json({ error: "bad_request", message: "звено 1: движка codex нет в сервисе" }, 400),
  });
  const user = userEvent.setup();
  renderAt("/projects/1/edit?section=models");
  const block = await fallbackBlock();
  await user.click(await within(block).findByRole("radio", { name: /Своя цепочка/ }));
  await user.click(within(block).getByRole("button", { name: "Сохранить цепочку" }));
  const alert = await within(block).findByRole("alert");
  expect(within(alert).getByText("звено 1: движка codex нет в сервисе")).toBeTruthy();
  await pickOption(user, within(block).getByLabelText("Движок звена 1"), "claude");
  expect(within(block).queryByRole("alert")).toBeNull();
});

test("запасная цепочка: повтор звеньев блокирует сохранение своей, но сброс к общей работает", async () => {
  const custom = fallbackView({
    project: { links: [{ engine: "claude" }, { engine: "codex" }], retries: 1 },
  });
  const { calls } = api(projectRoutingView(), { "GET /api/projects/1/fallback": custom });
  const user = userEvent.setup();
  renderAt("/projects/1/edit?section=models");
  const block = await fallbackBlock();
  await within(block).findByLabelText("Движок звена 2");
  await pickOption(user, within(block).getByLabelText("Движок звена 2"), "claude");
  const save = within(block).getByRole("button", { name: "Сохранить цепочку" }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  await user.click(within(block).getByRole("radio", { name: /Как в общих настройках/ }));
  expect(save.disabled).toBe(false);
  await user.click(save);
  await waitFor(() => expect(sent(calls, "PUT", "/api/projects/1/fallback")).toHaveLength(1));
  expect(sent(calls, "PUT", "/api/projects/1/fallback")[0]?.body).toEqual({ links: null, retries: null });
});

test("запасная цепочка: ошибка загрузки показывает «Повторить», правила проекта работают", async () => {
  let fail = true;
  api(projectRoutingView(), {
    "GET /api/projects/1/fallback": () =>
      fail ? json({ error: "internal", message: "цепочка проекта не прочиталась" }, 500) : json(fallbackView()),
  });
  const user = userEvent.setup();
  renderAt("/projects/1/edit?section=models");
  const block = await fallbackBlock();
  expect(await within(block).findByText("цепочка проекта не прочиталась")).toBeTruthy();
  expect(screen.getByLabelText("Движок: лёгкая")).toBeTruthy();
  fail = false;
  await user.click(within(block).getByRole("button", { name: "Повторить" }));
  expect(await within(block).findByRole("radio", { name: /Как в общих настройках/ })).toBeTruthy();
});
