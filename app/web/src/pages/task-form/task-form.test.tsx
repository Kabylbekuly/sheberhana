import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockApi, renderAt, sent } from "../../test/helpers.tsx";
import { engineInfo, project, task } from "../../test/fixtures.ts";
import { toast } from "sonner";
import { isMac } from "@/components/app";
import { optionLabels, pickOption, selectedValue } from "../../test/select.ts";

vi.mock("sonner", async (orig) => ({ ...(await orig<typeof import("sonner")>()), toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const EXISTING = task({ id: "SPR-2-WEB-ADD_A", sprint: 2, area: "WEB", title: "Старая" });

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project()],
    "GET /api/projects/1": project({ check: "npm test" }),
    "GET /api/projects/1/tasks": [EXISTING],
    "GET /api/engines": [engineInfo(), engineInfo({ name: "codex" }), engineInfo({ name: "antigravity", installed: false, message: "не найден в PATH" })],
    // подсказка сложности по таймеру — не отправка формы; ответ стабильный, чтобы запрос не падал «неописанным»
    "POST /api/routing/estimate": { level: "normal", reason: "обычная задача" },
    ...over,
  });
}

function detail(over: Record<string, unknown> = {}) {
  return { ...task({ id: "SPR-2-WEB-ADD_B", sprint: 2, area: "WEB", title: "Правим", ...over }), body: "## Критерии готовности\n- [ ] что-то\n", events: [] };
}

async function fillNew(user: ReturnType<typeof userEvent.setup>, what = "ADD_FORM") {
  await screen.findByLabelText(/^Область/);
  await user.type(screen.getByLabelText(/^Область/), "web");
  await user.type(screen.getByLabelText(/Действие и объект/), what);
  await user.type(screen.getByLabelText(/Заголовок/), "Новая форма");
}

test("пустая форма не показывает красного текста и старых подписей", async () => {
  api();
  const { container } = renderAt("/p/1/tasks/new");
  await screen.findByLabelText(/^Область/);
  expect(container.querySelector('p.text-destructive, [data-slot="field-error"]')).toBeNull();
  expect(screen.queryByText(/ГЛАГОЛ_ОБЪЕКТ/)).toBeNull();
  for (const old of ["depends_on", "max_turns", "Scope", "scope", "check"]) expect(screen.queryByLabelText(old)).toBeNull();
  for (const label of ["Какие файлы можно менять", "Ждёт задач", "Потолок ходов", "Проверка"]) expect(screen.getByLabelText(label)).toBeTruthy();
  expect(screen.getByText("ADD_LOGIN_PAGE")).toBeTruthy();
  // подсказки — без имён полей базы
  const notes = [...container.querySelectorAll('label, [data-slot="field-description"]')].map((n) => n.textContent).join(" ");
  expect(notes).toMatch(/Пусто — 80/);
  expect(notes).not.toMatch(/max_turns|depends_on|scope|check|поле [a-z]/);
  expect(screen.getByText("Сколько шагов может сделать исполнитель. Пусто — 80")).toBeTruthy();
  // обязательные — со звёздочкой (подпись «обязательное поле» для экранного диктора)
  for (const label of [/^Спринт/, /^Область/, /^Действие и объект/, /^Заголовок/]) {
    const input = screen.getByLabelText(label);
    expect(input.hasAttribute("required")).toBe(true);
    expect(container.querySelector(`label[for="${input.id}"]`)?.textContent).toContain("*");
  }
});

test("ID краснеет только после потери фокуса и объясняет, чего не хватает", async () => {
  const user = userEvent.setup();
  api();
  renderAt("/p/1/tasks/new");
  await screen.findByLabelText(/^Область/);
  await user.click(screen.getByLabelText(/^Область/));
  expect(screen.queryByText(/Не указана область/)).toBeNull();
  await user.tab();
  expect(await screen.findByText(/Не указана область/)).toBeTruthy();
});

test("флажок черновика находится по подписи и переключается нажатием на текст", async () => {
  const user = userEvent.setup();
  api();
  renderAt("/p/1/tasks/new");
  await screen.findByLabelText(/^Область/);
  const box = screen.getByLabelText(/Черновик — исполнителям пока не достаётся/);
  expect(box.getAttribute("aria-checked")).toBe("true");
  await user.click(screen.getByText(/Черновик — исполнителям пока не достаётся/));
  expect(box.getAttribute("aria-checked")).toBe("false");
});

test("создание: ID собирается, в POST только заполненные поля", async () => {
  const user = userEvent.setup();
  const { calls } = api({ "POST /api/projects/1/tasks": task({ id: "SPR-2-WEB-ADD_FORM" }), "GET /api/projects/1/tasks/SPR-2-WEB-ADD_FORM": detail() });
  const { router } = renderAt("/p/1/tasks/new");
  await fillNew(user);
  expect(screen.getByText("ID: SPR-2-WEB-ADD_FORM")).toBeTruthy();
  await user.type(screen.getByLabelText("Какие файлы можно менять"), "app/web/**");
  await waitFor(async () => expect(await optionLabels(user, screen.getByLabelText("Движок"))).toContain("codex"));
  await pickOption(user, screen.getByLabelText("Движок"), "claude");
  await user.type(screen.getByLabelText("Потолок ходов"), "50");
  await user.click(screen.getByRole("button", { name: "Создать" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-2-WEB-ADD_FORM"));
  const post = sent(calls, "POST", "/api/projects/1/tasks")[0];
  const body = post?.body as Record<string, unknown>;
  expect(body).toMatchObject({
    id: "SPR-2-WEB-ADD_FORM",
    title: "Новая форма",
    priority: "P2",
    draft: true,
    scope: ["app/web/**"],
    engine: "claude",
    max_turns: 50,
  });
  expect(String(body.body)).toContain("## Критерии готовности");
  for (const k of ["depends_on", "check", "model", "estimate_min"]) expect(k in body).toBe(false);
});

test("галочки строгости: по умолчанию сняты, «Проверка другим агентом» ставится сама при hard и снимается руками", async () => {
  const user = userEvent.setup();
  const { calls } = api({ "POST /api/projects/1/tasks": task({ id: "SPR-2-WEB-ADD_FORM" }), "GET /api/projects/1/tasks/SPR-2-WEB-ADD_FORM": detail() });
  const { router } = renderAt("/p/1/tasks/new");
  await fillNew(user);
  const tests = screen.getByLabelText(/^Тесты/);
  const security = screen.getByLabelText(/^Безопасность/);
  const verify = screen.getByLabelText(/^Проверка другим агентом/);
  for (const box of [tests, security, verify]) expect(box.getAttribute("aria-checked")).toBe("false");
  await pickOption(user, screen.getByLabelText("Сложность"), "Сложная");
  expect(verify.getAttribute("aria-checked")).toBe("true");
  await user.click(verify);
  expect(verify.getAttribute("aria-checked")).toBe("false");
  await user.click(tests);
  await user.click(screen.getByRole("button", { name: "Создать" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-2-WEB-ADD_FORM"));
  const body = sent(calls, "POST", "/api/projects/1/tasks")[0]?.body as Record<string, unknown>;
  expect(body).toMatchObject({ complexity: "hard", strict_tests: true, strict_security: false, verify_agent: false });
});

const NEW_ID = "SPR-2-WEB-ADD_FORM";
const NEW_API = `/api/projects/1/tasks/${NEW_ID}`;

test("«Создать и запустить»: задача не черновиком, затем POST …/start; открывается задача", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "POST /api/projects/1/tasks": task({ id: NEW_ID }),
    [`POST ${NEW_API}/start`]: { task: task({ id: NEW_ID }), runner: "auto-1" },
    [`GET ${NEW_API}`]: detail({ id: NEW_ID }),
  });
  const { router } = renderAt("/p/1/tasks/new");
  await fillNew(user);
  await user.type(screen.getByLabelText("Какие файлы можно менять"), "app/web/**");
  await user.click(screen.getByRole("button", { name: "Создать и запустить" }));
  await waitFor(() => expect(router.state.location.pathname).toBe(`/p/1/tasks/${NEW_ID}`));
  const posts = [...sent(calls, "POST", "/api/projects/1/tasks"), ...sent(calls, "POST", `${NEW_API}/start`)];
  expect(posts.map((c) => c.url)).toEqual(["/api/projects/1/tasks", `${NEW_API}/start`]);
  // флажок «Черновик» в форме стоит, но запускать можно только задачу из «Новых»
  expect(posts[0]!.body).toMatchObject({ id: NEW_ID, draft: false, scope: ["app/web/**"] });
  expect(toast.success).toHaveBeenCalledWith("Задача создана, исполнитель запущен", { description: `auto-1 возьмёт ${NEW_ID}` });
  expect(document.querySelector("[data-start-error]")).toBeNull();
});

test("«Создать и запустить» без файлов: ошибка у поля, фокус в нём, запросов нет", async () => {
  const user = userEvent.setup();
  const { calls } = api();
  renderAt("/p/1/tasks/new");
  await fillNew(user);
  await user.click(screen.getByRole("button", { name: "Создать и запустить" }));
  expect(await screen.findByText("Чтобы запустить сразу, укажите файлы, которые можно менять")).toBeTruthy();
  const scope = screen.getByLabelText("Какие файлы можно менять");
  expect(document.activeElement).toBe(scope);
  expect(sent(calls, "POST", "/api/projects/1/tasks")).toHaveLength(0);
  // ошибка уходит, как только файлы указаны
  await user.type(scope, "app/web/**");
  expect(screen.queryByText("Чтобы запустить сразу, укажите файлы, которые можно менять")).toBeNull();
});

test("«Создать и запустить»: задача создана, запуск отклонён — страница задачи с причиной у «Запустить сейчас»", async () => {
  const user = userEvent.setup();
  api({
    "POST /api/projects/1/tasks": task({ id: NEW_ID }),
    [`POST ${NEW_API}/start`]: () =>
      json({ error: "conflict", message: `${NEW_ID}: исполнителей уже 2 из 2 (max_runners) — дождитесь, пока кто-то освободится, или поднимите предел` }, 409),
    [`GET ${NEW_API}`]: detail({ id: NEW_ID, status: "new" }),
    "GET /api/projects/1/tasks?parent=SPR-2-WEB-ADD_FORM": [],
    [`GET ${NEW_API}/links`]: { links: [], backlinks: [] },
    "GET /api/projects/1/runners": [],
  });
  const { router } = renderAt("/p/1/tasks/new");
  await fillNew(user);
  await user.type(screen.getByLabelText("Какие файлы можно менять"), "app/web/**");
  await user.click(screen.getByRole("button", { name: "Создать и запустить" }));
  await waitFor(() => expect(router.state.location.pathname).toBe(`/p/1/tasks/${NEW_ID}`));
  expect(toast.success).toHaveBeenCalledWith("Задача создана", undefined);
  const alert = await waitFor(() => {
    const el = document.querySelector<HTMLElement>("[data-start-error]");
    if (!el) throw new Error("причины ещё нет");
    return el;
  });
  expect(alert.textContent).toContain("Не запущена: уже работают исполнители — 2 из 2");
  expect(await screen.findByRole("button", { name: "Запустить сейчас" })).toBeTruthy();
});

test("«Создать и запустить» нет при правке задачи", async () => {
  api({ "GET /api/projects/1/tasks/SPR-2-WEB-ADD_B": detail() });
  renderAt("/p/1/tasks/SPR-2-WEB-ADD_B/edit");
  await screen.findByRole("button", { name: "Сохранить" });
  expect(screen.queryByRole("button", { name: "Создать и запустить" })).toBeNull();
});

test("неверный и занятый ID не отправляются", async () => {
  const user = userEvent.setup();
  const { calls } = api();
  renderAt("/p/1/tasks/new");
  await screen.findByLabelText(/^Область/);
  await user.type(screen.getByLabelText(/Заголовок/), "Тест");
  await user.click(screen.getByRole("button", { name: "Создать" }));
  expect(await screen.findByText(/Не указана область/)).toBeTruthy();
  await user.type(screen.getByLabelText(/^Область/), "web");
  await user.clear(screen.getByLabelText(/^Спринт/));
  await user.type(screen.getByLabelText(/^Спринт/), "2");
  await user.type(screen.getByLabelText(/Действие и объект/), "ADD_A");
  expect(await screen.findByText("Такой ID уже занят")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Создать" }));
  expect(sent(calls, "POST", "/api/projects/1/tasks")).toHaveLength(0);
});

test("ошибка 409 «уже существует» видна, введённое остаётся", async () => {
  const user = userEvent.setup();
  api({
    "POST /api/projects/1/tasks": () => json({ error: "conflict", message: "задача уже существует" }, 409),
  });
  renderAt("/p/1/tasks/new");
  await fillNew(user);
  await user.click(screen.getByRole("button", { name: "Создать" }));
  expect((await screen.findByRole("alert")).textContent).toContain("уже существует");
  expect((screen.getByLabelText(/Заголовок/) as HTMLInputElement).value).toBe("Новая форма");
});

test("вкладка «Просмотр» показывает заголовок из Markdown", async () => {
  const user = userEvent.setup();
  api();
  renderAt("/p/1/tasks/new");
  await screen.findByLabelText(/^Область/);
  await user.click(screen.getByRole("tab", { name: "Просмотр" }));
  expect(screen.getByRole("heading", { name: "Цель" })).toBeTruthy();
});

test("оценка: необязательное поле с подсказкой, число уходит в POST; пустое — поля нет", async () => {
  const user = userEvent.setup();
  const { calls } = api({ "POST /api/projects/1/tasks": task({ id: "SPR-2-WEB-ADD_FORM" }), "GET /api/projects/1/tasks/SPR-2-WEB-ADD_FORM": detail() });
  const { router } = renderAt("/p/1/tasks/new");
  await fillNew(user);
  const field = screen.getByLabelText("Оценка, минут");
  expect(field.hasAttribute("required")).toBe(false);
  expect(screen.getByText("сколько минут работы исполнителя")).toBeTruthy();
  // не число — не отправляется
  await user.type(field, "abc");
  expect(screen.getByText("Целое число минут, не меньше 1")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Создать" }));
  expect(sent(calls, "POST", "/api/projects/1/tasks")).toHaveLength(0);
  await user.clear(field);
  await user.type(field, "12");
  await user.click(screen.getByRole("button", { name: "Создать" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-2-WEB-ADD_FORM"));
  expect((sent(calls, "POST", "/api/projects/1/tasks")[0]?.body as Record<string, unknown>).estimate_min).toBe(12);
});

test("оценка: правка шлёт новое число, очистка — estimate_min: null", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "GET /api/projects/1/tasks/SPR-2-WEB-ADD_B": detail({ status: "new", estimate_min: 5 }),
    "PATCH /api/projects/1/tasks/SPR-2-WEB-ADD_B": task({ id: "SPR-2-WEB-ADD_B" }),
  });
  const { router } = renderAt("/p/1/tasks/SPR-2-WEB-ADD_B/edit");
  const field = (await screen.findByLabelText("Оценка, минут")) as HTMLInputElement;
  expect(field.value).toBe("5");
  await user.clear(field);
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-2-WEB-ADD_B"));
  expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ estimate_min: null });
});

test("правка шлёт только изменённое", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "GET /api/projects/1/tasks/SPR-2-WEB-ADD_B": detail({ status: "new" }),
    "PATCH /api/projects/1/tasks/SPR-2-WEB-ADD_B": task({ id: "SPR-2-WEB-ADD_B" }),
  });
  const { router } = renderAt("/p/1/tasks/SPR-2-WEB-ADD_B/edit");
  const title = await screen.findByLabelText(/Заголовок/);
  await user.clear(title);
  await user.type(title, "Другое");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-2-WEB-ADD_B"));
  expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ title: "Другое" });
});

test("движки — из сервиса: неустановленный с причиной; движок задачи, которого нет в сервисе, остаётся", async () => {
  const user = userEvent.setup();
  api({ "GET /api/projects/1/tasks/SPR-2-WEB-ADD_B": detail({ status: "new", engine: "oldcli" }) });
  renderAt("/p/1/tasks/SPR-2-WEB-ADD_B/edit");
  const select = await screen.findByLabelText("Движок");
  await waitFor(async () => expect(await optionLabels(user, select)).toContain("codex"));
  expect(await optionLabels(user, select)).toEqual([
    "по умолчанию",
    "claude",
    "codex",
    "antigravity — не найден в PATH",
    "oldcli (нет в сервисе)",
  ]);
  expect(selectedValue(select)).toBe("oldcli");
});

test("движки не загрузились: подсказка под полем, «по умолчанию» доступно", async () => {
  const user = userEvent.setup();
  api({ "GET /api/engines": () => json({ error: "internal", message: "сбой" }, 500) });
  renderAt("/p/1/tasks/new");
  await screen.findByLabelText(/^Область/);
  expect(await screen.findByText(/Список движков не загрузился/, undefined, { timeout: 5000 })).toBeTruthy();
  expect(await optionLabels(user, screen.getByLabelText("Движок"))).toEqual(["по умолчанию"]);
  expect(selectedValue(screen.getByLabelText("Движок"))).toBe("");
});

test("очистка движка шлёт engine: \"\"", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "GET /api/projects/1/tasks/SPR-2-WEB-ADD_B": detail({ status: "new", engine: "claude" }),
    "PATCH /api/projects/1/tasks/SPR-2-WEB-ADD_B": task({ id: "SPR-2-WEB-ADD_B" }),
  });
  renderAt("/p/1/tasks/SPR-2-WEB-ADD_B/edit");
  await pickOption(user, await screen.findByLabelText("Движок"), "");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
  expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ engine: "" });
});

test("«Готово к работе» с пустым scope спрашивает подтверждение", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "GET /api/projects/1/tasks/SPR-2-WEB-ADD_B": detail({ status: "draft" }),
    "POST /api/projects/1/tasks/ready": [task({ id: "SPR-2-WEB-ADD_B" })],
  });
  const { router } = renderAt("/p/1/tasks/SPR-2-WEB-ADD_B/edit");
  await user.click(await screen.findByRole("button", { name: "Готово к работе" }));
  expect(await screen.findByText(/не указаны файлы, которые можно менять/)).toBeTruthy();
  expect(calls.some((c) => c.url.endsWith("/ready"))).toBe(false);
  await user.click(screen.getByRole("button", { name: "Всё равно готово" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-2-WEB-ADD_B"));
  expect(calls.find((c) => c.url.endsWith("/ready"))?.body).toEqual({ ids: ["SPR-2-WEB-ADD_B"] });
});

const ESTIMATE = { level: "hard", reason: "затрагивает схему БД" };

test("сложность: подсказка с причиной, «Взять» ставит значение, в POST уходит complexity", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "POST /api/routing/estimate": ESTIMATE,
    "POST /api/projects/1/tasks": task({ id: "SPR-2-WEB-ADD_FORM" }),
    "GET /api/projects/1/tasks/SPR-2-WEB-ADD_FORM": detail(),
  });
  renderAt("/p/1/tasks/new");
  await fillNew(user);
  expect(await screen.findByText(/затрагивает схему БД/)).toBeTruthy();
  expect(selectedValue(screen.getByLabelText("Сложность"))).toBe("");
  await user.click(screen.getByRole("button", { name: "Взять" }));
  expect(selectedValue(screen.getByLabelText("Сложность"))).toBe("hard");
  await user.click(screen.getByRole("button", { name: "Создать" }));
  await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url === "/api/projects/1/tasks")).toBe(true));
  expect(calls.find((c) => c.method === "POST" && c.url === "/api/projects/1/tasks")?.body).toMatchObject({ complexity: "hard" });
});

test("сложность: без выбора в теле создания нет complexity; ошибка оценки не ломает форму", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "POST /api/routing/estimate": () => json({ error: "internal", message: "сбой" }, 500),
    "POST /api/projects/1/tasks": task({ id: "SPR-2-WEB-ADD_FORM" }),
    "GET /api/projects/1/tasks/SPR-2-WEB-ADD_FORM": detail(),
  });
  const { router } = renderAt("/p/1/tasks/new");
  await fillNew(user);
  await waitFor(() => expect(calls.some((c) => c.url === "/api/routing/estimate")).toBe(true));
  expect(screen.queryByText(/Подсказка:/)).toBeNull();
  await user.click(screen.getByRole("button", { name: "Создать" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-2-WEB-ADD_FORM"));
  const body = calls.find((c) => c.method === "POST" && c.url === "/api/projects/1/tasks")?.body as Record<string, unknown>;
  expect("complexity" in body).toBe(false);
});

test("сложность: правка — смена значения", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "POST /api/routing/estimate": ESTIMATE,
    "GET /api/projects/1/tasks/SPR-2-WEB-ADD_B": detail({ status: "new", complexity: "easy", complexity_auto: true }),
    "PATCH /api/projects/1/tasks/SPR-2-WEB-ADD_B": task({ id: "SPR-2-WEB-ADD_B" }),
  });
  renderAt("/p/1/tasks/SPR-2-WEB-ADD_B/edit");
  const sel = await screen.findByLabelText("Сложность");
  expect(selectedValue(sel)).toBe("easy");
  expect(screen.getByText("предложено автоматически")).toBeTruthy();
  await pickOption(user, sel, "normal");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
  expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ complexity: "normal" });
});

test("сложность: сброс выбора шлёт complexity: null", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "POST /api/routing/estimate": ESTIMATE,
    "GET /api/projects/1/tasks/SPR-2-WEB-ADD_B": detail({ status: "new", complexity: "easy" }),
    "PATCH /api/projects/1/tasks/SPR-2-WEB-ADD_B": task({ id: "SPR-2-WEB-ADD_B" }),
  });
  renderAt("/p/1/tasks/SPR-2-WEB-ADD_B/edit");
  await pickOption(user, await screen.findByLabelText("Сложность"), "");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
  expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ complexity: null });
});

test("сложность: у задачи в работе поле недоступно, подсказки нет", async () => {
  const { calls } = api({
    "POST /api/routing/estimate": ESTIMATE,
    "GET /api/projects/1/tasks/SPR-2-WEB-ADD_B": detail({ status: "work", complexity: "normal" }),
  });
  renderAt("/p/1/tasks/SPR-2-WEB-ADD_B/edit");
  const sel = await screen.findByLabelText("Сложность");
  expect((sel as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText("нельзя менять, пока задача в работе")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Взять" })).toBeNull();
  expect(calls.some((c) => c.url === "/api/routing/estimate")).toBe(false);
});

test("новая задача принимает ?scope= из адреса (несколько параметров и через запятую)", async () => {
  api();
  renderAt("/p/1/tasks/new?scope=app%2Fweb%2Fsrc%2F&scope=README.md");
  const field = (await screen.findByLabelText("Какие файлы можно менять")) as HTMLTextAreaElement;
  expect(field.value).toBe("app/web/src/\nREADME.md");
  cleanup();

  api();
  renderAt("/p/1/tasks/new?scope=src/a.ts,src/dir/");
  const field2 = (await screen.findByLabelText("Какие файлы можно менять")) as HTMLTextAreaElement;
  expect(field2.value).toBe("src/a.ts\nsrc/dir/");
});

// ── задача для человека (SPR-46-WEB-HUMAN_ASSIGN)

const MEMBERS = [
  { user_id: 1, name: "Владелец", role: "owner", disabled: false, added: "2026-12-01 10:00:00", added_by: null },
  { user_id: 7, name: "Борис", role: "member", disabled: false, added: "2026-12-01 10:00:00", added_by: 1 },
  { user_id: 8, name: "Гоша", role: "viewer", disabled: false, added: "2026-12-01 10:00:00", added_by: 1 },
];

test("«Кто делает: человек» скрывает файлы, движок и проверку; создание — POST задачи, затем assign исполнителю", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "GET /api/projects/1/members": MEMBERS,
    "POST /api/projects/1/tasks": task({ id: "SPR-2-WEB-CHECK_STAND" }),
    "POST /api/projects/1/tasks/SPR-2-WEB-CHECK_STAND/assign": task({ id: "SPR-2-WEB-CHECK_STAND", kind: "human", assignee_user_id: 7 }),
    "GET /api/projects/1/tasks/SPR-2-WEB-CHECK_STAND": detail({ id: "SPR-2-WEB-CHECK_STAND", kind: "human", assignee_user_id: 7 }),
  });
  const { router } = renderAt("/p/1/tasks/new");
  await fillNew(user, "CHECK_STAND");
  await pickOption(user, screen.getByLabelText("Кто делает"), "human");
  for (const label of ["Какие файлы можно менять", "Движок", "Модель", "Потолок ходов", "Проверка"]) expect(screen.queryByLabelText(label)).toBeNull();
  expect(screen.queryByRole("button", { name: "Создать и запустить" })).toBeNull();
  await waitFor(async () => expect(await optionLabels(user, screen.getByLabelText("Исполнитель"))).toContain("Борис"));
  expect(await optionLabels(user, screen.getByLabelText("Исполнитель"))).not.toContain("Гоша"); // наблюдатель
  await pickOption(user, screen.getByLabelText("Исполнитель"), "7");
  await user.click(screen.getByRole("button", { name: "Создать" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-2-WEB-CHECK_STAND"));
  const post = sent(calls, "POST", "/api/projects/1/tasks")[0]!.body as Record<string, unknown>;
  expect(post).toMatchObject({ id: "SPR-2-WEB-CHECK_STAND", title: "Новая форма" });
  for (const k of ["scope", "engine", "check", "max_turns"]) expect(k in post).toBe(false);
  expect(sent(calls, "POST", "/api/projects/1/tasks/SPR-2-WEB-CHECK_STAND/assign").map((c) => c.body)).toEqual([{ user_id: 7 }]);
});

test("правка задачи для человека: вид не меняется, смена исполнителя — assign", async () => {
  const user = userEvent.setup();
  const existing = detail({ kind: "human", assignee_user_id: 7, status: "new", scope: [] });
  const { calls } = api({
    "GET /api/projects/1/members": MEMBERS,
    "GET /api/projects/1/tasks/SPR-2-WEB-ADD_B": existing,
    "POST /api/projects/1/tasks/SPR-2-WEB-ADD_B/assign": task({ id: "SPR-2-WEB-ADD_B", kind: "human", assignee_user_id: 1 }),
  });
  const { router } = renderAt("/p/1/tasks/SPR-2-WEB-ADD_B/edit");
  const kind = (await screen.findByLabelText("Кто делает")) as HTMLButtonElement;
  expect(selectedValue(kind)).toBe("human");
  expect(kind.disabled).toBe(true);
  await waitFor(async () => expect(await optionLabels(user, screen.getByLabelText("Исполнитель"))).toContain("Борис"));
  expect(selectedValue(screen.getByLabelText("Исполнитель"))).toBe("7");
  await pickOption(user, screen.getByLabelText("Исполнитель"), "1");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-2-WEB-ADD_B"));
  expect(sent(calls, "POST", "/api/projects/1/tasks/SPR-2-WEB-ADD_B/assign").map((c) => c.body)).toEqual([{ user_id: 1 }]);
  expect(sent(calls, "PATCH", "/api/projects/1/tasks/SPR-2-WEB-ADD_B")).toHaveLength(0);
});
