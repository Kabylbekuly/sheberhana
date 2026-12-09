import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { RoleModel } from "@sheberhana/shared";
import { setLanguageForTests } from "@/i18n";
import { json, mockApi, renderAt, sent } from "../../test/helpers.tsx";
import { complexityUsage, engineInfo, model, routingSettings } from "../../test/fixtures.ts";
import { optionLabels, pickOption, selectedValue } from "../../test/select.ts";
import { commonModel } from "./ChatModels.tsx";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 15 } };
const A = "claude-opus-5-5";
const B = "claude-sonnet-5-5";
const C = "claude-haiku-5-5";
const MODELS = [
  model({ id: 1, model_id: A, name: "Opus", engine: "claude" }),
  model({ id: 2, model_id: B, name: "Sonnet", engine: "claude" }),
  model({ id: 3, model_id: C, name: "Haiku", engine: "claude" }),
  model({ id: 4, provider: "google", model_id: "gemini-9", name: "Gemini", engine: "gemini" }),
];

const row = (role_key: string, title: string, m = A, model_name = "Opus"): RoleModel => ({
  role_key,
  title,
  engine: "claude",
  model: m,
  model_name,
});

/** 5 ролей: 4 на модели A (Opus) и одна — на B (Sonnet). */
const ROWS: RoleModel[] = [
  row("architect", "Architect"),
  row("backend", "Backend", B, "Sonnet"),
  row("frontend", "Frontend"),
  row("qa", "QA"),
  row("marketing", "Marketing"),
];

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await setLanguageForTests("ru");
});

/** Сервис с живой таблицей: PUT меняет модель роли, следующий GET её отдаёт. */
function api(initial: RoleModel[] = ROWS, over: Record<string, unknown> = {}) {
  let rows = initial;
  const put = Object.fromEntries(
    initial.map((r) => [
      `PUT /api/role-models/${r.role_key}`,
      async (req: Request) => {
        const body = (await req.json()) as { model: string };
        const name = MODELS.find((m) => m.model_id === body.model)?.name ?? body.model;
        rows = rows.map((x) => (x.role_key === r.role_key ? { ...x, model: body.model, model_name: name } : x));
        return json(rows.find((x) => x.role_key === r.role_key));
      },
    ]),
  );
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/routing": routingSettings(),
    "GET /api/engines": [engineInfo({ name: "claude" })],
    "GET /api/models": MODELS,
    "GET /api/usage/complexity": complexityUsage(),
    "GET /api/role-models": () => json(rows),
    ...put,
    ...over,
  });
}

const summaryText = () => document.querySelector("[data-slot=chat-models-summary]")?.textContent;
const block = () => screen.findByRole("region", { name: "Роль → модель в чате" });
const puts = (calls: Parameters<typeof sent>[0]) =>
  calls.filter((c) => c.method === "PUT" && c.url.startsWith("/api/role-models/"));

test("«как у всех» — самая частая модель; при равенстве — первая по порядку ролей", () => {
  expect(commonModel(ROWS)).toBe(A);
  expect(commonModel([row("a", "A", B), row("b", "B", A), row("c", "C", A), row("d", "D", B)])).toBe(B);
  expect(commonModel([row("a", "A", "constructor"), row("b", "B", "constructor"), row("c", "C", A)])).toBe("constructor");
  expect(commonModel([])).toBeUndefined();
});

test("4 роли на A и одна на B: сводка «A» и одна строка-отличие; остальные — только после «Все роли»", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/routing");
  const box = await block();
  await waitFor(() => expect(summaryText()).toBe("Модель в чате: Opus у 4 ролей"));
  expect(selectedValue(within(box).getByLabelText("Сменить для всех"))).toBe(A);

  const differ = within(box).getByRole("list", { name: "Роли с другой моделью" });
  expect(within(differ).getAllByRole("listitem")).toHaveLength(1);
  expect(selectedValue(within(differ).getByLabelText("Модель для роли Backend"))).toBe(B);
  expect(within(differ).getByRole("button", { name: "Как у всех: Backend" }).textContent).toBe("как у всех");
  // остальных ролей на экране нет, пока полный список свёрнут
  for (const title of ["Architect", "Frontend", "QA", "Marketing"]) {
    expect(within(box).queryByLabelText(`Модель для роли ${title}`)).toBeNull();
  }
  expect(within(box).queryByRole("list", { name: "Все роли" })).toBeNull();

  const all = within(box).getByRole("button", { name: "Все роли (5)" });
  expect(all.getAttribute("aria-expanded")).toBe("false");
  await user.click(all);
  const full = within(box).getByRole("list", { name: "Все роли" });
  expect(within(full).getAllByRole("listitem")).toHaveLength(5);
  expect(selectedValue(within(full).getByLabelText("Модель для роли QA"))).toBe(A);
  // в полном списке «как у всех» нет: оно только у отличий
  expect(within(full).queryByRole("button", { name: /Как у всех/ })).toBeNull();
  // в выборе — только модели Claude
  expect(await optionLabels(user, within(full).getByLabelText("Модель для роли QA"))).toEqual(["Opus", "Sonnet", "Haiku"]);
});

test("«как у всех» у отличающейся роли шлёт PUT с моделью A, строка-отличие исчезает", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/routing");
  const box = await block();
  await user.click(await within(box).findByRole("button", { name: "Как у всех: Backend" }));
  await waitFor(() => expect(summaryText()).toBe("Модель в чате: Opus у 5 ролей"));
  expect(puts(calls).map((c) => [c.url, c.body])).toEqual([["/api/role-models/backend", { model: A }]]);
  expect(within(box).queryByRole("list", { name: "Роли с другой моделью" })).toBeNull();
  expect(within(box).getByText("Отличий нет: все роли на одной модели.")).toBeTruthy();
});

test("«Сменить для всех» на C шлёт PUT ровно для 4 ролей с A; роль с B не тронута", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/routing");
  const box = await block();
  await pickOption(user, await within(box).findByLabelText("Сменить для всех"), C);
  await waitFor(() => expect(summaryText()).toBe("Модель в чате: Haiku у 4 ролей"));
  expect(
    puts(calls)
      .map((c) => c.url)
      .sort(),
  ).toEqual(["architect", "frontend", "marketing", "qa"].map((k) => `/api/role-models/${k}`));
  expect(puts(calls).every((c) => (c.body as { model: string }).model === C)).toBe(true);
  expect(selectedValue(within(box).getByLabelText("Модель для роли Backend"))).toBe(B);
});

test("смена модели у отличающейся роли шлёт один PUT", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/routing");
  const box = await block();
  await pickOption(user, await within(box).findByLabelText("Модель для роли Backend"), C);
  await waitFor(() => expect(selectedValue(within(box).getByLabelText("Модель для роли Backend"))).toBe(C));
  expect(puts(calls).map((c) => [c.url, c.body])).toEqual([["/api/role-models/backend", { model: C }]]);
});

test("ошибка сохранения — внутри блока; часть ролей могла смениться, таблица перечитана", async () => {
  const { calls } = api(ROWS, {
    "PUT /api/role-models/qa": () => json({ error: "bad_request", message: "модель не из Claude" }, 400),
  });
  const user = userEvent.setup();
  renderAt("/routing");
  const box = await block();
  await pickOption(user, await within(box).findByLabelText("Сменить для всех"), C);
  const alert = await within(box).findByRole("alert");
  expect(within(alert).getByText("модель не из Claude")).toBeTruthy();
  // три роли сменились, QA осталась на Opus — видна строкой-отличием
  await waitFor(() => expect(summaryText()).toBe("Модель в чате: Haiku у 3 ролей"));
  expect(selectedValue(within(box).getByLabelText("Модель для роли QA"))).toBe(A);
  expect(sent(calls, "GET", "/api/role-models").length).toBeGreaterThan(1);
});

test("модель не из каталога показана отдельным пунктом; ролей нет — пустое состояние", async () => {
  api([row("architect", "Architect", "claude-old-1", "Old"), row("backend", "Backend", "claude-old-1", "Old"), row("qa", "QA")]);
  const user = userEvent.setup();
  renderAt("/routing");
  const box = await block();
  await waitFor(() => expect(summaryText()).toBe("Модель в чате: Old у 2 ролей"));
  expect(await optionLabels(user, within(box).getByLabelText("Сменить для всех"))).toEqual(["Old", "Opus", "Sonnet", "Haiku"]);
  cleanup();

  api([]);
  renderAt("/routing");
  expect(await within(await block()).findByText("Ролей для чатов нет.")).toBeTruthy();
  expect(summaryText()).toBeUndefined();
});

test("таблица ролей не загрузилась — ошибка с «Повторить» в блоке, правила по сложности работают", async () => {
  let fail = true;
  api(ROWS, {
    "GET /api/role-models": () => (fail ? json({ error: "internal", message: "роли не прочитались" }, 500) : json(ROWS)),
  });
  const user = userEvent.setup();
  renderAt("/routing");
  const box = await block();
  expect(await within(box).findByText("роли не прочитались")).toBeTruthy();
  expect(await screen.findByLabelText("Модель: обычная")).toBeTruthy();
  fail = false;
  await user.click(within(box).getByRole("button", { name: "Повторить" }));
  await waitFor(() => expect(summaryText()).toBe("Модель в чате: Opus у 4 ролей"));
});

test("по-английски: сводка и подписи блоков без кириллицы", async () => {
  await setLanguageForTests("en");
  api();
  const user = userEvent.setup();
  renderAt("/routing");
  const box = await screen.findByRole("region", { name: "Role → model in chat" });
  await waitFor(() => expect(summaryText()).toBe("Model in chat: Opus for 4 roles"));
  expect(within(box).getByLabelText("Change for all")).toBeTruthy();
  expect(within(box).getByRole("list", { name: "Roles with a different model" })).toBeTruthy();
  expect(within(box).getByRole("button", { name: "Same as all: Backend" }).textContent).toBe("same as all");
  await user.click(within(box).getByRole("button", { name: "All roles (5)" }));
  expect(within(box).getByRole("list", { name: "All roles" })).toBeTruthy();
  expect(box.textContent).not.toMatch(/[А-Яа-яЁё]/);

  await screen.findByLabelText("Model: normal");
  expect(document.querySelector("[data-slot=routing-summary]")?.textContent).toBe(
    "By complexity: easy — Haiku · normal — Sonnet · hard — Opus",
  );
  expect(screen.getByRole("heading", { name: "Model by complexity" })).toBeTruthy();
  // подписи свёрнутых блоков и объяснение порядка выбора
  expect(screen.getByRole("button", { name: "Fallback chain" }).getAttribute("aria-expanded")).toBe("false");
  await user.click(screen.getByRole("button", { name: "How the model is chosen" }));
  const how = screen.getByRole("region", { name: "How the model is chosen" });
  expect(within(how).getAllByRole("listitem")).toHaveLength(5);
  expect(how.textContent).not.toMatch(/[А-Яа-яЁё]/);
});
