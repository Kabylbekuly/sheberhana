import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { STARTUP_ROLES, type Role, type RoleModel } from "@sheberhana/shared";
import { json, mockApi, renderAt, sent } from "../../test/helpers.tsx";
import { model } from "../../test/fixtures.ts";
import { optionLabels, pickOption, selectedValue } from "../../test/select.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 15 } };
const ROLES: Role[] = STARTUP_ROLES.map((r, i) => ({ ...r, id: i + 1, builtin: true, position: i + 1 }));

const MODELS = [
  model({ id: 1, model_id: "claude-opus-5-5", name: "Opus", engine: "claude" }),
  model({ id: 2, model_id: "claude-sonnet-5-5", name: "Sonnet", engine: "claude" }),
  model({ id: 3, model_id: "gemini-9", name: "Gemini", engine: "gemini" }),
];

const ROWS: RoleModel[] = [
  { role_key: "architect", title: "Архитектор", engine: "claude", model: "claude-opus-5-5", model_name: "Opus" },
  { role_key: "backend", title: "Бэкенд-разработчик", engine: "claude", model: "claude-sonnet-5-5", model_name: "Sonnet" },
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/roles": ROLES,
    "GET /api/agents": [],
    "GET /api/models": MODELS,
    "GET /api/role-models": ROWS,
    ...over,
  });
}

test("строки с ролями и текущими моделями; моделей не Claude в выборе нет", async () => {
  const user = userEvent.setup();
  api();
  renderAt("/roles");
  const architect = await screen.findByLabelText("Модель для роли Архитектор");
  expect(selectedValue(architect)).toBe("claude-opus-5-5");
  expect(selectedValue(screen.getByLabelText("Модель для роли Бэкенд-разработчик"))).toBe("claude-sonnet-5-5");
  const labels = await optionLabels(user, architect);
  expect(labels).toEqual(["Opus", "Sonnet"]);
  expect(screen.getByText(/в чате её можно сменить для одного чата/)).toBeTruthy();
});

test("смена модели шлёт PUT с телом и перечитывает таблицу", async () => {
  let rows = ROWS;
  const { calls } = api({
    "GET /api/role-models": () => json(rows),
    "PUT /api/role-models/architect": async (req: Request) => {
      const body = (await req.json()) as { model: string };
      rows = rows.map((r) => (r.role_key === "architect" ? { ...r, model: body.model, model_name: "Sonnet" } : r));
      return json(rows[0]);
    },
  });
  const user = userEvent.setup();
  renderAt("/roles");
  const select = await screen.findByLabelText("Модель для роли Архитектор");
  await pickOption(user, select, "claude-sonnet-5-5");
  await waitFor(() => expect(sent(calls, "PUT", "/api/role-models/architect")).toHaveLength(1));
  expect(sent(calls, "PUT", "/api/role-models/architect")[0]!.body).toEqual({ model: "claude-sonnet-5-5" });
  await waitFor(() =>
    expect(selectedValue(screen.getByLabelText("Модель для роли Архитектор"))).toBe("claude-sonnet-5-5"),
  );
});

test("ошибка 400 видна под таблицей", async () => {
  api({ "PUT /api/role-models/architect": () => json({ error: "bad_request", message: "модель не из Claude" }, 400) });
  const user = userEvent.setup();
  renderAt("/roles");
  await pickOption(user, await screen.findByLabelText("Модель для роли Архитектор"), "claude-sonnet-5-5");
  expect(await screen.findByText(/модель не из Claude/)).toBeTruthy();
});

test("ошибка запроса таблицы не ломает страницу ролей", async () => {
  api({ "GET /api/role-models": () => json({ error: "internal", message: "сломано" }, 500) });
  renderAt("/roles");
  expect(await screen.findByRole("heading", { level: 3, name: /Ведут/ })).toBeTruthy();
  expect(await screen.findByText(/сломано/)).toBeTruthy();
});
