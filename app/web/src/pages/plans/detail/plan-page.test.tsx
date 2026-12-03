import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { connectEvents } from "../../../events.ts";
import { FakeSocket, json, mockApi, renderAt } from "../../../test/helpers.tsx";
import { plan, planDetail, project, run } from "../../../test/fixtures.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const BASE = { "GET /api/health": HEALTH, "GET /api/projects": [project({ id: 1 })] };
const PLAN = "/api/projects/1/plans/5";
const URL = "/p/1/plans/5";
const LOG = (id: number) => `GET /api/projects/1/runs/${id}/log`;
const text = (body: string) => () => new Response(body, { status: 200, headers: { "Content-Type": "text/plain" } });

let closeEvents: (() => void) | null = null;

beforeEach(() => {
  FakeSocket.reset();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  closeEvents?.();
  closeEvents = null;
  vi.unstubAllGlobals();
});

const live = () => run({ id: 9, task_id: null, role: "lead" });
const done = () => run({ id: 9, task_id: null, role: "lead", finished: "2026-11-20 10:05:00", status: "ok", exit_code: 0, seconds: 300 });

test("идущий план: лог запрошен, «Остановить» шлёт stop после подтверждения", async () => {
  const api = mockApi({
    ...BASE,
    [`GET ${PLAN}`]: planDetail({ status: "running", run: live(), summary: "" }),
    [LOG(9)]: text("2026-11-20 10:00:00 start lead dev-1\n"),
    [`POST ${PLAN}/stop`]: plan({ status: "stopped" }),
  });
  renderAt(URL);
  expect(await screen.findByText("Идёт планирование")).toBeTruthy();
  await waitFor(() => expect(api.calls.some((c) => c.url === "/api/projects/1/runs/9/log")).toBe(true));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Остановить" }));
  expect(api.calls.some((c) => c.url.endsWith("/stop"))).toBe(false);
  const dlg = await screen.findByRole("alertdialog");
  await user.click(within(dlg).getByRole("button", { name: "Остановить" }));
  await waitFor(() => expect(api.calls.some((c) => c.method === "POST" && c.url === `${PLAN}/stop`)).toBe(true));
});

test("событие plan.changed переводит страницу в готовое состояние", async () => {
  let detail = planDetail({ status: "running", run: live(), summary: "" });
  mockApi({
    ...BASE,
    [`GET ${PLAN}`]: () => json(detail),
    [LOG(9)]: text(""),
  });
  const { client } = renderAt(URL);
  closeEvents = connectEvents(client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  FakeSocket.last().open();
  expect(await screen.findByText("Идёт планирование")).toBeTruthy();
  detail = planDetail({ status: "ready", run: done(), summary: "Готово: две задачи" });
  act(() => FakeSocket.last().emit({ type: "plan.changed", project_id: 1, plan: plan({ status: "ready" }) }));
  expect(await screen.findByText("Итог lead")).toBeTruthy();
  expect(screen.getByText("Готово: две задачи")).toBeTruthy();
  expect(screen.queryByText("Идёт планирование")).toBeNull();
});

test("готовый план: итог, вопросы и файлы с ошибками", async () => {
  mockApi({
    ...BASE,
    [`GET ${PLAN}`]: planDetail({
      status: "ready",
      run: done(),
      summary: "Итог работы",
      questions: "Какой формат нужен?",
      file_errors: [{ file: "a.md", text: "нет заголовка" }],
    }),
    [LOG(9)]: text(""),
  });
  renderAt(URL);
  expect(await screen.findByText("Итог работы")).toBeTruthy();
  expect(screen.getByText("Вопросы владельцу")).toBeTruthy();
  expect(screen.getByText("Какой формат нужен?")).toBeTruthy();
  expect(screen.getByText("Файлы с ошибками")).toBeTruthy();
  expect(screen.getByText("a.md")).toBeTruthy();
  expect(screen.getByText(/нет заголовка/)).toBeTruthy();
});

test("время задач плана: оценка и факт по готовым; без оценок строки нет", async () => {
  mockApi({
    ...BASE,
    [`GET ${PLAN}`]: planDetail({ status: "approved", run: done(), estimate_sum_min: 45, actual_sum_min: 62 }),
    [LOG(9)]: text(""),
  });
  renderAt(URL);
  const line = await waitFor(() => {
    const el = document.querySelector("[data-part=plan-time]");
    expect(el).not.toBeNull();
    return el!;
  });
  expect(line.textContent).toBe("Время задач: оценка 45 мин · факт 62 мин (по готовым задачам)");
  cleanup();

  mockApi({ ...BASE, [`GET ${PLAN}`]: planDetail({ status: "ready", run: done(), summary: "Итог работы" }), [LOG(9)]: text("") });
  renderAt(URL);
  await screen.findByText("Итог работы");
  expect(document.querySelector("[data-part=plan-time]")).toBeNull();
});

test("без вопросов блока нет; пустой итог — приглушённая строка", async () => {
  mockApi({
    ...BASE,
    [`GET ${PLAN}`]: planDetail({ status: "ready", run: done(), summary: "", questions: "" }),
    [LOG(9)]: text(""),
  });
  renderAt(URL);
  expect(await screen.findByText("lead не оставил итога")).toBeTruthy();
  expect(screen.queryByText("Вопросы владельцу")).toBeNull();
  expect(screen.queryByText("Файлы с ошибками")).toBeNull();
});

test("упавший план: причина, «Убрать план» шлёт discard и ведёт к списку", async () => {
  const api = mockApi({
    ...BASE,
    [`GET ${PLAN}`]: planDetail({ status: "failed", run: done(), error: "lead упал: нет ключа" }),
    [LOG(9)]: text(""),
    [`POST ${PLAN}/discard`]: { plan: plan({ status: "discarded" }), deleted: [] },
    "GET /api/ideas": [],
  });
  const { router } = renderAt(URL);
  expect(await screen.findByText("lead упал: нет ключа")).toBeTruthy();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Убрать план" }));
  const dlg = await screen.findByRole("alertdialog");
  await user.click(within(dlg).getByRole("button", { name: "Убрать план" }));
  await waitFor(() => expect(api.calls.some((c) => c.method === "POST" && c.url === `${PLAN}/discard`)).toBe(true));
  await waitFor(() => expect(router.state.location.pathname + router.state.location.search).toBe("/p/1"));
});

test("план со всеми влитыми задачами — «готово», а не «утверждён»", async () => {
  mockApi({
    ...BASE,
    [`GET ${PLAN}`]: planDetail({ status: "approved", done: true, run: done(), summary: "Итог" }),
    [LOG(9)]: text(""),
  });
  const first = renderAt(URL);
  await screen.findByText("Итог");
  const header = document.querySelector<HTMLElement>("[data-slot=page-header]")!;
  expect(within(header).getByText("готово").getAttribute("data-status")).toBe("done");
  expect(within(header).queryByText("утверждён")).toBeNull();
  expect(screen.getByText("Все задачи плана влиты. От вас ничего не нужно.")).toBeTruthy();
  expect(screen.queryByText(/Задачи уже на доске/)).toBeNull();
  first.unmount();
  cleanup();

  // утверждён, но не всё влито — по-прежнему «утверждён»
  mockApi({ ...BASE, [`GET ${PLAN}`]: planDetail({ status: "approved", run: done(), summary: "Итог" }), [LOG(9)]: text("") });
  renderAt(URL);
  await screen.findByText("Итог");
  expect(within(document.querySelector<HTMLElement>("[data-slot=page-header]")!).getByText("утверждён")).toBeTruthy();
});

test("полоса шагов: у утверждённого плана отмечен четвёртый, у готового — третий", async () => {
  mockApi({
    ...BASE,
    [`GET ${PLAN}`]: planDetail({ status: "approved", run: done(), summary: "Итог" }),
    [LOG(9)]: text(""),
  });
  const first = renderAt(URL);
  await screen.findByText("Итог");
  const steps = screen.getByRole("list", { name: "Шаги плана" });
  const current = steps.querySelectorAll("[aria-current='step']");
  expect(current).toHaveLength(1);
  expect(current[0]!.getAttribute("data-step")).toBe("4");
  expect(screen.getByText(/Задачи уже на доске/)).toBeTruthy();
  first.unmount();
  cleanup();

  mockApi({
    ...BASE,
    [`GET ${PLAN}`]: planDetail({ status: "ready", run: done(), summary: "Итог" }),
    [LOG(9)]: text(""),
  });
  renderAt(URL);
  await screen.findByText("Итог");
  const ready = screen.getByRole("list", { name: "Шаги плана" }).querySelector("[aria-current='step']");
  expect(ready?.getAttribute("data-step")).toBe("3");
  expect(screen.getByText(/Проверьте их и утвердите/)).toBeTruthy();
});

const LONG_GOAL =
  "Сделать систему учёта.\n1. Первая часть — описать модель данных, миграции для всех таблиц и связи между ними, включая историю изменений.\n2. Вторая часть — REST API для чтения и записи.\n3. Третья часть — страницы сайта.\n4. Четвёртая часть — тесты.";

test("длинная цель свёрнута: кнопка раскрывает её и отражает aria-expanded", async () => {
  mockApi({
    ...BASE,
    [`GET ${PLAN}`]: planDetail({ status: "ready", run: done(), summary: "Итог", goal: LONG_GOAL }),
    [LOG(9)]: text(""),
  });
  renderAt(URL);
  await screen.findByText("Итог");
  const toggle = screen.getByRole("button", { name: "Показать цель полностью" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.getAttribute("aria-controls")).toBe("plan-goal");
  const user = userEvent.setup();
  await user.click(toggle);
  const open = screen.getByRole("button", { name: "Свернуть цель" });
  expect(open.getAttribute("aria-expanded")).toBe("true");
  await user.click(open);
  expect(screen.getByRole("button", { name: "Показать цель полностью" }).getAttribute("aria-expanded")).toBe("false");
});

test("короткая цель без кнопки раскрытия", async () => {
  mockApi({
    ...BASE,
    [`GET ${PLAN}`]: planDetail({ status: "ready", run: done(), summary: "Итог", goal: "Сделать X", title: "Икс" }),
    [LOG(9)]: text(""),
  });
  renderAt(URL);
  await screen.findByText("Итог");
  expect(screen.queryByRole("button", { name: "Показать цель полностью" })).toBeNull();
  expect(screen.getByText("Сделать X")).toBeTruthy();
});

test("заголовок страницы — название плана; без названия — первая строка цели", async () => {
  mockApi({
    ...BASE,
    [`GET ${PLAN}`]: planDetail({ status: "ready", run: done(), summary: "Итог", title: "Приёмка глазами" }),
    [LOG(9)]: text(""),
  });
  const first = renderAt(URL);
  expect(await screen.findByRole("heading", { level: 1, name: "Приёмка глазами" })).toBeTruthy();
  expect(document.title).toMatch(/^Приёмка глазами — /);
  first.unmount();
  cleanup();

  mockApi({
    ...BASE,
    [`GET ${PLAN}`]: planDetail({ status: "ready", run: done(), summary: "Итог", goal: LONG_GOAL }),
    [LOG(9)]: text(""),
  });
  renderAt(URL);
  expect(await screen.findByRole("heading", { level: 1, name: "Сделать систему учёта." })).toBeTruthy();
});

test("карандаш: окно с текущим названием, сохранение шлёт PATCH и меняет заголовок", async () => {
  let detail = planDetail({ status: "approved", run: done(), summary: "Итог", title: "Старое имя" });
  const api = mockApi({
    ...BASE,
    [`GET ${PLAN}`]: () => json(detail),
    [LOG(9)]: text(""),
    [`PATCH ${PLAN}`]: async (req: Request) => {
      const body = (await req.json()) as { title: string };
      detail = { ...detail, title: body.title };
      const { tasks: _t, issues: _i, ...item } = detail;
      return json(item);
    },
  });
  renderAt(URL);
  await screen.findByRole("heading", { level: 1, name: "Старое имя" });
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Переименовать план" }));
  const dlg = await screen.findByRole("dialog");
  const field = within(dlg).getByLabelText(/Название/) as HTMLInputElement;
  expect(field.value).toBe("Старое имя");
  expect(field.maxLength).toBe(60);
  await user.clear(field);
  await user.click(within(dlg).getByRole("button", { name: "Сохранить" }));
  expect(await within(dlg).findByText("Напишите название")).toBeTruthy();
  expect(api.calls.some((c) => c.method === "PATCH")).toBe(false);
  await user.type(field, "  Запуск дня  ");
  await user.click(within(dlg).getByRole("button", { name: "Сохранить" }));
  expect(await screen.findByRole("heading", { level: 1, name: "Запуск дня" })).toBeTruthy();
  expect(api.calls.find((c) => c.method === "PATCH")).toMatchObject({ url: PLAN, body: { title: "Запуск дня" } });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("переименование не удалось: ошибка в окне, название прежнее", async () => {
  mockApi({
    ...BASE,
    [`GET ${PLAN}`]: planDetail({ status: "approved", run: done(), summary: "Итог", title: "Старое имя" }),
    [LOG(9)]: text(""),
    [`PATCH ${PLAN}`]: () => json({ error: "boom", message: "не сохранилось" }, 500),
  });
  renderAt(URL);
  await screen.findByRole("heading", { level: 1, name: "Старое имя" });
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Переименовать план" }));
  const dlg = await screen.findByRole("dialog");
  await user.clear(within(dlg).getByLabelText(/Название/));
  await user.type(within(dlg).getByLabelText(/Название/), "Новое");
  await user.click(within(dlg).getByRole("button", { name: "Сохранить" }));
  expect(await within(dlg).findByText("не сохранилось")).toBeTruthy();
  expect(screen.getByRole("heading", { level: 1, name: "Старое имя", hidden: true })).toBeTruthy();
});

test("нумерованные части цели выводятся списком", async () => {
  mockApi({
    ...BASE,
    [`GET ${PLAN}`]: planDetail({ status: "ready", run: done(), summary: "Итог", goal: LONG_GOAL }),
    [LOG(9)]: text(""),
  });
  renderAt(URL);
  await screen.findByText("Итог");
  const goal = document.querySelector("[data-part='goal']") as HTMLElement;
  const items = within(goal).getAllByRole("listitem");
  expect(items).toHaveLength(4);
  expect(items[0]!.textContent).toMatch(/^Первая часть/);
  expect(within(goal).getByText("Сделать систему учёта.")).toBeTruthy();
});

test("«Что сейчас» стоит под шагами, до цели; у ждущего утверждения — переход к задачам", async () => {
  mockApi({
    ...BASE,
    [`GET ${PLAN}`]: planDetail({ status: "ready", run: done(), summary: "Итог", goal: LONG_GOAL }),
    [LOG(9)]: text(""),
  });
  renderAt(URL);
  await screen.findByText("Итог");
  const now = document.querySelector("[data-part='now']") as HTMLElement;
  const goal = document.querySelector("[data-part='goal']") as HTMLElement;
  const meta = document.querySelector("[data-part='meta']") as HTMLElement;
  const steps = screen.getByRole("list", { name: "Шаги плана" });
  expect(within(now).getByRole("heading", { name: "Что сейчас" })).toBeTruthy();
  expect(within(now).getByText(/Проверьте их и утвердите/)).toBeTruthy();
  const action = within(now).getByRole("link", { name: "Проверить и утвердить" });
  expect(action.getAttribute("href")).toBe("#plan-tasks");
  expect(document.getElementById("plan-tasks")).toBeTruthy();
  // порядок: шаги → «Что сейчас» → мелкая строка метаданных → цель → задачи
  expect(steps.compareDocumentPosition(now) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(now.compareDocumentPosition(meta) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(meta.compareDocumentPosition(goal) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(goal.compareDocumentPosition(document.getElementById("plan-tasks")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(meta.className).toContain("text-xs");
});

test("«Что сейчас» у утверждённого плана ведёт на доску", async () => {
  mockApi({
    ...BASE,
    [`GET ${PLAN}`]: planDetail({ status: "approved", run: done(), summary: "Итог" }),
    [LOG(9)]: text(""),
  });
  renderAt(URL);
  await screen.findByText("Итог");
  const now = document.querySelector("[data-part='now']") as HTMLElement;
  expect(within(now).getByRole("link", { name: "Открыть задачи на доске" }).getAttribute("href")).toBe("/p/1");
});

test("ширина плана: строка сервиса «параллельно: до N задач» и предупреждения о пересечении файлов", async () => {
  mockApi({
    ...BASE,
    [`GET ${PLAN}`]: planDetail({
      status: "approved",
      run: done(),
      summary: "Итог",
      parallelism: { width: 3, levels: 2, text: "параллельно: до 3 задач, уровней: 2" },
      issues: [
        { kind: "scope_overlap", level: "warning", task_ids: ["SPR-1-WEB-A", "SPR-1-WEB-B"], text: "пересекаются по scope: app/web/src/api.ts" },
        { kind: "no_criteria", level: "warning", task_ids: ["SPR-1-WEB-A"], text: "нет критериев" },
      ],
    }),
    [LOG(9)]: text(""),
  });
  renderAt(URL);
  await screen.findByText("Итог");
  const width = document.querySelector<HTMLElement>("[data-part=plan-width]")!;
  expect(within(width).getByText("параллельно: до 3 задач, уровней: 2")).toBeTruthy();
  // пересечения — один раз, в «Проверках плана» рядом, а не дублем в строке ширины
  expect(width.querySelector("[data-part=plan-width-overlap]")).toBeNull();
  const warnings = document.querySelector<HTMLElement>("[data-part=issues-warning]")!;
  expect(warnings.textContent).toContain("пересекаются по scope: app/web/src/api.ts");
  expect(warnings.textContent).toContain("SPR-1-WEB-A, SPR-1-WEB-B");
  expect(screen.getAllByText("пересекаются по scope: app/web/src/api.ts")).toHaveLength(1);
});

test("ширина плана: сервис не прислал ширину и пересечений нет — блока нет", async () => {
  mockApi({ ...BASE, [`GET ${PLAN}`]: planDetail({ status: "approved", run: done(), summary: "Итог", issues: [] }), [LOG(9)]: text("") });
  renderAt(URL);
  await screen.findByText("Итог");
  expect(document.querySelector("[data-part=plan-width]")).toBeNull();
});

test("план не найден (404): понятное состояние со ссылкой на список", async () => {
  mockApi({
    ...BASE,
    [`GET ${PLAN}`]: () => json({ error: "not_found", message: "план не найден" }, 404),
  });
  renderAt(URL);
  const link = await screen.findByRole("link", { name: "К списку планов" });
  expect(link.getAttribute("href")).toBe("/ideas?project=1");
});
