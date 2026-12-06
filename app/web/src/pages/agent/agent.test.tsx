import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { STARTUP_ROLES } from "@sheberhana/shared";
import { json, mockApi, renderAt } from "../../test/helpers.tsx";
import { agent, model } from "../../test/fixtures.ts";

import { toast } from "sonner";
import { pickOption } from "../../test/select.ts";

vi.mock("sonner", async (orig) => ({ ...(await orig<typeof import("sonner")>()), toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const row = (key: string) => ({ key, runs: 2, tokens: 35000, output: 1000, cost_usd: 0.5, seconds: 90 });
const summary = (rows: unknown[]) => ({
  total: { runs: 2, tokens: 35000, output: 1000, cost_usd: 0.5, seconds: 90 },
  failed: 1,
  rows,
});
const EMPTY = { total: { runs: 0, tokens: 0, output: 0, cost_usd: 0, seconds: 0 }, failed: 0, rows: [] };

function api(a = agent(), over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    [`GET /api/agents/${a.id}`]: a,
    "GET /api/models": [model()],
    "GET /api/usage?by=day&agent=3": summary([row("2026-11-20")]),
    "GET /api/usage?by=model&agent=3": summary([row("claude-sonnet-5-5")]),
    ...over,
  });
}

const open = (id = 3) => renderAt(`/agents/${id}`);

test("роль команды показана и меняется прямо на странице агента", async () => {
  const roles = STARTUP_ROLES.map((r, i) => ({ ...r, id: i + 1, builtin: true, position: i + 1 }));
  const techlead = roles.find((r) => r.key === "techlead")!;
  const { calls } = api(agent({ role_id: techlead.id }), {
    "GET /api/roles": roles,
    "PATCH /api/agents/3": agent({ role_id: roles[0]!.id }),
  });
  const user = userEvent.setup();
  open();
  const select = (await screen.findByLabelText("Роль команды")) as HTMLSelectElement;
  await waitFor(() => expect(select.value).toBe(String(techlead.id)));
  await pickOption(user, select, String(roles[0]!.id));
  await waitFor(() => expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ role_id: roles[0]!.id }));
});

test("поля и «по умолчанию»", async () => {
  api(agent({ instruction: "строка 1\nстрока 2", allowed_commands: ["npm test"], budget_usd: 2 }));
  open();
  expect(await screen.findByRole("heading", { name: "dev-1", level: 1 })).toBeTruthy();
  expect(screen.getAllByText("исполнитель")).toHaveLength(2); // бейдж в шапке и свойство
  expect(screen.getByText("по умолчанию движка")).toBeTruthy();
  expect(screen.getByText("npm test")).toBeTruthy();
  expect(screen.getByText("$2.00")).toBeTruthy();
  expect(screen.getByText("без потолка")).toBeTruthy();
  expect(screen.getByText(/строка 1/).textContent).toBe("строка 1\nстрока 2");
  expect(screen.getByRole("link", { name: "Изменить" }).getAttribute("href")).toBe("/agents/3/edit");
});

test("права: worker", async () => {
  api();
  open();
  await screen.findByText(/берёт задачи/);
  expect(screen.getByText("правит код: да")).toBeTruthy();
  expect(screen.getByText("команды проекта и свои: да")).toBeTruthy();
  expect(screen.getByText("решение проверки: нет")).toBeTruthy();
  expect(screen.getByText("заводит задачи: нет")).toBeTruthy();
  expect(screen.queryByText(/не используются для этой роли/)).toBeNull();
});

test("права: reviewer", async () => {
  api(agent({ role: "reviewer", allowed_commands: ["ls"] }));
  open();
  await screen.findByText(/читает код/);
  expect(screen.getByText("правит код: нет")).toBeTruthy();
  expect(screen.getByText("решение проверки: да")).toBeTruthy();
  expect(screen.getByText(/не используются для этой роли/)).toBeTruthy();
});

test("права: lead", async () => {
  api(agent({ role: "lead" }));
  open();
  await screen.findByText(/запуск lead из приложения/);
  expect(screen.getByText("заводит задачи: да")).toBeTruthy();
  expect(screen.getByText("пока не запускается из приложения")).toBeTruthy();
  expect(screen.getByText(/не используются для этой роли/)).toBeTruthy();
});

test("расход: запросы с agent=id, итог и доля потолка", async () => {
  const { calls } = api(agent({ budget_usd: 1 }));
  open();
  expect(await screen.findByText("Потолок по цене: 50% ($0.50 из $1.00)")).toBeTruthy();
  expect(screen.getByRole("table", { name: "По дням" })).toBeTruthy();
  expect(await screen.findByRole("table", { name: "По моделям" })).toBeTruthy();
  const urls = calls.map((c) => c.url);
  expect(urls).toContain("/api/usage?by=day&agent=3");
  expect(urls).toContain("/api/usage?by=model&agent=3");
});

test("пустой расход", async () => {
  api(agent(), { "GET /api/usage?by=day&agent=3": EMPTY, "GET /api/usage?by=model&agent=3": EMPTY });
  open();
  expect(await screen.findByText("агент ещё не запускался")).toBeTruthy();
});

test("модель с ключом API", async () => {
  api(agent({ model: "gpt-x" }), { "GET /api/models": [model({ model_id: "gpt-x", connection: "api_key" })] });
  open();
  expect(await screen.findByText(/запуск по ключу API пока не поддерживается/)).toBeTruthy();
});

test("проверка подключения: модель в запросе, кнопка занята, успех", async () => {
  let release: (r: Response) => void = () => {};
  const { calls } = api(agent({ model: "claude-haiku-5-5" }), {
    "POST /api/engines/claude/ping": () => new Promise<Response>((res) => (release = res)),
  });
  open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /Проверить подключение/ }));
  const btn = screen.getByRole("button", { name: /Проверить подключение/ });
  await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(true));
  const posts = calls.filter((c) => c.method === "POST");
  expect(posts).toHaveLength(1);
  expect(posts[0]?.body).toEqual({ model: "claude-haiku-5-5" });
  release(
    json({
      name: "claude",
      ok: true,
      message: "ok",
      seconds: 5,
      usage: { status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.01, model: "m" },
    }),
  );
  expect(await screen.findByText("отвечает (5 с, расход $0.01)")).toBeTruthy();
});

test("проверка подключения: не отвечает", async () => {
  api(agent(), { "POST /api/engines/claude/ping": { name: "claude", ok: false, message: "нет входа", seconds: 1 } });
  open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /Проверить подключение/ }));
  expect(await screen.findByText("не отвечает: нет входа")).toBeTruthy();
});

test("агент не найден (404)", async () => {
  api(agent(), { "GET /api/agents/9": () => json({ error: "not_found", message: "нет такого" }, 404) });
  open(9);
  expect(await screen.findByText("агент не найден")).toBeTruthy();
});

test("проверка подключения: уведомления об успехе и ошибке", async () => {
  api(agent(), { "POST /api/engines/claude/ping": { name: "claude", ok: false, message: "нет входа", seconds: 1 } });
  open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /Проверить подключение/ }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Не отвечает", { description: "нет входа" }));
});

test("проверка подключения: уведомление об успехе", async () => {
  api(agent(), { "POST /api/engines/claude/ping": { name: "claude", ok: true, message: "ok", seconds: 5 } });
  open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /Проверить подключение/ }));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Агент отвечает", { description: "5 с" }));
});

test("уровень — плашкой рядом с ролью в шапке", async () => {
  api(agent({ level: "senior" }));
  open();
  const heading = await screen.findByRole("heading", { name: "dev-1", level: 1 });
  const meta = within(heading.parentElement as HTMLElement);
  expect(meta.getByText("исполнитель")).toBeTruthy();
  expect(meta.getByText("сеньор").getAttribute("data-level")).toBe("senior");
});

test("без уровня плашки нет, в настройках — «не задан»", async () => {
  api();
  const { container } = open();
  await screen.findByRole("heading", { name: "dev-1", level: 1 });
  expect(container.querySelector("[data-level]")).toBeNull();
  expect(screen.getByText("не задан")).toBeTruthy();
});

test("нет классов agent и agent-*", async () => {
  api();
  const { container } = open();
  await screen.findByRole("heading", { name: "dev-1", level: 1 });
  const bad = Array.from(container.querySelectorAll("[class]")).filter((el) =>
    Array.from(el.classList).some((c) => c === "agent" || c.startsWith("agent-")),
  );
  expect(bad).toHaveLength(0);
});

test("«Удалить» с подтверждением на странице агента переводит его в архив и показывает плашку", async () => {
  const archived = agent({ archived_at: "2026-12-01 11:30:00" });
  let isArchived = false;
  const { calls } = api(agent(), {
    "GET /api/agents/3": () => json(isArchived ? archived : agent()),
    "DELETE /api/agents/3": () => {
      isArchived = true;
      return json(archived);
    },
  });
  const user = userEvent.setup();
  open();
  await user.click(await screen.findByRole("button", { name: "Удалить" }));
  expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getByText(/Агент больше не будет брать задачи\. Запуски, рейтинг и расход сохранятся; вернуть можно из «Архива»/)).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Удалить" }));
  const banner = await screen.findByText(/В архиве с/);
  expect(banner.closest("[data-slot=archive-banner]")?.textContent).toContain("01.12.2026");
  expect(screen.getByRole("button", { name: "Вернуть" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Удалить" })).toBeNull();
  expect(toast.success).toHaveBeenCalledWith("Агент убран в архив", { description: "dev-1" });
});

test("страница архивного агента: сверху плашка «В архиве с …» и «Вернуть», возврат активирует агента", async () => {
  const archived = agent({ archived_at: "2026-12-01 11:30:00" });
  let isArchived = true;
  const { calls } = api(archived, {
    "GET /api/agents/3": () => json(isArchived ? archived : agent()),
    "POST /api/agents/3/restore": () => {
      isArchived = false;
      return json(agent());
    },
  });
  const user = userEvent.setup();
  open();
  expect(await screen.findByText(/В архиве с/)).toBeTruthy();
  expect(screen.getByText("01.12.2026")).toBeTruthy();
  expect(await screen.findByRole("table", { name: "По дням" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Удалить" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Вернуть" }));
  await waitFor(() => expect(screen.queryByText(/В архиве с/)).toBeNull());
  expect(calls.filter((c) => c.method === "POST" && c.url === "/api/agents/3/restore")).toHaveLength(1);
  expect(toast.success).toHaveBeenCalledWith("Агент возвращён", { description: "dev-1" });
  expect(screen.getByRole("button", { name: "Удалить" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Изменить" })).toBeTruthy();
});

test("удаление на странице агента: 409 «занят задачей» показан в окне подтверждения", async () => {
  api(agent(), {
    "DELETE /api/agents/3": () =>
      json({ error: "conflict", message: "Агент dev-1 выполняет задачу: сначала дождитесь или остановите" }, 409),
  });
  const user = userEvent.setup();
  open();
  await user.click(await screen.findByRole("button", { name: "Удалить" }));
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: "Удалить" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain(
    "Агент dev-1 выполняет задачу: сначала дождитесь или остановите",
  );
});

test("возврат на странице архивного агента: ошибка 409 показана в плашке", async () => {
  api(agent({ archived_at: "2026-12-01 11:30:00" }), {
    "POST /api/agents/3/restore": () => json({ error: "conflict", message: "Имя занято другим агентом" }, 409),
  });
  const user = userEvent.setup();
  open();
  await user.click(await screen.findByRole("button", { name: "Вернуть" }));
  const banner = document.querySelector("[data-slot=archive-banner]") as HTMLElement;
  expect((await within(banner).findByRole("alert")).textContent).toContain("Имя занято другим агентом");
});
