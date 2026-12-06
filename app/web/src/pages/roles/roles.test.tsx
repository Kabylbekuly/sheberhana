import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { STARTUP_ROLES, type Role } from "@sheberhana/shared";
import { json, mockApi, renderAt } from "../../test/helpers.tsx";
import { agent, model } from "../../test/fixtures.ts";
import { pickOption } from "../../test/select.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 15 } };

const ROLES: Role[] = STARTUP_ROLES.map((r, i) => ({ ...r, id: i + 1, builtin: true, position: i + 1 }));
const TECHLEAD = ROLES.find((r) => r.key === "techlead")!;
const DEVLEAD = ROLES.find((r) => r.key === "devlead")!;
const OWN: Role = {
  id: 100,
  key: "legal",
  title: "Юрист",
  rights: "reviewer",
  summary: "договоры",
  instruction: "Проверяй договоры.",
  builtin: false,
  position: 100,
};

const MODELS = [
  model({ id: 1, model_id: "claude-fable-5-2", name: "Fable 5.2" }),
  model({ id: 2, model_id: "claude-sonnet-5-5", name: "Sonnet 5.5" }),
];
const AGENTS = [
  agent({ id: 1, name: "lead", role: "lead", role_id: TECHLEAD.id, model: "claude-fable-5-2" }),
  agent({ id: 2, name: "reviewer", role: "reviewer", role_id: DEVLEAD.id }),
  agent({ id: 3, name: "senior-reviewer", role: "reviewer", role_id: DEVLEAD.id }),
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/roles": ROLES,
    "GET /api/agents": AGENTS,
    "GET /api/models": MODELS,
    ...over,
  });
}

test("19 ролей тремя группами, агенты чипами, у роли без агентов — ссылка «Создать агентов»", async () => {
  api();
  renderAt("/roles");
  expect(await screen.findByRole("heading", { level: 3, name: /Ведут/ })).toBeTruthy();
  expect(screen.getByRole("heading", { level: 3, name: /Делают/ })).toBeTruthy();
  expect(screen.getByRole("heading", { level: 3, name: /Проверяют/ })).toBeTruthy();
  expect(within(screen.getByRole("main")).getAllByRole("listitem")).toHaveLength(19);

  const lead = within(screen.getByRole("region", { name: /Ведут/ }));
  expect(lead.getByRole("link", { name: "Техлид · Fable" })).toBeTruthy();
  const reviewers = within(screen.getByRole("region", { name: /Проверяют/ }));
  const devlead = within(reviewers.getByRole("button", { name: "Открыть роль Девлид" }).closest("li")!);
  expect(devlead.getByRole("link", { name: "reviewer" })).toBeTruthy();
  expect(devlead.getByRole("link", { name: "senior-reviewer" })).toBeTruthy();

  const ceo = ROLES.find((r) => r.key === "ceo")!;
  const row = within(lead.getByRole("button", { name: "Открыть роль CEO" }).closest("li")!);
  expect(row.getByText("нет агентов")).toBeTruthy();
  expect(row.getByRole("link", { name: "Создать агентов" }).getAttribute("href")).toBe(`/agents/new?role=${ceo.id}`);
});

test("правка инструкции встроенной роли: PATCH без ключа, ключа в форме нет", async () => {
  let current = ROLES;
  const { calls } = api({
    "GET /api/roles": () => json(current),
    [`PATCH /api/roles/${TECHLEAD.id}`]: async (req: Request) => {
      const body = (await req.json()) as Partial<Role>;
      current = current.map((r) => (r.id === TECHLEAD.id ? { ...r, ...body } : r));
      return json(current.find((r) => r.id === TECHLEAD.id));
    },
  });
  const user = userEvent.setup();
  renderAt("/roles");
  await user.click(await screen.findByRole("button", { name: "Открыть роль Техлид" }));
  const dialog = await screen.findByRole("dialog", { name: "Техлид" });
  expect(within(dialog).queryByLabelText(/Ключ/)).toBeNull();
  const text = within(dialog).getByLabelText(/Инструкция/) as HTMLTextAreaElement;
  expect(text.value).toBe(TECHLEAD.instruction);
  await user.clear(text);
  await user.type(text, "Новая инструкция");
  await user.click(within(dialog).getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const patch = calls.find((c) => c.method === "PATCH");
  expect(patch?.body).toMatchObject({ title: "Техлид", rights: "lead", instruction: "Новая инструкция" });
  expect(patch?.body).not.toHaveProperty("key");
});

test("у встроенной роли нет «Удалить», у своей — есть, с подтверждением", async () => {
  let current = [...ROLES, OWN];
  const { calls } = api({
    "GET /api/roles": () => json(current),
    [`DELETE /api/roles/${OWN.id}`]: () => {
      current = current.filter((r) => r.id !== OWN.id);
      return json(OWN);
    },
  });
  const user = userEvent.setup();
  renderAt("/roles");

  await user.click(await screen.findByRole("button", { name: "Открыть роль Техлид" }));
  const builtin = await screen.findByRole("dialog", { name: "Техлид" });
  expect(within(builtin).queryByRole("button", { name: "Удалить" })).toBeNull();
  await user.click(within(builtin).getByRole("button", { name: "Отмена" }));

  await user.click(await screen.findByRole("button", { name: "Открыть роль Юрист" }));
  const own = await screen.findByRole("dialog", { name: "Юрист" });
  await user.click(within(own).getByRole("button", { name: "Удалить" }));
  expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Удалить роль" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Открыть роль Юрист" })).toBeNull());
  expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
});

test("добавление роли: тело запроса; ошибка про ключ — у поля «Ключ»", async () => {
  let attempt = 0;
  const { calls } = api({
    "POST /api/roles": () => {
      attempt += 1;
      return attempt === 1
        ? json({ error: "conflict", message: "роль с таким ключом уже есть" }, 409)
        : json({ ...OWN, key: "legal2" }, 201);
    },
  });
  const user = userEvent.setup();
  renderAt("/roles");
  await user.click(await screen.findByRole("button", { name: "Добавить роль" }));
  const dialog = await screen.findByRole("dialog", { name: "Добавить роль" });

  await user.click(within(dialog).getByRole("button", { name: "Добавить" }));
  expect(await within(dialog).findByText("Укажите ключ")).toBeTruthy();
  expect(within(dialog).getByText("Укажите название")).toBeTruthy();

  await user.type(within(dialog).getByLabelText(/Ключ/), "legal");
  await user.type(within(dialog).getByLabelText(/Название/), "Юрист");
  await pickOption(user, within(dialog).getByLabelText(/Права/), "reviewer");
  await user.type(within(dialog).getByLabelText(/Что делает/), "договоры");
  await user.type(within(dialog).getByLabelText(/Инструкция/), "Проверяй");
  await user.click(within(dialog).getByRole("button", { name: "Добавить" }));

  const keyField = within(dialog).getByLabelText(/Ключ/);
  await waitFor(() => expect(keyField.getAttribute("aria-invalid")).toBe("true"));
  expect(within(dialog).getByText("роль с таким ключом уже есть")).toBeTruthy();

  await user.click(within(dialog).getByRole("button", { name: "Добавить" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const posts = calls.filter((c) => c.method === "POST");
  expect(posts[1]?.body).toEqual({
    key: "legal",
    title: "Юрист",
    rights: "reviewer",
    summary: "договоры",
    instruction: "Проверяй",
  });
});
