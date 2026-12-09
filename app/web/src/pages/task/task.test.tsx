import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { TaskDetail, TaskEvent } from "@sheberhana/shared";
import { ME, qk } from "../../api.ts";
import { json, mockApi, renderAt } from "../../test/helpers.tsx";
import { project, task } from "../../test/fixtures.ts";
import { pickOption, selectedValue } from "../../test/select.ts";

const ID = "SPR-1-WEB-ADD_X";
const URL_ = `/p/1/tasks/${ID}`;
const API = `/api/projects/1/tasks/${ID}`;
const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

// правая панель задачи скрыта: здесь проверяются действия в шапке, как без панели (панель — side/side-panel.test.tsx)
beforeEach(() => {
  localStorage.setItem("sheberhana.task-side.hidden", "1");
});

afterEach(() => {
  localStorage.clear();
  cleanup();
  vi.unstubAllGlobals();
});

function ev(id: number, time: string, who: string, text: string): TaskEvent {
  return { id, task_id: ID, time, who, text };
}

function detail(over: Partial<TaskDetail> = {}): TaskDetail {
  return {
    ...task({
      id: ID,
      status: "work",
      owner: "dev-3",
      model: "opus",
      engine: "claude",
      cost: 1.234,
      tokens: 35_000,
      returns: 1,
      check: "npm test",
      scope: ["app/web/src/a.ts", "app/web/src/b.ts"],
      depends_on: ["SPR-1-API-ADD_A", "SPR-1-API-ADD_B"],
    }),
    body: "# Цель\n\nСделать **X**.",
    events: [
      ev(2, "2026-11-20 10:05", "dev-3", "взял в работу"),
      ev(1, "2026-11-20 10:00", "lead", "создана"),
      ev(3, "2026-11-20 10:10", "lead", "ВОЗВРАЩЕНА С ПРОВЕРКИ: нет тестов"),
    ],
    ...over,
  };
}

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project()],
    [`GET ${API}`]: detail(),
    "GET /api/projects/1/tasks": [
      task({ id: "SPR-1-API-ADD_A", status: "done" }),
      task({ id: "SPR-1-API-ADD_B", status: "work" }),
    ],
    ...over,
  });
}

test("поля и тело: заголовок Markdown, статус, scope, check, ссылки", async () => {
  api();
  renderAt(URL_);
  expect(await screen.findByRole("heading", { level: 2, name: "Цель" })).toBeTruthy();
  // «# Цель» описания — h2: единственный h1 на странице — название задачи
  expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual(["Сделать X"]);
  // вкладка браузера — тот же заголовок; путь: проект › Доска
  await waitFor(() => expect(document.title).toBe(`Сделать X — ${project().name} — SHEBERHANA`));
  const path = screen.getByRole("navigation", { name: "Путь" });
  expect([...path.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
    [project().name, "/p/1/overview"],
    ["Доска", "/p/1"],
  ]);
  // сводка под названием: статус, ID, исполнитель, цена
  const s = within(screen.getByRole("region", { name: "Сводка" }));
  expect(s.getByText("В работе")).toBeTruthy();
  expect(s.getByText(ID)).toBeTruthy();
  expect(s.getByText("dev-3")).toBeTruthy();
  expect(s.getByText("$1.23")).toBeTruthy();
  const fields = screen.getByRole("region", { name: "Поля задачи" });
  const f = within(fields);
  // то, что уже есть в шапке и сводке, в свойствах не повторяется
  for (const label of ["ID", "Заголовок", "Статус", "Исполнитель"]) expect(f.queryByText(label)).toBeNull();
  expect(f.getByText("Приоритет").nextElementSibling?.textContent).toBe("P2");
  expect(f.getByText("opus")).toBeTruthy();
  expect(f.getByText("$1.23 · 35 тыс. ток.")).toBeTruthy();
  expect(f.getByText("app/web/src/b.ts")).toBeTruthy();
  // «Изменить» и «Файл задачи» — в заголовке страницы
  const header = screen.getByRole("heading", { level: 1, name: "Сделать X" }).closest("header")!;
  const h = within(header);
  expect(h.getByRole("link", { name: "Изменить" }).getAttribute("href")).toBe(`${URL_}/edit`);
  const file = h.getByRole("link", { name: "Файл задачи" });
  expect(file.getAttribute("href")).toBe(`${API}/file`);
  expect(file.getAttribute("target")).toBe("_blank");
  expect(h.getByRole("link", { name: "Доска" }).getAttribute("href")).toBe("/p/1");
});

test("свойства: русские подписи, ID и ветка с полным текстом в подсказке и кнопкой «Скопировать»", async () => {
  api();
  const user = userEvent.setup();
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  renderAt(URL_);
  await screen.findByRole("heading", { level: 2, name: "Цель" });
  const f = within(screen.getByRole("region", { name: "Поля задачи" }));
  expect(f.getByText("Какие файлы можно менять")).toBeTruthy();
  expect(f.getByText("Ждёт задач")).toBeTruthy();
  expect(f.queryByText("Scope")).toBeNull();
  expect(f.queryByText("depends_on")).toBeNull();
  const s = within(screen.getByRole("region", { name: "Сводка" }));
  expect(s.getByTitle(ID)).toBeTruthy();
  await user.click(s.getByRole("button", { name: "Скопировать ID" }));
  expect(writeText).toHaveBeenCalledWith(ID);
  expect(f.getByRole("button", { name: "Скопировать имя ветки" })).toBeTruthy();
});

test("вкладки: по умолчанию «Описание», клик меняет ?tab= и вставляет панели", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt(URL_);
  await screen.findByRole("heading", { level: 2, name: "Цель" });
  expect(screen.getByRole("tab", { name: "Описание" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.getByRole("tab", { name: /^Журнал/ }).textContent).toBe("Журнал3");
  expect(document.querySelector(`[data-task="${ID}"]`)).toBeNull();

  await user.click(screen.getByRole("tab", { name: "Запуски" }));
  expect(router.state.location.search).toBe("?tab=runs");
  // панели вставлены
  expect(screen.getByRole("tabpanel").querySelector(`[data-task="${ID}"]`)).toBeTruthy();

  expect(screen.queryByRole("heading", { level: 2, name: "Цель" })).toBeNull();
  // «Изменения» и «Терминал» — во вкладках правой панели, не здесь
  expect(screen.queryByRole("tab", { name: "Изменения" })).toBeNull();
  expect(screen.queryByRole("tab", { name: "Терминал" })).toBeNull();
});

test("вкладки: ?tab= открывает нужную, стрелки переключают", async () => {
  api();
  const { router } = renderAt(`${URL_}?tab=journal`);
  expect(await screen.findByRole("region", { name: "Журнал" })).toBeTruthy();
  const journalTab = screen.getByRole("tab", { name: /^Журнал/ });
  expect(journalTab.getAttribute("aria-selected")).toBe("true");
  act(() => journalTab.focus());
  fireEvent.keyDown(journalTab, { key: "ArrowLeft" });
  await waitFor(() => expect(screen.getByRole("tab", { name: "Запуски" }).getAttribute("aria-selected")).toBe("true"));
  expect(router.state.location.search).toBe("?tab=runs");
  fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
  await waitFor(() => expect(screen.getByRole("tab", { name: /^Журнал/ }).getAttribute("aria-selected")).toBe("true"));
  expect(router.state.location.search).toBe("?tab=journal");
});

test("неизвестный ?tab= — «Описание»", async () => {
  api();
  renderAt(`${URL_}?tab=xxx`);
  expect(await screen.findByRole("heading", { level: 2, name: "Цель" })).toBeTruthy();
});

test("пустое тело — «Описания нет.»", async () => {
  api({ [`GET ${API}`]: detail({ body: "  " }) });
  renderAt(URL_);
  expect(await screen.findByText("Описания нет.")).toBeTruthy();
});

const timeRow = async () => (await screen.findByText("Время")).nextElementSibling as HTMLElement;

test("время: оценка и факт; без превышения факт не выделен", async () => {
  api({ [`GET ${API}`]: detail({ status: "done", estimate_min: 5, actual_min: 7 }) });
  renderAt(URL_);
  const row = await timeRow();
  expect(row.textContent).toBe("оценка 5 мин · факт 7 мин");
  const fact = row.querySelector("[data-part=actual]")!;
  expect(fact.className).not.toContain("text-destructive");
  expect(fact.hasAttribute("data-over")).toBe(false);
});

test("время: факт в полтора раза больше оценки и более — красный, с подсказкой", async () => {
  api({ [`GET ${API}`]: detail({ status: "done", estimate_min: 4, actual_min: 6 }) });
  renderAt(URL_);
  const fact = (await timeRow()).querySelector("[data-part=actual]")!;
  expect(fact.textContent).toBe("факт 6 мин");
  expect(fact.className).toContain("text-destructive");
  expect(fact.getAttribute("title")).toMatch(/больше оценки/);
});

test("время: без факта — только оценка; без оценки — только факт; нет ничего — «оценки нет»", async () => {
  api({ [`GET ${API}`]: detail({ estimate_min: 5 }) });
  renderAt(URL_);
  expect((await timeRow()).textContent).toBe("оценка 5 мин");
  cleanup();

  api({ [`GET ${API}`]: detail({ status: "done", actual_min: 8 }) });
  renderAt(URL_);
  const row = await timeRow();
  expect(row.textContent).toBe("факт 8 мин");
  expect(row.querySelector("[data-part=actual]")!.className).not.toContain("text-destructive");
  cleanup();

  api();
  renderAt(URL_);
  expect((await timeRow()).textContent).toBe("оценки нет");
});

test("зависимости — ссылки со статусом каждой", async () => {
  api();
  renderAt(URL_);
  const a = await screen.findByRole("link", { name: "SPR-1-API-ADD_A" });
  expect(a.getAttribute("href")).toBe("/p/1/tasks/SPR-1-API-ADD_A");
  await waitFor(() => expect(screen.getByTestId("dep-SPR-1-API-ADD_A").textContent).toBe("Готово"));
  expect(screen.getByTestId("dep-SPR-1-API-ADD_B").textContent).toBe("В работе");
});

test("причина паузы видна заметно", async () => {
  api({ [`GET ${API}`]: detail({ status: "hold", hold_reason: "ждём ключи" }) });
  renderAt(URL_);
  expect((await screen.findByRole("note")).textContent).toContain("ждём ключи");
});

test("пауза от сторожа git: ссылка на «Сторож git» в настройках проекта; у других пауз ссылки нет", async () => {
  api({
    [`GET ${API}`]: detail({
      status: "hold",
      hold_reason: "не удалось создать worktree /w/x: в настройке репозитория появилось remote.origin.url = https://github.com/me/new.git — его мог подложить агент.",
    }),
  });
  renderAt(URL_);
  const link = await screen.findByRole("link", { name: "Открыть «Сторож git» в настройках проекта" });
  expect(link.getAttribute("href")).toMatch(/^\/projects\/\d+\/edit\?section=repo$/);
  cleanup();
  api({ [`GET ${API}`]: detail({ status: "hold", hold_reason: "ждём ключи" }) });
  renderAt(URL_);
  await screen.findByRole("note");
  expect(screen.queryByRole("link", { name: "Открыть «Сторож git» в настройках проекта" })).toBeNull();
});

test("журнал: записи по времени, особые выделены", async () => {
  api();
  renderAt(`${URL_}?tab=journal`);
  const journal = await screen.findByRole("region", { name: "Журнал" });
  const items = [...journal.querySelectorAll("li")];
  expect(items.map((li) => li.textContent)).toEqual([
    "2026-11-20 10:00 · lead · создана",
    "2026-11-20 10:05 · dev-3 · взял в работу",
    "2026-11-20 10:10 · lead · ВОЗВРАЩЕНА С ПРОВЕРКИ: нет тестов",
  ]);
  expect(items[2].classList.contains("mark-reject")).toBe(true);
  expect(items[0].classList.contains("mark-reject")).toBe(false);
});

test("журнал: многострочный возврат владельца — с переносами строк и пометкой возврата", async () => {
  const text = "ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ: поправь\n- src/a.ts:2 — нужна константа\n- src/b.ts:7 (удалённая строка) — зачем убрали";
  api({ [`GET ${API}`]: detail({ status: "new", events: [ev(1, "2026-11-20 10:00", "owner", text)] }) });
  renderAt(`${URL_}?tab=journal`);
  const journal = await screen.findByRole("region", { name: "Журнал" });
  const item = journal.querySelector("li")!;
  expect(item.classList.contains("mark-reject")).toBe(true);
  const body = item.querySelector("span:last-child")!;
  expect(body.textContent).toBe(text);
  expect(body.className).toContain("whitespace-pre-wrap");
});

test("старая ссылка ?tab=diff открывает «Изменения» в правой панели; блока «Приёмка» там нет — решение сверху панели", async () => {
  localStorage.removeItem("sheberhana.task-side.hidden");
  const diff = { id: ID, source: "none", base: "main", head: "", files: [], patch: "", truncated: false };
  const panel = {
    github: false, merge_mode: "local", branch: true, worktree: true, live: false, conflict: false,
    blockers: { merge: null, pr: null, return: null, hold: null },
    checks: { trusted: true, done_check: { state: "trusted" }, lenses: { pending: false, rounds: [] }, verify: { state: "off" } },
  };
  api({ [`GET ${API}`]: detail({ status: "done" }), [`GET ${API}/diff`]: diff, [`GET ${API}/panel`]: panel });
  renderAt(`${URL_}?tab=diff`);
  const side = await screen.findByRole("complementary", { name: "Панель задачи" });
  await within(side).findByRole("heading", { name: "Изменения в коде" });
  expect(within(side).getByRole("tab", { name: "Изменения" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.queryByRole("region", { name: "Приёмка" })).toBeNull();
  expect(within(side).getByRole("button", { name: "Влить" })).toBeTruthy();
  // основная вкладка — «Описание»
  expect(screen.getByRole("tab", { name: "Описание" }).getAttribute("aria-selected")).toBe("true");
});

test("запись в журнал шлёт {who: ME, text}; пустую не отправить", async () => {
  const { calls } = api({ [`POST ${API}/note`]: task({ id: ID, status: "work" }) });
  renderAt(`${URL_}?tab=journal`);
  const field = await screen.findByLabelText("Запись в журнал");
  const btn = screen.getByRole("button", { name: "Записать" }) as HTMLButtonElement;
  expect(btn.disabled).toBe(true);
  fireEvent.change(field, { target: { value: "   " } });
  expect(btn.disabled).toBe(true);
  fireEvent.submit(field.closest("form")!);
  fireEvent.change(field, { target: { value: "  проверил вручную " } });
  fireEvent.click(btn);
  await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
  const posts = calls.filter((c) => c.method === "POST");
  expect(posts).toEqual([{ method: "POST", url: `${API}/note`, body: { who: ME, text: "проверил вручную" } }]);
  await waitFor(() => expect((field as HTMLTextAreaElement).value).toBe(""));
});

test("404 — сообщение, что задачи нет", async () => {
  api({ [`GET ${API}`]: () => json({ error: "not_found", message: "нет задачи" }, 404) });
  renderAt(URL_);
  expect(await screen.findByText(`Задача ${ID} не найдена.`)).toBeTruthy();
  expect(screen.getByRole("link", { name: "К доске" }).getAttribute("href")).toBe("/p/1");
});

test("прочая ошибка — «Не удалось загрузить задачу:» и повтор", async () => {
  let fail = true;
  api({ [`GET ${API}`]: () => (fail ? json({ error: "internal", message: "упало" }, 500) : json(detail())) });
  renderAt(URL_);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Не удалось загрузить задачу:");
  expect(alert.textContent).toContain("упало");
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
  expect(await screen.findByRole("heading", { level: 2, name: "Цель" })).toBeTruthy();
});

test("Cmd/Ctrl+Enter в журнале записывает", async () => {
  const { calls } = api({ [`POST ${API}/note`]: task({ id: ID, status: "work" }) });
  renderAt(`${URL_}?tab=journal`);
  const field = await screen.findByLabelText("Запись в журнал");
  fireEvent.change(field, { target: { value: "быстро" } });
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
  await waitFor(() =>
    expect(calls.filter((c) => c.method === "POST")).toEqual([
      { method: "POST", url: `${API}/note`, body: { who: ME, text: "быстро" } },
    ]),
  );
});

test("сложность в работе: только значение — уровень и «авто»; без поля — «обычная (не задана)»", async () => {
  api({ [`GET ${API}`]: detail({ complexity: "hard", complexity_auto: true }) });
  renderAt(URL_);
  const f = within(await screen.findByRole("region", { name: "Поля задачи" }));
  const cell = f.getByText("Сложность").nextElementSibling!;
  expect(cell.querySelector("[data-complexity='hard']")?.textContent).toContain("авто");
  expect(cell.querySelector("[role=combobox]")).toBeNull();
  cleanup();
  api();
  renderAt(URL_);
  const g = within(await screen.findByRole("region", { name: "Поля задачи" }));
  expect(g.getByText("обычная (не задана)")).toBeTruthy();
  expect(g.queryByRole("combobox")).toBeNull();
});

test("строгость в карточке: без галочек — «на доверии», с галочками — их список", async () => {
  api();
  renderAt(URL_);
  const f = within(await screen.findByRole("region", { name: "Поля задачи" }));
  expect(f.getByTestId("strict-flags").textContent).toBe("на доверии — без проверок");
  cleanup();
  api({ [`GET ${API}`]: detail({ strict_tests: true, strict_security: false, verify_agent: true }) });
  renderAt(URL_);
  const g = within(await screen.findByRole("region", { name: "Поля задачи" }));
  expect(g.getByTestId("strict-flags").textContent).toBe("Тесты, Проверка другим агентом");
});

test("сложность, пока задачу можно менять: один список с подписью, без значка рядом", async () => {
  api({ [`GET ${API}`]: detail({ status: "new", complexity: "hard", complexity_auto: true }) });
  renderAt(URL_);
  const select = await screen.findByLabelText("Сложность");
  expect(select.getAttribute("role")).toBe("combobox");
  expect(selectedValue(select)).toBe("hard");
  const fields = screen.getByRole("region", { name: "Поля задачи" });
  expect(within(fields).getByText("предложена автоматически")).toBeTruthy();
  // значка уровня рядом со списком нет — поле одно
  expect(within(fields).getAllByRole("combobox")).toHaveLength(1);
  expect(fields.querySelectorAll("[data-complexity]")).toHaveLength(0);
  expect(fields.querySelector("[data-slot='badge'][data-complexity]")).toBeNull();
});

test.each<[string, Partial<TaskDetail>]>([
  ["можно менять", { status: "new" }],
  ["в работе", { status: "work", complexity: "easy" }],
])("строка «Сложность» в карточке одна (%s)", async (_name, over) => {
  api({ [`GET ${API}`]: detail(over) });
  renderAt(URL_);
  const fields = await screen.findByRole("region", { name: "Поля задачи" });
  expect(within(fields).getAllByText(/сложность/i)).toHaveLength(1);
  expect(within(document.querySelector<HTMLElement>("[data-slot='page']")!).getAllByText(/сложность/i)).toHaveLength(1);
});

test("сложность: смена шлёт PATCH, в work выбора нет", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    [`GET ${API}`]: detail({ status: "new" }),
    [`PATCH ${API}`]: task({ id: ID, status: "new", complexity: "easy" }),
  });
  renderAt(URL_);
  const select = await screen.findByLabelText("Сложность");
  expect(selectedValue(select)).toBe("");
  await pickOption(user, select, "easy");
  await waitFor(() =>
    expect(calls.filter((c) => c.method === "PATCH")).toEqual([{ method: "PATCH", url: API, body: { complexity: "easy" } }]),
  );
  cleanup();
  api();
  renderAt(URL_);
  await screen.findByRole("region", { name: "Поля задачи" });
  expect(screen.queryByLabelText("Сложность")).toBeNull();
});

test("«Проверка» — свёрнутый блок: команда одной строкой с прокруткой вбок", async () => {
  const check = "test ! -f app/package.json || (cd app && npm test && npm run typecheck)";
  api({ [`GET ${API}`]: detail({ check }) });
  renderAt(URL_);
  const fields = await screen.findByRole("region", { name: "Поля задачи" });
  const box = fields.querySelector("details[data-part='check']") as HTMLDetailsElement;
  expect(box.open).toBe(false);
  expect(box.querySelector("summary")?.textContent).toBe("Проверка");
  const pre = within(box).getByText(check);
  expect(pre.tagName).toBe("PRE");
  expect(pre.className).toContain("task-check");
  expect(pre.className).toContain("overflow-x-auto");
  expect(pre.className).toContain("whitespace-pre");
  expect(pre.className).not.toContain("break-all");
});

test("без команды проверки — прочерк, блока нет", async () => {
  api({ [`GET ${API}`]: detail({ check: "" }) });
  renderAt(URL_);
  const fields = await screen.findByRole("region", { name: "Поля задачи" });
  expect(fields.querySelector("details")).toBeNull();
  expect(within(fields).getByText("Проверка").nextElementSibling?.textContent).toBe("—");
});

test("шапка: название и главное действие; сводка и описание идут раньше оценки", async () => {
  const rating = { id: 1, project_id: 1, task_id: ID, by_kind: "owner", by_name: "owner", stars: 4, text: "мелочи", time: "2026-11-26 12:30:00", agent_id: null, engine: "claude", model: "opus" };
  api({
    [`GET ${API}`]: detail({ status: "done", merged: "abc1234" }),
    [`GET ${API}/rating`]: [rating],
    "GET /api/projects/1/runs": [],
  });
  renderAt(URL_);
  const body = await screen.findByRole("heading", { level: 2, name: "Цель" });
  const title = screen.getByRole("heading", { level: 1, name: "Сделать X" });
  const summary = screen.getByRole("region", { name: "Сводка" });
  const box = document.querySelector("details[data-part='rating']") as HTMLDetailsElement;
  const after = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  expect(after(title, summary)).toBe(true);
  expect(after(summary, body)).toBe(true);
  expect(after(screen.getByRole("tablist"), box)).toBe(true);
  // оценка уже стоит — блок свёрнут, в его строке видно, сколько звёзд
  await waitFor(() => expect(within(box.querySelector("summary")!).getByLabelText("Ваша оценка: 4.0 из 5")).toBeTruthy());
  expect(box.open).toBe(false);
  expect(within(box).getByRole("heading", { name: "Оценка работы" })).toBeTruthy();
});

test("оценки ещё нет — блок «Оцените работу» раскрыт, но стоит после описания", async () => {
  api({
    [`GET ${API}`]: detail({ status: "done", merged: "abc1234" }),
    [`GET ${API}/rating`]: [],
    "GET /api/projects/1/runs": [],
  });
  renderAt(URL_);
  await screen.findByRole("heading", { level: 2, name: "Цель" });
  const box = document.querySelector("details[data-part='rating']") as HTMLDetailsElement;
  await waitFor(() => expect(box.open).toBe(true));
  expect(within(box).getByRole("heading", { name: "Оцените работу" })).toBeTruthy();
  expect(screen.getByRole("tablist").compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("телефон (< 768px): свойства — свёрнутый блок «Свойства» сразу под сводкой, до описания", async () => {
  const width = window.innerWidth;
  window.innerWidth = 375;
  try {
    api();
    renderAt(URL_);
    const body = await screen.findByRole("heading", { level: 2, name: "Цель" });
    const fields = screen.getByRole("region", { name: "Поля задачи" });
    const box = fields.closest("details[data-part='fields']") as HTMLDetailsElement;
    expect(box.open).toBe(false);
    expect(box.querySelector("summary")?.textContent).toBe("Свойства");
    const summary = screen.getByRole("region", { name: "Сводка" });
    expect(summary.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(box.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.querySelector("aside [aria-label='Поля задачи']")).toBeNull();
  } finally {
    window.innerWidth = width;
  }
});

test("широкий экран: свойства раскрыты в колонке справа, блока «Свойства» нет", async () => {
  api();
  renderAt(URL_);
  const fields = await screen.findByRole("region", { name: "Поля задачи" });
  expect(fields.closest("aside")).toBeTruthy();
  expect(fields.closest("details")).toBeNull();
});

test("живое обновление: после сброса qk.task появляется новая запись", async () => {
  let current = detail();
  api({ [`GET ${API}`]: () => json(current) });
  const { client } = renderAt(`${URL_}?tab=journal`);
  await screen.findByText("взял в работу");
  current = detail({ events: [...current.events, ev(4, "2026-11-20 10:20", "dev-3", "тесты дописаны")] });
  await client.invalidateQueries({ queryKey: qk.task(1, ID) });
  expect(await screen.findByText("тесты дописаны")).toBeTruthy();
});

// в jsdom нет Canvas: холст графа подменён заглушкой
vi.mock("force-graph", async () => ({ default: (await import("../../test/force-graph-mock.ts")).FakeForceGraph }));

test("блок «Граф» свёрнут и граф не запрашивает; раскрыли — граф вокруг задачи и ссылка на полный граф", async () => {
  const gnode = (key: string, kind: "task" | "page", label: string) => ({
    key, kind, id: key.slice(key.indexOf(":") + 1), label, subtitle: null, status: null, page_kind: null, link_kind: null,
    with_links: false, degree: 1,
  });
  const { calls } = api({
    "GET /api/projects/1/graph": {
      nodes: [gnode(`task:${ID}`, "task", "Сделать X"), gnode("task:SPR-1-API-ADD_A", "task", "API A"), gnode("page:3", "page", "Что строим"),
        gnode("task:SPR-9-WEB-FAR", "task", "Далеко")],
      edges: [
        { kind: "depends", from: `task:${ID}`, to: "task:SPR-1-API-ADD_A" },
        { kind: "link", from: "page:3", to: `task:${ID}` },
        { kind: "depends", from: "task:SPR-1-API-ADD_A", to: "task:SPR-9-WEB-FAR" },
      ],
    },
  });
  renderAt(URL_);
  const block = await screen.findByRole("region", { name: "Граф" });
  const toggle = within(block).getByRole("button", { name: "Граф" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  // страница догрузилась — запроса графа нет
  await screen.findByRole("heading", { level: 2, name: "Цель" });
  const graphCalls = () => calls.filter((c) => c.url.startsWith("/api/projects/1/graph"));
  expect(graphCalls()).toHaveLength(0);

  await userEvent.click(toggle);
  const box = await within(block).findByRole("group", { name: "Граф вокруг объекта: узлов 3, связей 2" });
  expect(graphCalls().map((c) => c.url)).toEqual(["/api/projects/1/graph?hubs=idea,plan,milestone,file&deps=1"]);
  // центр — сама задача
  expect(within(box).getByRole("button", { name: /задача «Сделать X»/ }).getAttribute("data-match")).toBe("true");
  expect(within(box).queryByRole("button", { name: /Далеко/ })).toBeNull();
  await userEvent.click(within(block).getByRole("button", { name: "Глубина 2" }));
  expect(await within(block).findByRole("button", { name: /задача «Далеко»/ })).toBeTruthy();
  expect(within(block).getByRole("link", { name: "Открыть в полном графе" }).getAttribute("href")).toBe(
    `/p/1/kb/graph?node=${encodeURIComponent(`task:${ID}`)}`,
  );
});
