import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import type { Task, TaskDetail, TaskStatus } from "@sheberhana/shared";
import { ME } from "../../api.ts";
import { json, mockApi, renderAt } from "../../test/helpers.tsx";
import { project, task } from "../../test/fixtures.ts";
import { optionLabels, pickOption } from "../../test/select.ts";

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
  vi.restoreAllMocks();
});

function detail(over: Partial<Task> = {}): TaskDetail {
  return { ...task({ id: ID, ...over }), body: "текст", events: [] };
}

function api(over: Partial<Task>, routes: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project()],
    [`GET ${API}`]: detail(over),
    ...routes,
  });
}

/** Задача загружена: под шапкой появилась сводка. */
const ready = () => screen.findByRole("region", { name: "Сводка" });

const labels = (box: Element | null) => [...(box?.querySelectorAll("button, a") ?? [])].map((el) => el.textContent ?? "");

/** Подписи кнопок действий: главное (в шапке) и остальные (в сводке). */
async function actionLabels(): Promise<{ main: string[]; more: string[] }> {
  await ready();
  const main = document.querySelector("[data-task-actions='main']");
  const more = document.querySelector("[data-task-actions='more']");
  if (main) expect(main.closest("header")).toBeTruthy();
  if (more) expect(more.closest("section")?.getAttribute("aria-label")).toBe("Сводка");
  return { main: labels(main), more: labels(more) };
}

/** Вся страница задачи: шапка с главным действием, сводка, итог действия. Окна — вне её. */
function actions() {
  return within(document.querySelector<HTMLElement>("[data-slot='page']")!);
}

/** Итог действия (ошибка, сообщение слияния) — под сводкой. */
const feedback = () =>
  waitFor(() => {
    const box = document.querySelector<HTMLElement>("[data-task-actions='feedback']");
    if (!box) throw new Error("итога действия ещё нет");
    return box;
  });

const posts = (calls: { method: string; url: string; body: unknown }[]) => calls.filter((c) => c.method === "POST");

test.each<[TaskStatus, Partial<Task>, string[], string[]]>([
  ["draft", {}, ["Изменить и отправить в работу"], ["На паузу"]],
  ["new", {}, ["Запустить сейчас", "Взять себе"], ["На паузу"]],
  ["work", { owner: "dev-1" }, ["Закрыть"], ["Прогнать проверку", "Вернуть в новые", "На паузу"]],
  ["review", {}, ["Одобрить", "Вернуть с замечаниями"], ["На паузу"]],
  ["hold", { hold_reason: "ждём" }, ["Снять с паузы"], []],
  ["done", {}, ["Влить", "Вернуть с замечанием"], []],
  ["done", { merged: "abc1234" }, [], []],
  ["old", {}, [], []],
])("статус %s %o — главное действие %o в шапке, остальные %o в сводке", async (status, over, main, more) => {
  api({ status, ...over });
  renderAt(URL_);
  expect(await actionLabels()).toEqual({ main, more });
});

test("draft: «Изменить и отправить в работу» ведёт на правку, второй «Изменить» в шапке нет", async () => {
  api({ status: "draft" });
  renderAt(URL_);
  await ready();
  expect(actions().getByRole("link", { name: "Изменить и отправить в работу" }).getAttribute("href")).toBe(`${URL_}/edit`);
  expect(actions().queryByRole("link", { name: "Изменить" })).toBeNull();
});

test("без главного действия (влита, архив) в шапке остаётся «Изменить»", async () => {
  api({ status: "done", merged: "abc1234" });
  renderAt(URL_);
  await ready();
  const header = document.querySelector("header[data-slot='page-header']") as HTMLElement;
  expect(within(header).getByRole("link", { name: "Изменить" }).getAttribute("href")).toBe(`${URL_}/edit`);
});

test("done с merged — «влита: <sha>» в сводке", async () => {
  api({ status: "done", merged: "abc1234" });
  renderAt(URL_);
  const box = await ready();
  expect(box.textContent).toContain("влита: abc1234");
});

test("«Вернуть с замечанием» открывает панель задачи на «Изменениях» и поле замечания", async () => {
  const diff = { id: ID, source: "none", base: "main", head: "", files: [], patch: "", truncated: false };
  const panel = {
    github: false, merge_mode: "local", branch: true, worktree: true, live: false, conflict: false,
    blockers: { merge: null, pr: null, return: null, hold: null },
    checks: { trusted: true, done_check: { state: "trusted" }, lenses: { pending: false, rounds: [] }, verify: { state: "off" } },
  };
  const { calls } = api({ status: "done" }, { [`GET ${API}/diff`]: diff, [`GET ${API}/panel`]: panel });
  const { router } = renderAt(URL_);
  await ready();
  fireEvent.click(actions().getByRole("button", { name: "Вернуть с замечанием" }));
  const box = await screen.findByLabelText("Замечание агенту");
  await waitFor(() => expect(document.activeElement).toBe(box));
  expect(router.state.location.search).toBe("?side=changes");
  expect(localStorage.getItem("sheberhana.task-side.hidden")).toBeNull();
  // кнопки решения теперь в панели — в шапке их нет
  expect(document.querySelector("[data-task-actions='main']")).toBeNull();
  // сам возврат не отправлен: текст замечания пишут в поле
  expect(posts(calls)).toEqual([]);
});

test("«На паузу» без причины не отправляется, с причиной — {reason}", async () => {
  const { calls } = api({ status: "new" }, { [`POST ${API}/hold`]: task({ id: ID, status: "hold", hold_reason: "жду" }) });
  renderAt(URL_);
  await ready();
  fireEvent.click(actions().getByRole("button", { name: "На паузу" }));
  const dialog = screen.getByRole("dialog", { name: "На паузу" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Поставить на паузу" }));
  expect(posts(calls)).toEqual([]);
  fireEvent.change(within(dialog).getByLabelText(/Причина/), { target: { value: "жду" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Поставить на паузу" }));
  await waitFor(() => expect(posts(calls)).toEqual([{ method: "POST", url: `${API}/hold`, body: { reason: "жду" } }]));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("«Запустить сейчас» — POST …/start без окна, уведомление с именем исполнителя", async () => {
  const success = vi.spyOn(toast, "success");
  const { calls } = api(
    { status: "new" },
    { [`POST ${API}/start`]: { task: task({ id: ID, status: "new" }), runner: "auto-1" }, "GET /api/projects/1/runners": [] },
  );
  renderAt(URL_);
  await ready();
  fireEvent.click(actions().getByRole("button", { name: "Запустить сейчас" }));
  await waitFor(() => expect(posts(calls)).toEqual([{ method: "POST", url: `${API}/start`, body: {} }]));
  await waitFor(() => expect(success).toHaveBeenCalledWith("Исполнитель запущен", { description: `auto-1 возьмёт ${ID}` }));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(document.querySelector("[data-start-error]")).toBeNull();
});

test.each<[string, string, RegExp, boolean]>([
  ["пустой scope", `${ID}: пустой scope — сначала заполните scope`, /^Не запущена: не указаны файлы, которые можно менять\./, true],
  ["зависимость", `${ID} ждёт: SPR-1-API-ADD_A SPR-1-API-ADD_B`, /ждёт задачи: SPR-1-API-ADD_A, SPR-1-API-ADD_B\./, false],
  ["невлитая зависимость", `${ID} ждёт слияния SPR-1-API-ADD_A (sheber merge)`, /ждёт, пока вольют SPR-1-API-ADD_A\.$/, false],
  [
    "предел исполнителей",
    `${ID}: исполнителей уже 2 из 2 (max_runners) — дождитесь, пока кто-то освободится, или поднимите предел`,
    /уже работают исполнители — 2 из 2, это предел проекта/,
    false,
  ],
  ["пересечение файлов", `${ID} пересекается по scope с SPR-1-WEB-ADD_Y (в работе или закрыта, но не влита)`, /меняет те же файлы, что SPR-1-WEB-ADD_Y/, false],
])("«Запустить сейчас»: отказ (%s) — понятный текст под сводкой", async (_name, message, shown, link) => {
  api({ status: "new" }, { [`POST ${API}/start`]: () => json({ error: "conflict", message }, 409) });
  renderAt(URL_);
  await ready();
  fireEvent.click(actions().getByRole("button", { name: "Запустить сейчас" }));
  const box = await feedback();
  const alert = within(box).getByRole("alert");
  expect(alert.textContent).toMatch(shown);
  // слов сервиса в тексте нет
  expect(alert.textContent).not.toMatch(/scope|max_runners|sheber merge/);
  const fill = within(box).queryByRole("link", { name: "Заполнить карточку" });
  expect(!!fill).toBe(link);
  if (link) expect(fill!.getAttribute("href")).toBe(`${URL_}/edit`);
});

test("причина отказа в запуске уходит, когда открыто другое действие", async () => {
  api({ status: "new" }, { [`POST ${API}/start`]: () => json({ error: "conflict", message: `${ID}: пустой scope — сначала заполните scope` }, 409) });
  renderAt(URL_);
  await ready();
  fireEvent.click(actions().getByRole("button", { name: "Запустить сейчас" }));
  await feedback();
  fireEvent.click(actions().getByRole("button", { name: "Взять себе" }));
  expect(document.querySelector("[data-start-error]")).toBeNull();
});

test("«Взять себе» — подтверждение, затем {agent: ME}", async () => {
  const { calls } = api({ status: "new" }, { [`POST ${API}/take`]: task({ id: ID, status: "work", owner: ME }) });
  renderAt(URL_);
  await ready();
  fireEvent.click(actions().getByRole("button", { name: "Взять себе" }));
  const dialog = screen.getByRole("alertdialog", { name: "Взять себе" });
  expect(dialog.textContent).toContain("исполнители её не возьмут, пока вы не вернёте");
  fireEvent.click(within(dialog).getByRole("button", { name: "Взять" }));
  await waitFor(() => expect(posts(calls)).toEqual([{ method: "POST", url: `${API}/take`, body: { agent: ME } }]));
  // окно закрылось по успеху, уведомление видно (Toaster в Layout)
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(await screen.findByText("Задача взята")).toBeTruthy();
});

test("Esc закрывает подтверждение без запроса, фокус возвращается на кнопку", async () => {
  const user = userEvent.setup();
  const { calls } = api({ status: "new" });
  renderAt(URL_);
  await ready();
  const btn = actions().getByRole("button", { name: "Взять себе" });
  await user.click(btn);
  expect(screen.getByRole("alertdialog", { name: "Взять себе" })).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(btn));
  expect(posts(calls)).toEqual([]);
});

test("Esc закрывает окно причины, фокус возвращается на кнопку", async () => {
  const user = userEvent.setup();
  api({ status: "new" });
  renderAt(URL_);
  await ready();
  const btn = actions().getByRole("button", { name: "На паузу" });
  await user.click(btn);
  expect(screen.getByRole("dialog", { name: "На паузу" })).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(btn));
});

test("«Вернуть с замечаниями» требует текст и шлёт {agent: ME, text}", async () => {
  const { calls } = api({ status: "review", owner: "dev-1" }, { [`POST ${API}/reject`]: task({ id: ID, status: "new" }) });
  renderAt(URL_);
  await ready();
  fireEvent.click(actions().getByRole("button", { name: "Вернуть с замечаниями" }));
  const dialog = screen.getByRole("dialog", { name: "Вернуть с замечаниями" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Вернуть автору" }));
  expect(posts(calls)).toEqual([]);
  fireEvent.change(within(dialog).getByLabelText(/Замечания/), { target: { value: "нет тестов" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Вернуть автору" }));
  await waitFor(() =>
    expect(posts(calls)).toEqual([{ method: "POST", url: `${API}/reject`, body: { agent: ME, text: "нет тестов" } }]),
  );
});

test("«Одобрить» без комментария шлёт {agent: ME}", async () => {
  const { calls } = api({ status: "review" }, { [`POST ${API}/approve`]: task({ id: ID, status: "done" }) });
  renderAt(URL_);
  await ready();
  fireEvent.click(actions().getByRole("button", { name: "Одобрить" }));
  const dialog = screen.getByRole("dialog", { name: "Одобрить" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Одобрить" }));
  await waitFor(() => expect(posts(calls)).toEqual([{ method: "POST", url: `${API}/approve`, body: { agent: ME } }]));
});

test("чужой reviewer выключает одобрение и возврат, подпись «проверяет X»", async () => {
  api({ status: "review", reviewer: "rev-1" });
  renderAt(URL_);
  await ready();
  expect(document.querySelector("[data-task-actions='feedback']")?.textContent).toBe("Проверяет rev-1 — решение только за ним");
  expect((actions().getByRole("button", { name: "Одобрить" }) as HTMLButtonElement).disabled).toBe(true);
  expect((actions().getByRole("button", { name: "Вернуть с замечаниями" }) as HTMLButtonElement).disabled).toBe(true);
  expect((actions().getByRole("button", { name: "На паузу" }) as HTMLButtonElement).disabled).toBe(false);
});

test("reviewer = ME — одобрение доступно", async () => {
  api({ status: "review", reviewer: ME });
  renderAt(URL_);
  await ready();
  expect((actions().getByRole("button", { name: "Одобрить" }) as HTMLButtonElement).disabled).toBe(false);
});

test("«Закрыть» с галочкой FORCE шлёт {force: true}", async () => {
  const { calls } = api({ status: "work" }, { [`POST ${API}/done`]: task({ id: ID, status: "done" }) });
  renderAt(URL_);
  await ready();
  fireEvent.click(actions().getByRole("button", { name: "Закрыть" }));
  const dialog = screen.getByRole("alertdialog", { name: "Закрыть задачу" });
  fireEvent.click(within(dialog).getByLabelText(/закрыть без\s+проверки \(FORCE\)/));
  fireEvent.click(within(dialog).getByRole("button", { name: "Закрыть" }));
  await waitFor(() => expect(posts(calls)).toEqual([{ method: "POST", url: `${API}/done`, body: { force: true } }]));
});

test("409 от «Закрыть» — текст сервера в окне дословно", async () => {
  const message = "не заполнен раздел «Итог»";
  const { calls } = api(
    { status: "work" },
    { [`POST ${API}/done`]: () => json({ error: "conflict", message }, 409) },
  );
  renderAt(URL_);
  await ready();
  fireEvent.click(actions().getByRole("button", { name: "Закрыть" }));
  const dialog = screen.getByRole("alertdialog", { name: "Закрыть задачу" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Закрыть" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain(message);
  expect(posts(calls)).toEqual([{ method: "POST", url: `${API}/done`, body: {} }]);
  // окно не закрылось
  expect(screen.getByRole("alertdialog", { name: "Закрыть задачу" })).toBe(dialog);
});

test("«Снять с паузы» — подтверждение; ошибка сервера в окне, окно остаётся", async () => {
  const { calls } = api(
    { status: "hold", hold_reason: "ждём" },
    { [`POST ${API}/resume`]: () => json({ error: "conflict", message: "уже не на паузе" }, 409) },
  );
  renderAt(URL_);
  await ready();
  fireEvent.click(actions().getByRole("button", { name: "Снять с паузы" }));
  expect(posts(calls)).toEqual([]);
  const dialog = screen.getByRole("alertdialog", { name: "Снять с паузы" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Снять с паузы" }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe("уже не на паузе");
  expect(posts(calls)).toEqual([{ method: "POST", url: `${API}/resume`, body: {} }]);
  expect(screen.getByRole("alertdialog", { name: "Снять с паузы" })).toBe(dialog);
});

test("ошибка без окна («Прогнать проверку») — под кнопками", async () => {
  api({ status: "work" }, { [`POST ${API}/check`]: () => json({ error: "conflict", message: "нет рабочей копии" }, 409) });
  renderAt(URL_);
  await ready();
  fireEvent.click(actions().getByRole("button", { name: "Прогнать проверку" }));
  expect((await within(await feedback()).findByRole("alert")).textContent).toBe("нет рабочей копии");
});

test("«Прогнать проверку» показывает итог и вывод", async () => {
  const { calls } = api({ status: "work" }, { [`POST ${API}/check`]: { ok: false, skipped: false, output: "FAIL a.test.ts\n1 failed" } });
  renderAt(URL_);
  await ready();
  fireEvent.click(actions().getByRole("button", { name: "Прогнать проверку" }));
  const dialog = await screen.findByRole("dialog", { name: "Проверка не прошла" });
  expect(dialog.querySelector("pre")?.textContent).toBe("FAIL a.test.ts\n1 failed");
  expect(posts(calls).map((c) => c.url)).toEqual([`${API}/check`]);
});

test("«Влить» показывает сообщение MergeResult; bounced — предупреждение", async () => {
  const { calls } = api(
    { status: "done" },
    { "POST /api/projects/1/merge": [{ id: ID, result: "bounced", message: "конфликт в app/x.ts — задача возвращена" }] },
  );
  renderAt(URL_);
  await ready();
  fireEvent.click(actions().getByRole("button", { name: "Влить" }));
  expect(posts(calls)).toEqual([]);
  fireEvent.click(within(screen.getByRole("alertdialog", { name: "Влить" })).getByRole("button", { name: "Влить" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  const alert = await within(await feedback()).findByRole("alert");
  expect(alert.textContent).toBe("конфликт в app/x.ts — задача возвращена");
  expect(alert.classList.contains("merge-bounced")).toBe(true);
  expect(posts(calls)).toEqual([{ method: "POST", url: "/api/projects/1/merge", body: { id: ID } }]);
  // уведомление об ошибке с текстом сервера
  await waitFor(() => expect(screen.getAllByText("конфликт в app/x.ts — задача возвращена").length).toBe(2));
});

test("«Влить» — успешное слияние", async () => {
  const success = vi.spyOn(toast, "success");
  api({ status: "done" }, { "POST /api/projects/1/merge": [{ id: ID, result: "merged", sha: "abc1234", message: "влита abc1234" }] });
  renderAt(URL_);
  await ready();
  fireEvent.click(actions().getByRole("button", { name: "Влить" }));
  fireEvent.click(within(screen.getByRole("alertdialog", { name: "Влить" })).getByRole("button", { name: "Влить" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect((await within(await feedback()).findByRole("status")).textContent).toBe("влита abc1234");
  expect(success).toHaveBeenCalledWith("Влита", { description: "влита abc1234" });
});

const RATING = { id: 1, project_id: 1, task_id: ID, by_kind: "owner", by_name: "owner", stars: 4, text: "чисто", time: "2026-11-28 12:00:00", agent_id: null, engine: "claude", model: "opus" };

test("«Влить» со звёздами: rateTask уходит после merge, всплывашка с оценкой", async () => {
  const success = vi.spyOn(toast, "success");
  const user = userEvent.setup();
  const { calls } = api(
    { status: "done" },
    {
      "POST /api/projects/1/merge": [{ id: ID, result: "merged", sha: "abc1234", message: "влита abc1234" }],
      [`POST ${API}/rating`]: RATING,
    },
  );
  renderAt(URL_);
  await ready();
  await user.click(actions().getByRole("button", { name: "Влить" }));
  const dialog = screen.getByRole("alertdialog", { name: "Влить" });
  await user.click(within(dialog).getByRole("radio", { name: "4 звезды" }));
  await user.type(within(dialog).getByRole("textbox", { name: "Почему такая оценка" }), "чисто");
  await user.click(within(dialog).getByRole("button", { name: "Влить" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(posts(calls).map((c) => [c.url, c.body])).toEqual([
    ["/api/projects/1/merge", { id: ID }],
    [`${API}/rating`, { stars: 4, text: "чисто" }],
  ]);
  expect(success).toHaveBeenCalledWith("Влита · оценка 4 из 5", { description: "влита abc1234" });
});

test("«Влить» без звёзд: rateTask не вызывается", async () => {
  const user = userEvent.setup();
  const { calls } = api({ status: "done" }, { "POST /api/projects/1/merge": [{ id: ID, result: "merged", sha: "abc1234", message: "влита abc1234" }] });
  renderAt(URL_);
  await ready();
  await user.click(actions().getByRole("button", { name: "Влить" }));
  await user.click(within(screen.getByRole("alertdialog", { name: "Влить" })).getByRole("button", { name: "Влить" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(posts(calls).map((c) => c.url)).toEqual(["/api/projects/1/merge"]);
});

test("ошибка слияния: оценка не отправляется и остаётся в окне", async () => {
  const user = userEvent.setup();
  const { calls } = api({ status: "done" }, { "POST /api/projects/1/merge": () => json({ error: "сбой git" }, 500) });
  renderAt(URL_);
  await ready();
  await user.click(actions().getByRole("button", { name: "Влить" }));
  const dialog = screen.getByRole("alertdialog", { name: "Влить" });
  await user.click(within(dialog).getByRole("radio", { name: "5 звёзд" }));
  await user.click(within(dialog).getByRole("button", { name: "Влить" }));
  await waitFor(() => expect(posts(calls).map((c) => c.url)).toEqual(["/api/projects/1/merge"]));
  const still = await screen.findByRole("alertdialog", { name: "Влить" });
  expect(within(still).getByRole("radio", { name: "5 звёзд" }).getAttribute("aria-checked")).toBe("true");
  expect(posts(calls).some((c) => c.url.endsWith("/rating"))).toBe(false);
});

test("окно «Влить»: Esc закрывает без слияния", async () => {
  const user = userEvent.setup();
  const { calls } = api({ status: "done" });
  renderAt(URL_);
  await ready();
  await user.click(actions().getByRole("button", { name: "Влить" }));
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(posts(calls)).toEqual([]);
});

test("чужой reviewer: подсказка у заблокированной кнопки во всплывающем окне", async () => {
  const user = userEvent.setup();
  api({ status: "review", reviewer: "rev-1" });
  renderAt(URL_);
  await ready();
  await user.hover(actions().getByRole("button", { name: "Одобрить" }).parentElement!);
  expect((await screen.findByRole("tooltip")).textContent).toContain("Проверяет rev-1 — решение только за ним");
});

// ── задача для человека (SPR-46-WEB-HUMAN_ASSIGN)

const MEMBERS = [
  { user_id: 1, name: "Владелец", role: "owner", disabled: false, added: "2026-12-01 10:00:00", added_by: null },
  { user_id: 7, name: "Борис", role: "member", disabled: false, added: "2026-12-01 10:00:00", added_by: 1 },
];
const HUMAN: Partial<Task> = { kind: "human", assignee_user_id: 7, scope: [] };

test.each<[TaskStatus, string[], string[]]>([
  ["new", ["Взять"], ["Назначить…", "На паузу"]],
  ["work", ["Готово…"], ["Вернуть", "Назначить…"]],
  ["done", [], []],
])("для человека, статус %s — главное %o, остальные %o; ни «Запустить», ни «Влить»", async (status, main, more) => {
  api({ ...HUMAN, status, ...(status === "done" ? { merged: "-", closed_by: 7 } : {}) }, { "GET /api/projects/1/members": MEMBERS });
  renderAt(URL_);
  expect(await actionLabels()).toEqual({ main, more });
  // в свойствах — исполнитель-человек вместо движка и ветки
  const fields = screen.getAllByRole("region", { name: "Поля задачи" })[0]!;
  await waitFor(() => expect(fields.querySelector("[data-part=assignee]")?.textContent).toBe("Борис"));
  expect(within(fields).queryByText("Движок")).toBeNull();
  expect(within(fields).queryByText("Ветка")).toBeNull();
  if (status === "done") expect(within(fields).getByText("Закрыл(а)")).toBeTruthy();
});

test("для человека: «Взять» — POST take-human, «Готово» без комментария не уходит, с комментарием — done-human", async () => {
  const { calls } = api(
    { ...HUMAN, status: "new" },
    {
      "GET /api/projects/1/members": MEMBERS,
      [`POST ${API}/take-human`]: task({ id: ID, ...HUMAN, status: "work", owner: "user:7" }),
    },
  );
  renderAt(URL_);
  await ready();
  fireEvent.click(actions().getByRole("button", { name: "Взять" }));
  await waitFor(() => expect(posts(calls)).toEqual([{ method: "POST", url: `${API}/take-human`, body: {} }]));
  cleanup();
  vi.unstubAllGlobals();

  const second = api(
    { ...HUMAN, status: "work", owner: "user:7" },
    {
      "GET /api/projects/1/members": MEMBERS,
      [`POST ${API}/done-human`]: task({ id: ID, ...HUMAN, status: "done", merged: "-", closed_by: 7 }),
    },
  );
  renderAt(URL_);
  await ready();
  fireEvent.click(actions().getByRole("button", { name: "Готово…" }));
  const dialog = screen.getByRole("dialog", { name: "Готово" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Закрыть задачу" }));
  expect(posts(second.calls)).toEqual([]);
  fireEvent.change(within(dialog).getByLabelText(/Что сделано/), { target: { value: "проверил на стенде, вход работает" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Закрыть задачу" }));
  await waitFor(() =>
    expect(posts(second.calls)).toEqual([{ method: "POST", url: `${API}/done-human`, body: { comment: "проверил на стенде, вход работает" } }]),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("для человека: «Назначить…» — выбор из участников проекта, POST assign {user_id}", async () => {
  const user = userEvent.setup();
  const { calls } = api(
    { ...HUMAN, status: "new", assignee_user_id: undefined },
    { "GET /api/projects/1/members": MEMBERS, [`POST ${API}/assign`]: task({ id: ID, ...HUMAN, status: "new" }) },
  );
  renderAt(URL_);
  await ready();
  await user.click(actions().getByRole("button", { name: "Назначить…" }));
  const dialog = await screen.findByRole("dialog", { name: "Назначить человеку" });
  await waitFor(async () => expect(await optionLabels(user, within(dialog).getByLabelText("Исполнитель"))).toContain("Борис"));
  await pickOption(user, within(dialog).getByLabelText("Исполнитель"), "7");
  await user.click(within(dialog).getByRole("button", { name: "Назначить" }));
  await waitFor(() => expect(posts(calls)).toEqual([{ method: "POST", url: `${API}/assign`, body: { user_id: 7 } }]));
});
