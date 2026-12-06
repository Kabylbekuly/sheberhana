import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { connectEvents } from "../../events.ts";
import { FakeSocket, json, mockApi, newClient, renderAt } from "../../test/helpers.tsx";
import { agent, engineInfo, project, run, task } from "../../test/fixtures.ts";
import { toast } from "sonner";
import { optionLabels, pickOption } from "../../test/select.ts";

vi.mock("sonner", async (orig) => ({ ...(await orig<typeof import("sonner")>()), toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const HEAVY = "Полный прогон тестов тяжёлый — больше двух исполнителей могут перегрузить компьютер";

beforeEach(() => {
  localStorage.clear();
  FakeSocket.reset();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.info).mockClear();
  vi.mocked(toast.error).mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const runner = (over: Record<string, unknown> = {}) => ({
  project_id: 1,
  name: "dev-1",
  task_id: null,
  alive: true,
  idle: true,
  ...over,
});

type T = ReturnType<typeof task>;

/** Список задач с учётом ?status=…, как у сервиса. */
const tasksOf = (get: () => T[]) => (req: Request) => {
  const st = new URL(req.url).searchParams.get("status");
  const all = get();
  return json(st ? all.filter((t) => st.split(",").includes(t.status)) : all);
};

const FIVE = [
  task({ id: "SPR-1-WEB-A", area: "WEB" }),
  task({ id: "SPR-1-WEB-B", area: "WEB" }),
  task({ id: "SPR-1-API-C", area: "API" }),
  task({ id: "SPR-1-API-D", area: "API" }),
  task({ id: "SPR-1-DOC-E", area: "DOC" }),
];

function api(over: Record<string, unknown> = {}, tasks: T[] = FIVE) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project()],
    "GET /api/projects/1": project(),
    "GET /api/projects/1/tasks": tasksOf(() => tasks),
    "GET /api/projects/1/runners": [],
    "GET /api/projects/1/runs": [],
    "GET /api/engines": [engineInfo(), engineInfo({ name: "codex" })],
    "GET /api/agents": [],
    "GET /api/checks": { running: 0, waiting: 0, full: { running: 0, waiting: 0, limit: 2 }, fast: { running: 0, waiting: 0, limit: 5 } },
    ...over,
  });
}

const open = (client = newClient()) => renderAt("/p/1/agents", { client });
const startButton = () => screen.getByRole("button", { name: "Запустить" });

test("заголовок страницы и вкладки — «Исполнители»", async () => {
  api();
  open();
  expect(await screen.findByRole("heading", { level: 1, name: "Исполнители" })).toBeTruthy();
  await waitFor(() => expect(document.title).toBe(`Исполнители — ${project().name} — SHEBERHANA`));
});

test("никто не работает: одна строка и число новых задач", async () => {
  api();
  open();
  expect(await screen.findByText(/Никто не работает — на доске 5 новых задач/)).toBeTruthy();
});

test("исполнители по умолчанию: тот же запрос, что и прежняя форма", async () => {
  const { calls } = api({ "POST /api/projects/1/runners": { started: ["dev-1", "dev-2"] } });
  open();
  const user = userEvent.setup();
  await screen.findByText(/подходит задач: 5/);
  const count = screen.getByLabelText("Сколько");
  await user.clear(count);
  await user.type(count, "2");
  await user.click(screen.getByRole("button", { name: "Дополнительно" }));
  await user.type(screen.getByLabelText("Потолок, $"), "0.5");
  await user.type(screen.getByLabelText("Потолок, токены"), "100000");
  await user.click(startButton());
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Запущены: dev-1, dev-2", undefined));
  const post = calls.find((c) => c.method === "POST" && c.url === "/api/projects/1/runners");
  expect(post?.body).toEqual({ count: 2, budget_usd: 0.5, budget_tokens: 100000 });
});

test("исполнители: область, движок и auto_merge отправляются, когда заданы", async () => {
  const { calls } = api({ "POST /api/projects/1/runners": { started: ["WEB-1"] } });
  open();
  const user = userEvent.setup();
  await screen.findByText(/подходит задач: 5/);
  await pickOption(user, screen.getByLabelText("Область"), "WEB");
  await pickOption(user, screen.getByLabelText("Движок"), "codex");
  await user.click(screen.getByRole("button", { name: "Дополнительно" }));
  await user.click(screen.getByLabelText("Вливать сразу после закрытия"));
  await user.click(startButton());
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Запущены: WEB-1", undefined));
  const post = calls.find((c) => c.method === "POST" && c.url === "/api/projects/1/runners");
  expect(post?.body).toEqual({ count: 1, area: "WEB", engine: "codex", auto_merge: true });
});

test("пять новых задач, две WEB: область WEB — «подходит задач: 2», области из задач", async () => {
  api();
  open();
  const user = userEvent.setup();
  await screen.findByText("подходит задач: 5");
  const select = screen.getByLabelText("Область");
  expect(await optionLabels(user, select)).toEqual(["Все новые", "API", "DOC", "WEB"]);
  await pickOption(user, select, "WEB");
  expect(screen.getByText("подходит задач: 2")).toBeTruthy();
});

test("итог одной фразой", async () => {
  api({}, [task({ id: "SPR-1-WEB-A", area: "WEB" }), task({ id: "SPR-1-WEB-B", area: "WEB" })]);
  open();
  const user = userEvent.setup();
  await screen.findByText("подходит задач: 2");
  const count = screen.getByLabelText("Сколько");
  await user.clear(count);
  await user.type(count, "2");
  await pickOption(user, screen.getByLabelText("Область"), "WEB");
  await user.click(screen.getByRole("button", { name: "Дополнительно" }));
  await user.type(screen.getByLabelText("Потолок, $"), "10");
  await user.click(screen.getByLabelText("Вливать сразу после закрытия"));
  expect(screen.getByText("Запустить 2 исполнителей Claude на 2 новые задачи области WEB, потолок $10, вливать сразу")).toBeTruthy();
});

test("ноль новых задач: кнопка неактивна, причина и ссылка на доску", async () => {
  api({}, [task({ id: "SPR-1-WEB-D", status: "draft" })]);
  open();
  await screen.findByText("подходит задач: 0");
  expect((startButton() as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText("нет подходящих задач")).toBeTruthy();
  expect(screen.getByText(/Новых задач нет — переведите черновики в «Новые»/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Открыть доску" }).getAttribute("href")).toBe("/p/1");
});

test("предупреждение: 3 исполнителя — есть, 2 — нет", async () => {
  api();
  open();
  const user = userEvent.setup();
  await screen.findByText(/подходит задач/);
  const count = screen.getByLabelText("Сколько");
  await user.clear(count);
  await user.type(count, "2");
  expect(screen.queryByText(HEAVY)).toBeNull();
  await user.clear(count);
  await user.type(count, "3");
  expect(screen.getByText(HEAVY)).toBeTruthy();
});

test("движки из сервиса: не установленный неактивен с причиной", async () => {
  api({
    "GET /api/engines": [engineInfo(), engineInfo({ name: "codex" }), engineInfo({ name: "antigravity", installed: false, message: "не найден в PATH" })],
  });
  open();
  const user = userEvent.setup();
  const engine = await screen.findByLabelText("Движок");
  await waitFor(async () => {
    if (engine.getAttribute("aria-expanded") !== "true") await user.click(engine);
    expect(screen.getByRole("option", { name: /antigravity/ })).toBeTruthy();
  });
  const agy = screen.getByRole("option", { name: /antigravity/ });
  expect(agy.getAttribute("aria-disabled")).toBe("true");
  expect(agy.textContent).toContain("не найден в PATH");
  expect(screen.getByRole("option", { name: "codex" }).getAttribute("aria-disabled")).not.toBe("true");
  await user.keyboard("{Escape}");
});

const AGENTS = [
  agent({ id: 3, name: "ann", role: "worker", level: "middle", engine: "claude", model: "sonnet", budget_usd: 5 }),
  agent({ id: 4, name: "bob", role: "reviewer" }),
  agent({ id: 5, name: "boss", role: "lead" }),
];

test("агент: тело startAgent, итог и warning", async () => {
  const { calls } = api({
    "GET /api/agents": AGENTS,
    "POST /api/projects/1/runners/agent": { started: ["ann"], warning: "осторожно" },
  });
  open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("radio", { name: /ann/ }));
  await screen.findByText(/подходит задач/);
  await pickOption(user, screen.getByLabelText("Область"), "WEB");
  await user.click(screen.getByRole("button", { name: "Дополнительно" }));
  await user.click(screen.getByLabelText("Вливать сразу после закрытия"));
  await user.click(startButton());
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Запущен: ann", undefined));
  expect(toast.info).toHaveBeenCalledWith("осторожно");
  const post = calls.find((c) => c.method === "POST" && c.url === "/api/projects/1/runners/agent");
  expect(post?.body).toEqual({ agent_id: 3, area: "WEB", auto_merge: true });
});

test("агент: строка с уровнем, моделью и потолком; lead и проверка — в «Недоступны» с причиной", async () => {
  api({ "GET /api/agents": AGENTS });
  open();
  expect(((await screen.findByRole("radio", { name: "ann" })) as HTMLInputElement).disabled).toBe(false);
  expect(screen.queryByRole("radio", { name: "boss" })).toBeNull();
  expect(screen.queryByRole("radio", { name: "bob" })).toBeNull();
  const group = screen.getByRole("radiogroup", { name: "Кто работает" });
  expect(within(group).getAllByRole("radio").map((r) => r.getAttribute("aria-label"))).toEqual(["Исполнители по умолчанию", "ann"]);
  const un = document.querySelector("[data-slot=unavailable]") as HTMLElement;
  expect(un.querySelector("summary")?.textContent).toBe("Недоступны: 2 — проверка в проекте выключена; lead не запускается");
  expect(within(un).getByText("boss — lead не запускается")).toBeTruthy();
  expect(within(un).getByText("bob — проверка в проекте выключена")).toBeTruthy();
  expect(within(un).queryByText(/boss/)?.className).not.toContain("destructive");
  expect(screen.getByText("мидл")).toBeTruthy();
  expect(screen.getByText(/· sonnet/)).toBeTruthy();
  expect(screen.getByText("потолок $5")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Создать агента" }).getAttribute("href")).toBe("/agents/new");
});

test("исполнители по умолчанию: «Сколько» и «Движок» только пока строка выбрана", async () => {
  api({ "GET /api/agents": AGENTS });
  open();
  const user = userEvent.setup();
  expect(await screen.findByLabelText("Сколько")).toBeTruthy();
  await user.click(await screen.findByRole("radio", { name: "ann" }));
  expect(screen.queryByLabelText("Сколько")).toBeNull();
  expect(screen.queryByLabelText("Движок")).toBeNull();
});

test("больше шести агентов: фильтр по роли и уровню", async () => {
  const many = Array.from({ length: 7 }, (_, i) =>
    agent({ id: 10 + i, name: `w${i}`, role: "worker", level: i < 2 ? "senior" : "junior" }),
  );
  api({ "GET /api/agents": many });
  open();
  const user = userEvent.setup();
  await screen.findByRole("radio", { name: "w0" });
  expect(screen.getByLabelText("Роль")).toBeTruthy();
  await pickOption(user, screen.getByLabelText("Уровень"), "senior");
  expect(screen.getAllByRole("radio").map((r) => r.getAttribute("aria-label"))).toEqual(["Исполнители по умолчанию", "w0", "w1"]);
});

test("шесть агентов: фильтра нет", async () => {
  api({ "GET /api/agents": Array.from({ length: 6 }, (_, i) => agent({ id: 10 + i, name: `w${i}`, role: "worker" })) });
  open();
  await screen.findByRole("radio", { name: "w0" });
  expect(screen.queryByLabelText("Роль")).toBeNull();
});

test("ноль новых задач: итог «Запускать нечего — новых задач нет», кнопка неактивна", async () => {
  api({}, []);
  open();
  expect(await screen.findByText("Запускать нечего — новых задач нет")).toBeTruthy();
  expect((startButton() as HTMLButtonElement).disabled).toBe(true);
});

test("агентов нет: ссылка «Добавить агентов»", async () => {
  api();
  open();
  expect((await screen.findByRole("link", { name: "Добавить агентов" })).getAttribute("href")).toBe("/agents");
});

test("агент: проверяющий доступен при включённой проверке", async () => {
  api({ "GET /api/agents": AGENTS, "GET /api/projects/1": project({ review: true }) });
  open();
  expect(((await screen.findByRole("radio", { name: "bob" })) as HTMLInputElement).disabled).toBe(false);
});

test("агент: 409 от сервиса показан в блоке запуска", async () => {
  api({
    "GET /api/agents": AGENTS,
    "POST /api/projects/1/runners/agent": () => json({ error: "conflict", message: "агент уже работает" }, 409),
  });
  open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("radio", { name: /ann/ }));
  await user.click(startButton());
  expect((await screen.findByRole("alert")).textContent).toContain("агент уже работает");
});

test("запуск: warning показан", async () => {
  api({ "POST /api/projects/1/runners": { started: ["dev-1"], warning: "свою работу исполнитель не проверяет" } });
  open();
  const user = userEvent.setup();
  await screen.findByText(/подходит задач/);
  await user.click(startButton());
  await waitFor(() => expect(toast.info).toHaveBeenCalledWith("свою работу исполнитель не проверяет"));
});

test("запуск: 400 — текст сервиса", async () => {
  api({ "POST /api/projects/1/runners": () => json({ error: "bad_request", message: "count: слишком много" }, 400) });
  open();
  const user = userEvent.setup();
  await screen.findByText(/подходит задач/);
  await user.click(startButton());
  expect((await screen.findByRole("alert")).textContent).toContain("count: слишком много");
});

test("запуск: неверный потолок — ошибка до запроса", async () => {
  const { calls } = api();
  open();
  const user = userEvent.setup();
  await screen.findByText(/подходит задач/);
  await user.click(screen.getByRole("button", { name: "Дополнительно" }));
  await user.type(screen.getByLabelText("Потолок, $"), "0");
  await user.click(startButton());
  expect((await screen.findByRole("alert")).textContent).toContain("больше нуля");
  expect(calls.some((c) => c.method === "POST")).toBe(false);
});

test("запуск: никто не запущен — нейтральное уведомление", async () => {
  api({ "POST /api/projects/1/runners": { started: [] } });
  open();
  const user = userEvent.setup();
  await screen.findByText(/подходит задач/);
  await user.click(startButton());
  await waitFor(() => expect(toast.info).toHaveBeenCalledWith("Никто не запущен"));
});

test("после запуска карточка появляется без перезагрузки", async () => {
  let list: ReturnType<typeof runner>[] = [];
  api({
    "GET /api/projects/1/runners": () => json(list),
    "POST /api/projects/1/runners": () => {
      list = [runner({ name: "dev-1", task_id: "SPR-1-WEB-A", idle: false })];
      return json({ started: ["dev-1"] });
    },
  });
  open();
  const user = userEvent.setup();
  await screen.findByText(/Никто не работает/);
  await user.click(startButton());
  expect(await screen.findByRole("link", { name: "SPR-1-WEB-A" })).toBeTruthy();
  expect(screen.queryByText(/Никто не работает/)).toBeNull();
});

test("карточка: задача ссылкой, модель, время, расход, причина остановки", async () => {
  const since = new Date(Date.now() - 5 * 60000);
  const p = (n: number) => String(n).padStart(2, "0");
  const local = `${since.getFullYear()}-${p(since.getMonth() + 1)}-${p(since.getDate())} ${p(since.getHours())}:${p(since.getMinutes())}:00`;
  api({
    "GET /api/projects/1/runners": [
      runner({ name: "dev-1", task_id: "SPR-1-WEB-ADD_X", idle: false, since: local }),
      runner({ name: "dev-2" }),
      runner({ name: "dev-3", alive: false, reason: "потолок расхода" }),
    ],
    "GET /api/projects/1/runs": [
      {
        run: run({ id: 9, agent: "dev-1", task_id: "SPR-1-WEB-ADD_X", model: "claude-sonnet-5-5" }),
        usage: { run_id: 9, status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 1.25, model: "claude-sonnet-5-5" },
      },
    ],
  });
  open();
  const link = await screen.findByRole("link", { name: "SPR-1-WEB-ADD_X" });
  expect(link.getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-ADD_X");
  expect(await screen.findByText("claude-sonnet-5-5")).toBeTruthy();
  expect(screen.getByText("$1.25")).toBeTruthy();
  expect(screen.getByText(/^[45] мин$/)).toBeTruthy();
  expect(screen.getByText("ждёт задачу")).toBeTruthy();
  expect(screen.getByText("потолок расхода")).toBeTruthy();
  expect(screen.getAllByRole("button", { name: /^Остановить dev-/ })).toHaveLength(2);
});

test("«Остановить» спрашивает подтверждение и шлёт один запрос с именем", async () => {
  const { calls } = api({
    "GET /api/projects/1/runners": [runner({ name: "dev-1" })],
    "POST /api/projects/1/runners/stop": { stopped: ["dev-1"] },
  });
  open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Остановить dev-1" }));
  expect(calls.some((c) => c.url.endsWith("/runners/stop"))).toBe(false);
  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getByText("Остановить dev-1?")).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Остановить" }));
  await waitFor(() => expect(calls.filter((c) => c.url.endsWith("/runners/stop"))).toHaveLength(1));
  expect(calls.find((c) => c.url.endsWith("/runners/stop"))?.body).toEqual({ name: "dev-1" });
});

test("«Остановить всех» — после подтверждения и без имени", async () => {
  const { calls } = api({
    "GET /api/projects/1/runners": [runner({ name: "dev-1" }), runner({ name: "dev-2" })],
    "POST /api/projects/1/runners/stop": { stopped: ["dev-1", "dev-2"] },
  });
  open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Остановить всех" }));
  expect(calls.some((c) => c.url.endsWith("/runners/stop"))).toBe(false);
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: "Остановить всех" }));
  await waitFor(() => expect(calls.find((c) => c.url.endsWith("/runners/stop"))?.body).toEqual({}));
});

test("лог открывается в боковой панели и показывает строки", async () => {
  api({
    "GET /api/projects/1/runners": [runner({ name: "dev-1" })],
    "GET /api/projects/1/runners/dev-1/log": { lines: ["строка раз", "строка два"] },
  });
  open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Лог dev-1" }));
  const panel = await screen.findByRole("dialog");
  expect(within(panel).getByText("Лог dev-1")).toBeTruthy();
  expect(await within(panel).findByText(/строка раз/)).toBeTruthy();
});

test("событие runner.state перечитывает список", async () => {
  let list = [runner({ name: "dev-1" })];
  api({ "GET /api/projects/1/runners": () => json(list) });
  const client = newClient();
  open(client);
  const close = connectEvents(client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  FakeSocket.last().open();
  await screen.findByText("dev-1");
  list = [runner({ name: "dev-1" }), runner({ name: "dev-5" })];
  FakeSocket.last().emit({ type: "runner.state", ...runner({ name: "dev-5" }) });
  expect(await screen.findByText("dev-5")).toBeTruthy();
  close();
});

test("«Обслуживание» свёрнут, когда вливать нечего", async () => {
  api();
  open();
  const toggle = await screen.findByRole("button", { name: "Обслуживание" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("Слияние")).toBeNull();
  expect(screen.queryByText("Вернуть зависшие задачи")).toBeNull();
  await userEvent.setup().click(toggle);
  expect(screen.getByText("Слияние")).toBeTruthy();
  expect(screen.getByText("Вернуть зависшие задачи")).toBeTruthy();
});

test("«Обслуживание» раскрыт и с числом, когда есть невлитые задачи", async () => {
  api({}, [task({ id: "SPR-1-WEB-A", status: "done", title: "Первая" }), task({ id: "SPR-1-WEB-B", status: "done", title: "Вторая" })]);
  open();
  const toggle = await screen.findByRole("button", { name: /Обслуживание/ });
  await waitFor(() => expect(toggle.getAttribute("aria-expanded")).toBe("true"));
  expect(within(toggle).getByText("2")).toBeTruthy();
  expect(await screen.findByText("Первая")).toBeTruthy();
});

test("reap шлёт minutes и показывает ID", async () => {
  const { calls } = api({ "POST /api/projects/1/reap": { returned: ["SPR-1-WEB-ADD_X"] } });
  open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Обслуживание" }));
  const input = await screen.findByLabelText("нет активности дольше, мин");
  expect((input as HTMLInputElement).value).toBe("60");
  await user.clear(input);
  await user.type(input, "0");
  await user.click(screen.getByRole("button", { name: "Вернуть" }));
  expect(calls.some((c) => c.url.endsWith("/reap"))).toBe(false);
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Вернуть" }));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Вернулись: SPR-1-WEB-ADD_X", undefined));
  expect(calls.find((c) => c.url.endsWith("/reap"))?.body).toEqual({ minutes: 0 });
});

test("reap: нечего возвращать", async () => {
  api({ "POST /api/projects/1/reap": { returned: [] } });
  open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Обслуживание" }));
  await user.click(await screen.findByRole("button", { name: "Вернуть" }));
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Вернуть" }));
  await waitFor(() => expect(toast.info).toHaveBeenCalledWith("Вернуть нечего"));
});

test("слияние: «Влить все» — таблица с bounced, список задач перечитан", async () => {
  let tasks = [
    task({ id: "SPR-1-WEB-A", status: "done", title: "Первая" }),
    task({ id: "SPR-1-WEB-B", status: "done", title: "Вторая" }),
    task({ id: "SPR-1-WEB-C", status: "done", title: "Влитая", merged: "abc" }),
    task({ id: "SPR-1-WEB-D", status: "new", title: "Новая" }),
  ];
  const { calls } = api({
    "GET /api/projects/1/tasks": tasksOf(() => tasks),
    "POST /api/projects/1/merge": () => {
      tasks = [];
      return json([
        { id: "SPR-1-WEB-A", result: "merged", sha: "1a2b3c4", message: "влито" },
        { id: "SPR-1-WEB-B", result: "bounced", message: "конфликт в a.ts" },
      ]);
    },
  });
  open();
  const user = userEvent.setup();
  await screen.findByText("Первая");
  expect(screen.getByText("Вторая")).toBeTruthy();
  expect(screen.queryByText("Влитая")).toBeNull();
  expect(screen.queryByText("Новая")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Влить все" }));
  expect(calls.some((c) => c.url.endsWith("/merge"))).toBe(false);
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Влить все" }));
  const table = await screen.findByRole("table", { name: "Результаты слияния" });
  expect(toast.success).toHaveBeenCalledWith("Влито: 1, вернулось: 1", undefined);
  expect(within(table).getByText("1a2b3c4")).toBeTruthy();
  expect(within(table).getByText(/вернулась в «Новые»: конфликт в a.ts/)).toBeTruthy();
  expect(calls.find((c) => c.url.endsWith("/merge"))?.body).toEqual({});
  expect(await screen.findByText("вливать нечего")).toBeTruthy();
});

test("слияние: «Влить» шлёт id задачи", async () => {
  const { calls } = api(
    { "POST /api/projects/1/merge": [{ id: "SPR-1-WEB-A", result: "merged", sha: "1a2b3c4", message: "ок" }] },
    [task({ id: "SPR-1-WEB-A", status: "done", title: "Первая" })],
  );
  open();
  const user = userEvent.setup();
  await screen.findByText("Первая");
  await user.click(screen.getByRole("button", { name: "Влить" }));
  await screen.findByRole("table", { name: "Результаты слияния" });
  expect(calls.find((c) => c.url.endsWith("/merge"))?.body).toEqual({ id: "SPR-1-WEB-A" });
});
