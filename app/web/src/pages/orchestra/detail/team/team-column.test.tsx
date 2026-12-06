import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { OrchestraDetail } from "@sheberhana/shared";
import { FakeSocket, json, mockApi, renderAt } from "../../../../test/helpers.tsx";
import { agent, engineInfo, model, orchestra, orchestraDetail, orchestraMessage, orchestraRole, project } from "../../../../test/fixtures.ts";
import { pickOption } from "../../../../test/select.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const O = "/api/orchestras/7";
const BASE = {
  "GET /api/health": HEALTH,
  "GET /api/projects": [project({ id: 1, name: "alpha" })],
  "GET /api/projects/1": project({ id: 1, name: "alpha" }),
  "GET /api/agents": [
    agent({ id: 3, name: "dev-1", engine: "claude", model: "claude-sonnet-5-5" }),
    agent({ id: 4, name: "dev-2", engine: "codex", model: "gpt-5" }),
  ],
  "GET /api/models": [
    model({ id: 1, provider: "anthropic", model_id: "claude-sonnet-5-5" }),
    model({ id: 2, provider: "anthropic", model_id: "claude-opus-5-5" }),
    model({ id: 3, provider: "openai", model_id: "gpt-5" }),
  ],
  "GET /api/engines": [engineInfo({ name: "claude" }), engineInfo({ name: "codex" })],
};

beforeEach(() => {
  FakeSocket.reset();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open(detail: OrchestraDetail, extra: Record<string, unknown> = {}, url = "/p/1/orchestras/7") {
  const api = mockApi({ ...BASE, [`GET ${O}`]: detail, ...extra });
  renderAt(url);
  await screen.findByRole("toolbar", { name: "Действия оркестра" });
  return api;
}

const team = () => within(screen.getByRole("region", { name: "Команда" }));
const teamDetail = (over: Partial<OrchestraDetail> = {}) =>
  orchestraDetail({ stage: "team", spent: { analyst: 0.5, backend: 1.25 }, writing: ["analyst"], ...over });

test("карточки по частям: модель, первая строка, расход и «пишет…»", async () => {
  await open(teamDetail());
  const groups = team().getAllByRole("group");
  expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual(["что нужно", "как сделать"]);

  const analyst = within(await screen.findByRole("button", { name: "Роль Аналитик" }));
  expect(analyst.getByText("Выясни, что нужно владельцу")).toBeTruthy();
  expect(analyst.getByText("$0.50")).toBeTruthy();
  expect(analyst.getByText("пишет…")).toBeTruthy();
  await waitFor(() => expect(analyst.getByText("claude · claude-sonnet-5-5")).toBeTruthy());

  const backend = within(screen.getByRole("button", { name: "Роль Бэкенд-разработчик" }));
  expect(backend.getByText("$1.25")).toBeTruthy();
  expect(backend.queryByText("пишет…")).toBeNull();
  await waitFor(() => expect(backend.getByText("codex · gpt-5")).toBeTruthy());
});

test("нет ролей — пустое состояние", async () => {
  await open(teamDetail({ roles: [] }));
  expect(team().getByText("Ролей пока нет")).toBeTruthy();
});

test("правка инструкции и модели шлёт PATCH только с изменённым", async () => {
  const user = userEvent.setup();
  const { calls } = await open(teamDetail(), {
    [`PATCH ${O}/roles/analyst`]: () => json(orchestraRole({ instruction: "Новая инструкция" })),
  });
  await user.click(screen.getByRole("button", { name: "Роль Аналитик" }));
  const dlg = await screen.findByRole("dialog");
  const save = within(dlg).getByRole("button", { name: "Сохранить" }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);

  const text = within(dlg).getByLabelText("Инструкция");
  await user.clear(text);
  await user.type(text, "Новая инструкция");
  await waitFor(() => expect(within(dlg).getByLabelText("Модель")).toBeTruthy());
  await waitFor(() => expect((within(dlg).getByLabelText("Модель") as HTMLSelectElement).value).toBe("claude-sonnet-5-5"));
  await pickOption(user, within(dlg).getByLabelText("Модель"), "claude-opus-5-5");
  expect(save.disabled).toBe(false);
  await user.click(save);

  await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
  expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({
    instruction: "Новая инструкция",
    model: { engine: "claude", id: "claude-opus-5-5" },
  });
  // деталь перечитана
  await waitFor(() => expect(calls.filter((c) => c.method === "GET" && c.url === O).length).toBeGreaterThan(1));
});

test("знания: добавить и убрать уходит в PATCH", async () => {
  const user = userEvent.setup();
  const { calls } = await open(teamDetail(), { [`PATCH ${O}/roles/analyst`]: () => json(orchestraRole()) });
  await user.click(screen.getByRole("button", { name: "Роль Аналитик" }));
  const dlg = await screen.findByRole("dialog");
  await user.click(within(dlg).getByRole("button", { name: "Убрать знание kb:3" }));
  await user.type(within(dlg).getByLabelText("Новое знание"), "docs/A.md");
  await user.click(within(dlg).getByRole("button", { name: "Добавить знание" }));
  await user.click(within(dlg).getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
  expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ knowledge: ["docs/A.md"] });
});

test("убрать роль — после подтверждения DELETE", async () => {
  const user = userEvent.setup();
  const { calls } = await open(teamDetail(), {
    [`DELETE ${O}/roles/analyst`]: () => new Response(null, { status: 204 }),
  });
  await user.click(screen.getByRole("button", { name: "Роль Аналитик" }));
  const dlg = await screen.findByRole("dialog");
  await user.click(within(dlg).getByRole("button", { name: "Убрать роль" }));
  expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  const confirm = await screen.findByRole("alertdialog");
  await user.click(within(confirm).getByRole("button", { name: "Убрать" }));
  await waitFor(() => expect(calls.some((c) => c.method === "DELETE" && c.url === `${O}/roles/analyst`)).toBe(true));
});

test("добавление роли шлёт POST, ошибка сервиса — под формой", async () => {
  const user = userEvent.setup();
  let fail = true;
  const { calls } = await open(teamDetail(), {
    [`POST ${O}/roles`]: () =>
      fail ? json({ error: "conflict", message: "ключ занят" }, 409) : json(orchestraRole({ id: 40, key: "tester", title: "Тестировщик" })),
  });
  await user.click(screen.getByRole("button", { name: "Добавить роль" }));
  const form = await screen.findByRole("form", { name: "Новая роль" });
  const f = within(form);

  await user.click(f.getByRole("button", { name: "Добавить роль" }));
  expect(f.getByText("Укажите название")).toBeTruthy();
  expect(calls.some((c) => c.method === "POST")).toBe(false);

  await user.type(f.getByLabelText(/Ключ/), "tester");
  await user.type(f.getByLabelText(/Название/), "Тестировщик");
  await user.type(f.getByLabelText(/Инструкция/), "Проверяй");
  await pickOption(user, f.getByLabelText("Часть"), "build");
  await pickOption(user, await f.findByRole("combobox", { name: "Движок" }), "claude");
  await pickOption(user, f.getByLabelText("Модель"), "claude-sonnet-5-5");
  await user.click(f.getByRole("button", { name: "Добавить роль" }));

  expect(await f.findByText("ключ занят")).toBeTruthy();
  expect(calls.find((c) => c.method === "POST")?.body).toMatchObject({
    key: "tester",
    title: "Тестировщик",
    rights: "worker",
    phase: "build",
    instruction: "Проверяй",
    model: { engine: "claude", id: "claude-sonnet-5-5" },
  });

  fail = false;
  await user.click(f.getByRole("button", { name: "Добавить роль" }));
  await waitFor(() => expect(screen.queryByRole("form", { name: "Новая роль" })).toBeNull());
});

test("на итоге правки доступны, в рое — нет", async () => {
  await open(teamDetail({ orchestra: orchestra({ status: "summary" }), stage: "summary" }));
  expect(team().getByRole("button", { name: "Добавить роль" })).toBeTruthy();
  cleanup();

  await open(teamDetail({ orchestra: orchestra({ status: "swarm" }), stage: "swarm" }));
  expect(team().queryByRole("button", { name: "Добавить роль" })).toBeNull();
  await userEvent.setup().click(screen.getByRole("button", { name: "Роль Аналитик" }));
  const dlg = await screen.findByRole("dialog");
  expect(within(dlg).getByText("Выясни, что нужно владельцу")).toBeTruthy();
  expect(within(dlg).getByRole("link", { name: "kb:3" }).getAttribute("href")).toBe("/p/1/kb/3");
  expect(within(dlg).queryByRole("button", { name: "Сохранить" })).toBeNull();
  expect(within(dlg).queryByRole("button", { name: "Убрать роль" })).toBeNull();
});

test("старая сборка (readOnly): нет кнопок правки", async () => {
  const builds = [
    { number: 1, status: "rebuilt" as const },
    { number: 2, status: "running" as const },
  ];
  const old = teamDetail({ builds, build: { ...orchestraDetail().build, number: 1, status: "rebuilt" } });
  await open(teamDetail({ builds }), { [`GET ${O}?build=1`]: old }, "/p/1/orchestras/7?build=1");
  await screen.findByText("Старая сборка 1 — только просмотр");
  expect(team().queryByRole("button", { name: "Добавить роль" })).toBeNull();
  await userEvent.setup().click(screen.getByRole("button", { name: "Роль Аналитик" }));
  const dlg = await screen.findByRole("dialog");
  expect(within(dlg).queryByRole("button", { name: "Сохранить" })).toBeNull();
});

test("бейджи кворума на карточках ролей: «Согласен (ACK)», «Возражение» и сброс ACK при правке раунда", async () => {
  await open(
    teamDetail({
      stage: "need",
      writing: [],
      messages: [
        orchestraMessage({ id: 50, author: "analyst", text: "ACK", round: 1 }),
      ],
    }),
  );
  const analyst = within(await screen.findByRole("button", { name: "Роль Аналитик" }));
  expect(analyst.getByText("Согласен (ACK)")).toBeTruthy();
  const backend = within(screen.getByRole("button", { name: "Роль Бэкенд-разработчик" }));
  expect(backend.queryByText("Согласен (ACK)")).toBeNull();
  expect(backend.queryByText("Возражение")).toBeNull();
  cleanup();

  // OBJECTION в раунде 1 отменяет ACK параллельного раунда и помечает возразившую роль
  await open(
    teamDetail({
      stage: "need",
      writing: [],
      roles: [
        orchestraRole({ id: 21, key: "analyst", title: "Аналитик", phase: "need" }),
        orchestraRole({ id: 22, key: "ux", title: "Дизайнер", phase: "need" }),
      ],
      messages: [
        orchestraMessage({ id: 60, author: "analyst", text: "ACK", round: 1 }),
        orchestraMessage({ id: 61, author: "ux", text: "OBJECTION: spec: Нужен поиск", round: 1 }),
      ],
    }),
  );
  const analystAfter = within(await screen.findByRole("button", { name: "Роль Аналитик" }));
  expect(analystAfter.queryByText("Согласен (ACK)")).toBeNull();
  const ux = within(screen.getByRole("button", { name: "Роль Дизайнер" }));
  expect(ux.getByText("Возражение")).toBeTruthy();
});
