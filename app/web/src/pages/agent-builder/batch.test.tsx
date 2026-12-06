import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { STARTUP_ROLES, type Role } from "@sheberhana/shared";
import { json, mockApi, renderAt } from "../../test/helpers.tsx";
import { agent, agentPresets, engineInfo, model } from "../../test/fixtures.ts";
import { pickOption, selectedValue } from "../../test/select.ts";

vi.mock("sonner", async (orig) => ({ ...(await orig<typeof import("sonner")>()), toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 15 } };
const ROLES: Role[] = STARTUP_ROLES.map((r, i) => ({ ...r, id: i + 1, builtin: true, position: i + 1 }));
const TECHLEAD = ROLES.find((r) => r.key === "techlead")!;
const DEVLEAD = ROLES.find((r) => r.key === "devlead")!;
const BACKEND = ROLES.find((r) => r.key === "backend")!;

const MODELS = [
  model({ id: 11, provider: "anthropic", model_id: "claude-fable-5-2", engine: "claude", name: "Fable", tier: "strong" }),
  model({ id: 12, provider: "anthropic", model_id: "claude-opus-5-5", engine: "claude", name: "Opus", tier: "strong" }),
  model({ id: 13, provider: "openai", model_id: "gpt-codex", engine: "codex", name: "Codex", tier: "mid" }),
];
const ENGINES = [engineInfo({ name: "claude" }), engineInfo({ name: "codex" })];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/agents": [],
    "GET /api/models": MODELS,
    "GET /api/engines": ENGINES,
    "GET /api/roles": ROLES,
    "GET /api/agents/presets": agentPresets(),
    ...over,
  });
}

test("пачка из трёх моделей: имена видны заранее, один POST, переход к списку", async () => {
  const created = [
    agent({ id: 21, name: "techlead-fable", role: "lead", role_id: TECHLEAD.id, model: "claude-fable-5-2" }),
    agent({ id: 22, name: "techlead-opus", role: "lead", role_id: TECHLEAD.id, model: "claude-opus-5-5" }),
    agent({ id: 23, name: "techlead-codex", role: "lead", role_id: TECHLEAD.id, engine: "codex", model: "gpt-codex" }),
  ];
  const { calls } = api({ "POST /api/agents/batch": () => json({ created, skipped: [] }, 201) });
  const user = userEvent.setup();
  const { router } = renderAt("/agents/new");
  const role = (await screen.findByLabelText(/^Роль/)) as HTMLSelectElement;
  expect(screen.getByRole("button", { name: "Создать агентов" })).toBeTruthy();
  await pickOption(user, role, String(TECHLEAD.id));
  expect(screen.getByTestId("role-line").textContent).toContain(TECHLEAD.summary);
  // модели по движкам, с уровнем
  expect(screen.getByText("claude")).toBeTruthy();
  expect(screen.getByText("codex")).toBeTruthy();
  expect(screen.getAllByText("сильная")).toHaveLength(2);
  expect(screen.getByText("средняя")).toBeTruthy();
  for (const n of ["Fable", "Opus", "Codex"]) await user.click(screen.getByRole("checkbox", { name: new RegExp(n) }));
  const submit = screen.getByRole("button", { name: "Создать 3 агента" });
  const names = within(screen.getByTestId("future-names"));
  for (const n of ["techlead-fable", "techlead-opus", "techlead-codex"]) expect(names.getByText(n)).toBeTruthy();
  await user.type(screen.getByLabelText(/^Своя добавка/), "Отвечай кратко");
  await user.type(screen.getByLabelText(/^Потолок на агента/), "3");
  await user.click(submit);
  await waitFor(() => expect(router.state.location.pathname).toBe("/agents"));
  expect(calls.filter((c) => c.method === "POST")).toEqual([
    { method: "POST", url: "/api/agents/batch", body: { role_id: TECHLEAD.id, models: [11, 12, 13], instruction: "Отвечай кратко", budget_usd: 3 } },
  ]);
});

test("пачка без роли и без моделей не уходит", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/agents/new");
  await user.click(await screen.findByRole("button", { name: "Создать агентов" }));
  expect(await screen.findByText("Выберите роль")).toBeTruthy();
  expect(screen.getByText("Отметьте хотя бы одну модель")).toBeTruthy();
  expect(calls.some((c) => c.method === "POST")).toBe(false);
});

test("пачка: частичный пропуск — видно, что создано, что пропущено и почему; остаёмся на форме", async () => {
  const opus = agent({ id: 22, name: "techlead-opus", role: "lead", role_id: TECHLEAD.id, model: "claude-opus-5-5" });
  api({
    "POST /api/agents/batch": () =>
      json({ created: [opus], skipped: [{ model: 11, name: "techlead-fable", reason: "агент с именем techlead-fable уже есть" }] }, 201),
  });
  const user = userEvent.setup();
  const { router } = renderAt(`/agents/new?role=${TECHLEAD.id}`);
  await user.click(await screen.findByRole("checkbox", { name: /Fable/ }));
  await user.click(screen.getByRole("checkbox", { name: /Opus/ }));
  await user.click(screen.getByRole("button", { name: "Создать 2 агента" }));
  const result = within(await screen.findByTestId("batch-result"));
  expect(result.getByRole("heading").textContent).toBe("Создано: 1, пропущено: 1");
  expect(result.getByRole("link", { name: "techlead-opus" }).getAttribute("href")).toBe("/agents/22");
  expect(result.getByText("techlead-fable")).toBeTruthy();
  expect(result.getByText(/агент с именем techlead-fable уже есть/)).toBeTruthy();
  expect(router.state.location.pathname).toBe("/agents/new");
});

test("?role=<id> выбирает роль сразу и показывает права и описание; роли — по группам прав", async () => {
  api();
  renderAt(`/agents/new?role=${DEVLEAD.id}`);
  const user = userEvent.setup();
  const role = await screen.findByLabelText(/^Роль/);
  expect(selectedValue(role)).toBe(String(DEVLEAD.id));
  const line = screen.getByTestId("role-line").textContent ?? "";
  expect(line).toContain("проверяющий");
  expect(line).toContain(DEVLEAD.summary);
  await user.click(role);
  const groups = Array.from(screen.getByRole("listbox").querySelectorAll("[cmdk-group-heading]")).map((g) => g.textContent);
  expect(groups).toEqual(["Ведут", "Делают", "Проверяют"]);
  await user.keyboard("{Escape}");
});

test("несуществующая роль в ?role= игнорируется", async () => {
  api();
  renderAt("/agents/new?role=9999");
  expect(((await screen.findByLabelText(/^Роль/)) as HTMLSelectElement).value).toBe("");
});

test("«Больше настроек»: поштучная форма с ролью команды — role_id уходит вместе с видом прав", async () => {
  const { calls } = api({ "POST /api/agents": agent({ id: 9, name: "dev-9" }) });
  const user = userEvent.setup();
  const { router } = renderAt("/agents/new");
  await user.click(await screen.findByRole("button", { name: "Больше настроек" }));
  await user.type(await screen.findByLabelText(/^Имя/), "dev-9");
  await pickOption(user, screen.getByLabelText("Роль команды"), String(DEVLEAD.id));
  expect((screen.getByLabelText(/^Вид прав/) as HTMLSelectElement).value).toBe("reviewer");
  await user.click(screen.getAllByRole("button", { name: "Создать" })[0]!);
  await waitFor(() => expect(router.state.location.pathname).toBe("/agents/9"));
  expect(calls.find((c) => c.method === "POST")?.body).toMatchObject({ name: "dev-9", role: "reviewer", role_id: DEVLEAD.id });
});

test("правка: роль команды показана и меняется — role_id в PATCH", async () => {
  const a = agent({ id: 3, name: "dev-1", role_id: BACKEND.id });
  const { calls } = api({ "GET /api/agents/3": a, "PATCH /api/agents/3": a });
  const user = userEvent.setup();
  const { router } = renderAt("/agents/3/edit");
  const role = (await screen.findByLabelText("Роль команды")) as HTMLSelectElement;
  expect(role.value).toBe(String(BACKEND.id));
  await pickOption(user, role, "");
  await user.click(screen.getAllByRole("button", { name: "Сохранить" })[0]!);
  await waitFor(() => expect(router.state.location.pathname).toBe("/agents/3"));
  expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ role_id: null });
});

test("список: группы по ролям в порядке страницы «Роли», «Роль · Модель», имя мелко, уровень модели; без роли — внизу", async () => {
  api({
    "GET /api/agents": [
      agent({ id: 1, name: "free", role: "worker" }),
      agent({ id: 2, name: "devlead-opus", role: "reviewer", role_id: DEVLEAD.id, model: "claude-opus-5-5" }),
      agent({ id: 3, name: "techlead-fable", role: "lead", role_id: TECHLEAD.id, model: "claude-fable-5-2" }),
      agent({ id: 4, name: "backend-codex", role: "worker", role_id: BACKEND.id, engine: "codex", model: "gpt-codex" }),
    ],
  });
  renderAt("/agents");
  await screen.findByRole("group", { name: "techlead-fable" });
  const headings = screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent?.replace(/\s*\d+$/, ""));
  expect(headings).toEqual(["Техлид", "Бэкенд-разработчик", "Девлид", "Без роли"]);
  const card = within(screen.getByRole("group", { name: "techlead-fable" }));
  expect(card.getByRole("link", { name: "Техлид · Fable" }).getAttribute("href")).toBe("/agents/3");
  expect(card.getByText("techlead-fable")).toBeTruthy();
  expect(card.getByText("сильная")).toBeTruthy();
  const codex = within(screen.getByRole("group", { name: "backend-codex" }));
  expect(codex.getByRole("link", { name: "Бэкенд-разработчик · Codex" })).toBeTruthy();
  expect(codex.getByText("средняя")).toBeTruthy();
  // без роли — имя агента заголовком и подсказка
  expect(within(screen.getByRole("group", { name: "free" })).getByRole("link", { name: "free" })).toBeTruthy();
  expect(screen.getByText(/Назначьте роль/)).toBeTruthy();
});
