import { afterEach, expect, test, vi } from "vitest";
import { cleanup, configure, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { json, mockApi, renderAt, type ApiCall } from "../../test/helpers.tsx";
import { dirListing, inspection, kitImportResult, project, projectOverview, readiness, tryCheckResult } from "../../test/fixtures.ts";
import { optionLabels, pickOption, selectedValue } from "../../test/select.ts";

/** Пары [значение, подпись] пунктов выпадающего списка: открыть, прочитать, закрыть по Esc. */
async function optionPairs(user: ReturnType<typeof userEvent.setup>, field: HTMLElement): Promise<[string, string][]> {
  if (field.getAttribute("aria-expanded") !== "true") await user.click(field);
  const list = document.getElementById(field.getAttribute("aria-controls") ?? "")!;
  const pairs = within(list)
    .getAllByRole("option")
    .map((o): [string, string] => [o.getAttribute("data-option-value") ?? "", o.textContent?.trim() ?? ""]);
  await user.keyboard("{Escape}");
  return pairs;
}

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

// Под нагрузкой (параллельные прогоны) форма не успевает появиться за секунду по умолчанию.
configure({ asyncUtilTimeout: 5000 });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [],
    "GET /api/fs/dirs": dirListing(),
    ...over,
  });
}

type User = ReturnType<typeof userEvent.setup>;

/** Шаг «Папка»: выбрать alpha из списка. */
async function pickAlpha(user: User) {
  await screen.findByText("alpha");
  await user.click(screen.getByRole("button", { name: "Выбрать alpha" }));
}

/** Шаг «Папка»: вписать путь и выбрать текущую папку. */
async function pickPath(user: User, path: string) {
  await screen.findByText("alpha");
  const field = screen.getByLabelText("Путь к папке");
  await user.clear(field);
  await user.type(field, path);
  await user.click(screen.getByRole("button", { name: "Открыть" }));
  await user.click(await screen.findByRole("button", { name: "Выбрать эту папку" }));
}

const posts = (calls: ApiCall[], url: string) =>
  calls.filter((c) => c.method === "POST" && c.url === url);

test("мастер: папка → осмотр → поля из suggest с «почему» → правка → подключить → импорт kit → доска", async () => {
  const { calls } = api({
    "POST /api/projects/inspect": inspection({ dirty: ["src/a.ts", "README.md"], dirty_count: 2 }),
    "POST /api/projects": project({ id: 1, name: "alpha", path: "/work/alpha" }),
    "POST /api/projects/1/import-kit": kitImportResult({ skipped: [] }),
  });
  const user = userEvent.setup();
  const { router } = renderAt("/projects/new");
  await pickAlpha(user);

  const name = (await screen.findByLabelText(/^Название/)) as HTMLInputElement;
  expect(posts(calls, "/api/projects/inspect")[0]).toMatchObject({ body: { path: "/work/alpha" } });
  expect(name.value).toBe("alpha");
  expect((screen.getByLabelText(/^Папка/) as HTMLInputElement).value).toBe("/work/alpha");
  expect((screen.getByLabelText(/^Проверка \(check\)/) as HTMLTextAreaElement).value).toBe("npm test");
  expect((screen.getByLabelText(/^Команда подготовки worktree/) as HTMLTextAreaElement).value).toBe("npm ci");
  expect((screen.getByLabelText(/^Зоны конфликтов/) as HTMLTextAreaElement).value).toBe("package-lock.json");
  expect((screen.getByLabelText(/^Команды для модели/) as HTMLTextAreaElement).value).toBe("npm run build");
  expect(screen.getByText("Предложено: имя папки")).toBeTruthy();
  expect(screen.getByText("Предложено: package.json: scripts.test")).toBeTruthy();
  expect(screen.getByText("Предложено: текущая ветка")).toBeTruthy();
  // стек — из разбора репозитория
  expect(screen.getByText("Предложено: по разбору репозитория")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Убрать «npm» из стека" })).toBeTruthy();
  // что нашли
  expect(screen.getByText("В рабочей копии есть незакоммиченные изменения")).toBeTruthy();
  expect(screen.getByText("src/a.ts, README.md")).toBeTruthy();
  expect(screen.getByText(/— package\.json$/)).toBeTruthy();
  expect(screen.getByText("Найдена доска kit в sheberhana/")).toBeTruthy();
  const flag = screen.getByRole("checkbox", { name: /Перенести задачи из доски kit: новые 2, пауза 0, готово 3, архив 0/ });
  expect(flag.getAttribute("aria-checked")).toBe("true");
  // индикатор шагов
  expect(screen.getByText("Шаг 2 из 2 · Что нашли")).toBeTruthy();
  expect(document.querySelector('[aria-current="step"]')?.textContent).toContain("Что нашли");
  expect(screen.getByRole("status")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: /Проверка и команды/ }));
  expect(screen.getByRole("button", { name: /Проверить команду check сейчас/ })).toBeTruthy();

  await user.click(screen.getByRole("button", { name: /^О проекте/ }));
  await user.clear(name);
  await user.type(name, "alpha2");
  await user.click(screen.getByRole("button", { name: "Подключить" }));

  // после подключения — экран «Что дальше»
  expect(await screen.findByRole("link", { name: "Открыть доску" })).toBeTruthy();
  expect(router.state.location.pathname).toBe("/projects/new");
  expect(screen.getByRole("link", { name: "Заполнить базу знаний" }).getAttribute("href")).toBe("/p/1/kb");
  expect(screen.getByRole("link", { name: "Запустить исполнителей" }).getAttribute("href")).toBe("/p/1/agents");
  expect(screen.getByRole("link", { name: "Составить первый план" }).getAttribute("href")).toBe("/p/1/tasks/quick");
  expect(screen.getByRole("link", { name: "Открыть доску" }).getAttribute("href")).toBe("/p/1");
  expect(posts(calls, "/api/projects")[0]!.body).toEqual({
    name: "alpha2",
    path: "/work/alpha",
    main_branch: "main",
    check: "npm test",
    check_fast: "",
    setup: "npm ci",
    conflict_zones: ["package-lock.json"],
    commands: ["npm run build"],
    review: false,
    auto_merge: false,
    description: "",
    stack: ["npm"],
    goal: "",
    rules: "",
    links: [],
    max_runners: 2,
  });
  expect(posts(calls, "/api/projects/1/import-kit")).toHaveLength(1);
});

test("мастер: пробный check — путь корня и текущий check из поля", async () => {
  const { calls } = api({
    "POST /api/projects/inspect": inspection(),
    "POST /api/projects/try-check": tryCheckResult({ ok: false, code: 2 }),
  });
  const user = userEvent.setup();
  renderAt("/projects/new");
  await pickAlpha(user);
  const check = await screen.findByLabelText(/^Проверка \(check\)/);
  await user.click(screen.getByRole("button", { name: /Проверка и команды/ }));
  await user.clear(check);
  await user.type(check, "make test");
  await user.click(screen.getByRole("button", { name: /Проверить команду check сейчас/ }));
  await screen.findByText(/упала · код 2/);
  expect(posts(calls, "/api/projects/try-check")[0]!.body).toEqual({ path: "/work/alpha", check: "make test" });
});

test("мастер: без kit флажка нет и import-kit не вызывается", async () => {
  const { calls } = api({
    "POST /api/projects/inspect": inspection({ kit: null }),
    "POST /api/projects": project({ id: 1 }),
  });
  const user = userEvent.setup();
  renderAt("/projects/new");
  await pickAlpha(user);
  await screen.findByLabelText(/^Название/);
  expect(screen.queryByLabelText(/Перенести задачи/)).toBeNull();
  await user.click(screen.getByRole("button", { name: "Подключить" }));
  await screen.findByRole("link", { name: "Открыть доску" });
  expect(calls.some((c) => c.url.includes("import-kit"))).toBe(false);
});

test("мастер: автозапуск включён — после подключения уходит PATCH auto_start; выключен — PATCH нет", async () => {
  const { calls } = api({
    "POST /api/projects/inspect": inspection({ kit: null }),
    "POST /api/projects": project({ id: 1 }),
    "PATCH /api/projects/1": project({ id: 1, auto_start: true }),
  });
  const user = userEvent.setup();
  renderAt("/projects/new");
  await pickAlpha(user);
  await screen.findByLabelText(/^Название/);
  await user.click(screen.getByRole("button", { name: /^Как работать/ }));
  await user.click(screen.getByRole("switch", { name: "Автоплей — проект сам делает задачи из очереди" }));
  await user.click(screen.getByRole("button", { name: "Подключить" }));
  await screen.findByRole("link", { name: "Открыть доску" });
  expect("auto_start" in (posts(calls, "/api/projects")[0]!.body as object)).toBe(false);
  expect(calls.filter((c) => c.method === "PATCH").map((c) => [c.url, c.body])).toEqual([["/api/projects/1", { auto_start: true }]]);
});

test("мастер: флажок kit снят — import-kit не вызывается", async () => {
  const { calls } = api({
    "POST /api/projects/inspect": inspection(),
    "POST /api/projects": project({ id: 1 }),
  });
  const user = userEvent.setup();
  renderAt("/projects/new");
  await pickAlpha(user);
  await user.click(await screen.findByLabelText(/Перенести задачи/));
  await user.click(screen.getByRole("button", { name: "Подключить" }));
  await screen.findByRole("link", { name: "Открыть доску" });
  expect(calls.some((c) => c.url.includes("import-kit"))).toBe(false);
});

test("мастер: не git и нет папки — ошибка на шаге «Папка»", async () => {
  api({
    "GET /api/fs/dirs?path=%2Fnope": dirListing({ path: "/nope", parent: "/", entries: [] }),
    "POST /api/projects/inspect": (req: Request) =>
      req.json().then((b: { path: string }) =>
        b.path === "/work/alpha"
          ? json(inspection({ is_git: false, root: null, is_root: false }))
          : json({ error: "not_found", message: "Папки /nope нет" }, 404),
      ),
  });
  const user = userEvent.setup();
  renderAt("/projects/new");
  await pickAlpha(user);
  expect(await screen.findByText("/work/alpha — не git-репозиторий")).toBeTruthy();
  expect(screen.queryByLabelText(/^Название/)).toBeNull();
  await pickPath(user, "/nope");
  expect(await screen.findByText("Папки /nope нет")).toBeTruthy();
  expect(screen.queryByLabelText(/^Название/)).toBeNull();
});

test("мастер: подпапка — «Взять корень» осматривает root", async () => {
  const { calls } = api({
    "POST /api/projects/inspect": (req: Request) =>
      req.json().then((b: { path: string }) =>
        json(
          b.path === "/work/alpha"
            ? inspection({ path: "/work/alpha", root: "/work", is_root: false })
            : inspection({ path: "/work", root: "/work", suggest: { ...inspection().suggest, name: { value: "work", why: "имя папки" } } }),
        ),
      ),
  });
  const user = userEvent.setup();
  renderAt("/projects/new");
  await pickAlpha(user);
  expect(await screen.findByText(/подпапка репозитория/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Взять корень /work" }));
  const name = (await screen.findByLabelText(/^Название/)) as HTMLInputElement;
  expect(name.value).toBe("work");
  expect((screen.getByLabelText(/^Папка/) as HTMLInputElement).value).toBe("/work");
  expect(posts(calls, "/api/projects/inspect").map((c) => c.body)).toEqual([
    { path: "/work/alpha" },
    { path: "/work" },
  ]);
});

test("мастер: подпапка ошибкой сервиса — корень берётся из сообщения", async () => {
  const { calls } = api({
    "POST /api/projects/inspect": (req: Request) =>
      req.json().then((b: { path: string }) =>
        b.path === "/work/alpha"
          ? json({ error: "bad_request", message: "/work/alpha — подпапка репозитория, подключите корень: /work" }, 400)
          : json(inspection({ path: "/work", root: "/work" })),
      ),
  });
  const user = userEvent.setup();
  renderAt("/projects/new");
  await pickAlpha(user);
  await user.click(await screen.findByRole("button", { name: "Взять корень /work" }));
  await screen.findByLabelText(/^Название/);
  expect(posts(calls, "/api/projects/inspect")).toHaveLength(2);
});

test("мастер: уже подключён — ссылка на проект, «Подключить» неактивна", async () => {
  api({ "POST /api/projects/inspect": inspection({ connected: { id: 7, name: "alpha", archived: false } }) });
  const user = userEvent.setup();
  renderAt("/projects/new");
  await pickAlpha(user);
  const link = await screen.findByRole("link", { name: "«alpha»" });
  expect(link.getAttribute("href")).toBe("/p/7");
  expect((screen.getByRole("button", { name: "Подключить" }) as HTMLButtonElement).disabled).toBe(true);
});

test("мастер: «Назад» возвращает к папке", async () => {
  api({ "POST /api/projects/inspect": inspection() });
  const user = userEvent.setup();
  renderAt("/projects/new");
  await pickAlpha(user);
  await screen.findByLabelText(/^Название/);
  await user.click(screen.getByRole("button", { name: "Назад" }));
  expect(await screen.findByLabelText("Путь к папке")).toBeTruthy();
  expect(screen.queryByLabelText(/^Название/)).toBeNull();
});

test("ошибка сервиса при создании: сообщение видно, поля сохранились", async () => {
  api({
    "POST /api/projects/inspect": inspection(),
    "POST /api/projects": () => json({ error: "conflict", message: "Папка уже подключена как проект «alpha»" }, 409),
  });
  const user = userEvent.setup();
  const { router } = renderAt("/projects/new");
  await pickAlpha(user);
  const name = await screen.findByLabelText(/^Название/);
  await user.clear(name);
  await user.type(name, "x");
  await user.click(screen.getByRole("button", { name: "Подключить" }));
  expect(await screen.findByText("Папка уже подключена как проект «alpha»")).toBeTruthy();
  expect((screen.getByLabelText(/^Название/) as HTMLInputElement).value).toBe("x");
  expect((screen.getByLabelText(/^Папка/) as HTMLInputElement).value).toBe("/work/alpha");
  expect(router.state.location.pathname).toBe("/projects/new");

  mockApi({
    "GET /api/health": HEALTH,
    "POST /api/projects": () => json({ error: "bad_request", message: "/work/alpha — не корень git-репозитория" }, 400),
  });
  await user.click(screen.getByRole("button", { name: "Подключить" }));
  expect(await screen.findByText("/work/alpha — не корень git-репозитория")).toBeTruthy();
});

test("пустое имя и путь без «/» — ошибки у полей, запрос не уходит", async () => {
  const { calls } = api({ "POST /api/projects/inspect": inspection() });
  const user = userEvent.setup();
  renderAt("/projects/new");
  await pickAlpha(user);
  await user.clear(await screen.findByLabelText(/^Название/));
  await user.click(screen.getByRole("button", { name: /^Репозиторий/ }));
  await user.clear(screen.getByLabelText(/^Папка/));
  await user.type(screen.getByLabelText(/^Папка/), "relative/path");
  await user.click(screen.getByRole("button", { name: "Подключить" }));
  expect(await screen.findByText("Укажите имя проекта")).toBeTruthy();
  expect(screen.getByText(/начинаться с «\/»/)).toBeTruthy();
  expect(posts(calls, "/api/projects")).toHaveLength(0);
});

test("упавший импорт после создания — «Открыть доску», второго создания нет", async () => {
  const { calls } = api({
    "POST /api/projects/inspect": inspection(),
    "POST /api/projects": project({ id: 1 }),
    "POST /api/projects/1/import-kit": () => json({ error: "internal", message: "Не удалось прочитать sheberhana/new" }, 500),
  });
  const user = userEvent.setup();
  const { router } = renderAt("/projects/new");
  await pickAlpha(user);
  await screen.findByLabelText(/^Название/);
  await user.click(screen.getByRole("button", { name: "Подключить" }));
  expect(await screen.findByText("Не удалось прочитать sheberhana/new")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Подключить" })).toBeNull();
  await user.click(screen.getByRole("link", { name: "Открыть доску" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1"));
  expect(posts(calls, "/api/projects")).toHaveLength(1);
});

test("импорт с пропущенными — сводка с причинами и «Открыть доску»", async () => {
  api({
    "POST /api/projects/inspect": inspection(),
    "POST /api/projects": project({ id: 1 }),
    "POST /api/projects/1/import-kit": kitImportResult(),
  });
  const user = userEvent.setup();
  const { router } = renderAt("/projects/new");
  await pickAlpha(user);
  await screen.findByLabelText(/^Название/);
  await user.click(screen.getByRole("button", { name: "Подключить" }));
  expect(await screen.findByText(/Перенесено задач: 1, пропущено: 1/)).toBeTruthy();
  expect(screen.getByText("sheberhana/done/SPR-1-WEB-OLD.md")).toBeTruthy();
  expect(screen.getByText(/— уже есть/)).toBeTruthy();
  await user.click(screen.getByRole("link", { name: "Открыть доску" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1"));
});

test("правка: форма заполнена, PATCH только с изменённым полем", async () => {
  const full = project({ id: 1, name: "alpha", conflict_zones: ["a/**"], commands: ["npm test"] });
  const { calls } = api({
    "GET /api/projects/1": full,
    "PATCH /api/projects/1": { ...full, check: "make" },
  });
  const user = userEvent.setup();
  const { router } = renderAt("/projects/1/edit");
  const check = await screen.findByLabelText(/^Проверка \(check\)/);
  expect((screen.getByLabelText(/^Название/) as HTMLInputElement).value).toBe("alpha");
  expect((screen.getByLabelText(/^Команды для модели/) as HTMLTextAreaElement).value).toBe("npm test");
  await user.click(screen.getByRole("button", { name: /Проверка и команды/ }));
  await user.type(check, "make");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/projects"));
  const patch = calls.find((c) => c.method === "PATCH");
  expect(patch?.url).toBe("/api/projects/1");
  expect(patch?.body).toEqual({ check: "make" });
});

test("правка: пробный check по полям и перенос kit", async () => {
  const full = project({ id: 1, name: "alpha", path: "/work/alpha", check: "npm test" });
  let kit: Response | (() => Response) = () => json({ error: "not_found", message: "В /work/alpha нет доски kit (sheberhana/)" }, 404);
  const { calls } = api({
    "GET /api/projects/1": full,
    "POST /api/projects/try-check": tryCheckResult(),
    "POST /api/projects/1/import-kit": () => (typeof kit === "function" ? kit() : kit),
    "GET /api/projects/1/git-guard": guardView(),
  });
  const user = userEvent.setup();
  renderAt("/projects/1/edit");
  const check = await screen.findByLabelText(/^Проверка \(check\)/);
  await user.click(screen.getByRole("button", { name: /Проверка и команды/ }));
  await user.clear(check);
  await user.type(check, "make");
  await user.click(screen.getByRole("button", { name: /Проверить команду check сейчас/ }));
  await screen.findByText(/прошла · код 0/);
  expect(posts(calls, "/api/projects/try-check")[0]!.body).toEqual({ path: "/work/alpha", check: "make" });
  await user.click(screen.getByRole("button", { name: /Репозиторий/ }));

  await user.click(screen.getByRole("button", { name: "Перенести задачи из доски kit" }));
  expect(await screen.findByText("В /work/alpha нет доски kit (sheberhana/)")).toBeTruthy();

  kit = json(kitImportResult({ imported: [] }));
  await user.click(screen.getByRole("button", { name: "Перенести задачи из доски kit" }));
  expect(await screen.findByText(/Перенесено задач: 0, пропущено: 1/)).toBeTruthy();
  expect(screen.getByText(/— уже есть/)).toBeTruthy();
  expect(calls.some((c) => c.method === "PATCH")).toBe(false);
});

const ORIGIN = { key: "remote.origin.url", value: "https://github.com/me/new.git", hash: "h-new" };
const OLD_ORIGIN = { key: "remote.origin.url", value: "https://github.com/me/old.git", hash: "h-old" };
const guardView = (over: Record<string, unknown> = {}) => ({
  trusted: [OLD_ORIGIN],
  current: [OLD_ORIGIN],
  added: [],
  removed: [],
  trusted_at: "2026-12-04 02:36:00",
  trusted_auto: false,
  ...over,
});

test("правка: «Сторож git» показывает новую запись настройки git и подтверждает её", async () => {
  const changed = guardView({ current: [ORIGIN], added: [ORIGIN], removed: [OLD_ORIGIN] });
  const { calls, user } = await openEdit({}, {
    "GET /api/projects/1/git-guard": changed,
    "POST /api/projects/1/git-guard/accept": guardView({ trusted: [ORIGIN], current: [ORIGIN] }),
  });
  await user.click(screen.getByRole("button", { name: /Репозиторий/ }));
  expect(await screen.findByText("Появились записи, которых не было")).toBeTruthy();
  expect(screen.getByText("remote.origin.url = https://github.com/me/new.git")).toBeTruthy();
  expect(screen.getByText("remote.origin.url = https://github.com/me/old.git")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Подтвердить настройку git" }));
  await vi.waitFor(() => expect(posts(calls, "/api/projects/1/git-guard/accept")).toHaveLength(1));
  expect(await screen.findByText("Настройка git не менялась с подтверждения.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Подтвердить настройку git" })).toBeNull();
});

test("правка: «Сторож git» без изменений — кнопки нет; набор, запомненный сам, — просит посмотреть", async () => {
  const { user } = await openEdit({}, { "GET /api/projects/1/git-guard": guardView({ trusted_auto: true }) });
  await user.click(screen.getByRole("button", { name: /Репозиторий/ }));
  expect(await screen.findByText(/Набор запомнен сам при первой проверке/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Подтвердить настройку git" })).toBeTruthy();
});

async function openEdit(over: Parameters<typeof project>[0] = {}, extra: Record<string, unknown> = {}) {
  const full = project({ id: 1, name: "alpha", path: "/work/alpha", ...over });
  // имя проекта в пути шапки и во вкладке — из списка проектов, как в меню
  const mocked = api({ "GET /api/projects": [full], "GET /api/projects/1": full, "PATCH /api/projects/1": full, ...extra });
  const user = userEvent.setup();
  const view = renderAt("/projects/1/edit");
  await screen.findByLabelText(/^Название/);
  return { ...mocked, user, ...view };
}

const section = (user: User, name: RegExp) => user.click(screen.getByRole("button", { name }));

test.each(["npm run typecheck", ""])("быстрая проверка сохраняется и очищается: %s", async (value) => {
  const { user, calls } = await openEdit({ check_fast: "npm run lint" });
  await section(user, /^Проверка и команды/);
  const field = screen.getByLabelText("Быстрая проверка (у исполнителя)");
  expect((field as HTMLTextAreaElement).value).toBe("npm run lint");
  await user.clear(field);
  if (value) await user.type(field, value);
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ check_fast: value }));
});

test.each(["cd app && npm test", ""])("тесты при слиянии показываются, меняются и уходят в запросе: %s", async (value) => {
  const { user, calls } = await openEdit({ merge_check: "npm run old" });
  await section(user, /^Проверка и команды/);
  const field = screen.getByLabelText("Тесты при слиянии");
  expect((field as HTMLTextAreaElement).value).toBe("npm run old");
  await user.clear(field);
  if (value) await user.type(field, value);
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ merge_check: value }));
});

test.each([
  ["cd app && npm test", "cd app && npm test"],
  ["", undefined],
  ["   ", undefined],
])("мастер: тесты при слиянии %j уходят в POST как %j", async (typed, sent) => {
  const { calls } = api({
    "POST /api/projects/inspect": inspection({ kit: null }),
    "POST /api/projects": project({ id: 1 }),
  });
  const user = userEvent.setup();
  renderAt("/projects/new");
  await pickAlpha(user);
  await screen.findByLabelText(/^Название/);
  await user.click(screen.getByRole("button", { name: /Проверка и команды/ }));
  const field = screen.getByLabelText("Тесты при слиянии");
  if (typed) await user.type(field, typed);
  await user.click(screen.getByRole("button", { name: "Подключить" }));
  await screen.findByRole("link", { name: "Открыть доску" });
  const body = posts(calls, "/api/projects")[0]!.body as Record<string, unknown>;
  if (sent === undefined) expect("merge_check" in body).toBe(false);
  else expect(body.merge_check).toBe(sent);
});

test("тесты при слиянии: многострочная команда — ошибка «одна строка», запроса нет", async () => {
  const { user, calls } = await openEdit();
  await section(user, /^Проверка и команды/);
  const field = screen.getByLabelText("Тесты при слиянии");
  await user.type(field, "npm test{Enter}npm run lint");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  expect(await screen.findByText("Команда проверки — одна строка")).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(field));
  expect(calls.some((c) => c.method === "PATCH")).toBe(false);
});

test.each([
  [undefined, true],
  [true, false],
])("автоплей: переключатель в «Как работать» (было %s) — PATCH только с auto_start: %s", async (was, next) => {
  const { user, calls } = await openEdit(was === undefined ? {} : { auto_start: was });
  await section(user, /^Как работать/);
  const sw = screen.getByRole("switch", { name: "Автоплей — проект сам делает задачи из очереди" });
  expect(sw.getAttribute("aria-checked")).toBe(String(!next));
  await user.click(sw);
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ auto_start: next }));
});

test("клонирование в рабочую копию: показывает пути проекта, правит и очищает через PATCH", async () => {
  const { user, calls } = await openEdit({ clone_paths: ["node_modules", "app/node_modules"] });
  await section(user, /^Проверка и команды/);
  const field = screen.getByLabelText("Клонировать в рабочую копию") as HTMLTextAreaElement;
  expect(field.value).toBe("node_modules\napp/node_modules");
  expect(screen.getByText(/на macOS копия мгновенная/)).toBeTruthy();

  await user.clear(field);
  await user.type(field, "node_modules{Enter}.venv");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ clone_paths: ["node_modules", ".venv"] }));
});

test("команда подготовки: значение видно, неизменённая не уходит в PATCH, подсказка с примерами", async () => {
  const { user, calls } = await openEdit({ setup: "npm ci", check: "a" });
  await section(user, /^Проверка и команды/);
  const field = screen.getByLabelText("Команда подготовки worktree") as HTMLTextAreaElement;
  expect(field.value).toBe("npm ci");
  expect(screen.getByText(/предел 10 минут/)).toBeTruthy();
  expect(screen.getByText(/composer install/)).toBeTruthy();
  expect(screen.getByText(/\.env/)).toBeTruthy();
  await user.type(screen.getByLabelText(/^Проверка \(check\)/), "b");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ check: "ab" }));
});

test("команда подготовки: правка и многострочный ввод уходят в PATCH целиком", async () => {
  const { user, calls } = await openEdit({ setup: "npm ci" });
  await section(user, /^Проверка и команды/);
  const field = screen.getByLabelText("Команда подготовки worktree");
  await user.clear(field);
  await user.type(field, "npm ci{Enter}composer install");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ setup: "npm ci\ncomposer install" }));
});

test("команда подготовки: очистка уже заданного значения отправляет пустую строку", async () => {
  const { user, calls } = await openEdit({ setup: "npm ci" });
  await section(user, /^Проверка и команды/);
  await user.clear(screen.getByLabelText("Команда подготовки worktree"));
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ setup: "" }));
});

test("команда подготовки: отказ прав при сохранении виден, форма остаётся", async () => {
  const { user, calls } = await openEdit(
    { setup: "npm ci" },
    { "PATCH /api/projects/1": () => json({ error: "forbidden", message: "Нет прав менять команду подготовки" }, 403) },
  );
  await section(user, /^Проверка и команды/);
  const field = screen.getByLabelText("Команда подготовки worktree");
  await user.clear(field);
  await user.type(field, "make deps");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ setup: "make deps" }));
  expect(await screen.findByText(/Нет прав менять команду подготовки/)).toBeTruthy();
  expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
});

test("предпросмотр: поля из проекта, подсказка про {port}, PATCH с preview; пустая команда снимает предпросмотр", async () => {
  const { user, calls } = await openEdit({ preview: { command: "npm run dev -- --port {port}", url_path: "/a", pages: ["/a", "/b"] } });
  await section(user, /^Проверка и команды/);
  const command = screen.getByLabelText("Предпросмотр: команда dev-сервера") as HTMLInputElement;
  expect(command.value).toBe("npm run dev -- --port {port}");
  expect((screen.getByLabelText("Предпросмотр: путь страницы") as HTMLInputElement).value).toBe("/a");
  expect((screen.getByLabelText("Предпросмотр: страницы для снимков") as HTMLTextAreaElement).value).toBe("/a\n/b");
  expect(screen.getByText(/\{port\} заменяется выделенным портом/)).toBeTruthy();

  const pages = screen.getByLabelText("Предпросмотр: страницы для снимков");
  await user.clear(pages);
  await user.type(pages, "/projects");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() =>
    expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({
      preview: { command: "npm run dev -- --port {port}", url_path: "/a", pages: ["/projects"] },
    }),
  );
});

test("предпросмотр: путь без «/» — ошибка, запрос не уходит", async () => {
  const { user, calls } = await openEdit({ preview: { command: "npm run dev" } });
  await section(user, /^Проверка и команды/);
  await user.type(screen.getByLabelText("Предпросмотр: путь страницы"), "projects");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  expect(await screen.findByText(/Путь страницы начинается с «\/»/)).toBeTruthy();
  expect(calls.some((c) => c.method === "PATCH")).toBe(false);
});

test("клонирование в рабочую копию: очистка отправляет пустой список; абсолютный путь даёт ошибку", async () => {
  const { user, calls } = await openEdit({ clone_paths: ["node_modules"] });
  await section(user, /^Проверка и команды/);
  const field = screen.getByLabelText("Клонировать в рабочую копию");
  await user.clear(field);
  await user.type(field, "/abs/node_modules");
  await section(user, /^О проекте/);
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  expect(await screen.findByText(/нужен относительный путь внутри репозитория/)).toBeTruthy();
  expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  await waitFor(() => expect(document.activeElement).toBe(field));

  await user.clear(field);
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ clone_paths: [] }));
});

test("линзы проверки: показывает флажки и сложность проекта, отправляет PATCH с изменениями", async () => {
  const { user, calls } = await openEdit({ review_lenses: ["security", "tests"], review_lenses_from: "normal" });
  await section(user, /^Как работать/);
  const group = screen.getByRole("group", { name: "Линзы проверки" });
  const sec = within(group).getByRole("checkbox", { name: "Безопасность" });
  const err = within(group).getByRole("checkbox", { name: "Ошибки" });
  const tst = within(group).getByRole("checkbox", { name: "Тесты" });
  const from = within(group).getByLabelText("С какой сложности");

  expect(sec.getAttribute("aria-checked")).toBe("true");
  expect(err.getAttribute("aria-checked")).toBe("false");
  expect(tst.getAttribute("aria-checked")).toBe("true");
  expect(selectedValue(from)).toBe("normal");
  expect(await optionPairs(user, from)).toEqual([
    ["normal", "обычная"],
    ["hard", "сложная"],
  ]);

  await user.click(err);
  await user.click(tst);
  await pickOption(user, from, "hard");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() =>
    expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({
      review_lenses: ["security", "errors"],
      review_lenses_from: "hard",
    }),
  );
});

test("линзы проверки: снятие всех флажков выключает линзы (PATCH []), а пустой проект позволяет включить обратно", async () => {
  const { user, calls } = await openEdit({ review_lenses: ["security"], review_lenses_from: "hard" });
  await section(user, /^Как работать/);
  const group = screen.getByRole("group", { name: "Линзы проверки" });
  await user.click(within(group).getByRole("checkbox", { name: "Безопасность" }));
  expect(within(group).getByText(/линзы проверки выключены/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ review_lenses: [] }));

  cleanup();
  const second = await openEdit({ review_lenses: [], review_lenses_from: "hard" });
  await section(second.user, /^Как работать/);
  const group2 = screen.getByRole("group", { name: "Линзы проверки" });
  expect(within(group2).getByRole("checkbox", { name: "Безопасность" }).getAttribute("aria-checked")).toBe("false");
  expect(within(group2).getByRole("checkbox", { name: "Ошибки" }).getAttribute("aria-checked")).toBe("false");
  expect(within(group2).getByRole("checkbox", { name: "Тесты" }).getAttribute("aria-checked")).toBe("false");
  await second.user.click(within(group2).getByRole("checkbox", { name: "Тесты" }));
  await second.user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(second.calls.find((c) => c.method === "PATCH")?.body).toEqual({ review_lenses: ["tests"] }));
});

test("правка: заголовок вкладки и разделы навигации с отметками", async () => {
  const { user } = await openEdit({ description: "Трекер", check: "" });
  await waitFor(() => expect(document.title).toBe("Настройки — alpha — SHEBERHANA"));
  const nav = screen.getByRole("navigation", { name: "Разделы настроек" });
  const names = Array.from(nav.querySelectorAll("button")).map((b) => b.textContent);
  expect(names).toEqual([
    "О проектезаполнен",
    "Репозиторийзаполнен",
    "Проверка и командыпусто",
    "Правила для агентовпусто",
    "Как работатьзаполнен",
    "Модели",
  ]);
  await section(user, /^Правила для агентов/);
  expect(screen.getByText(/Пусто — агент следует только задаче/)).toBeTruthy();
  expect(screen.getByText("package-lock.json", { selector: "span" })).toBeTruthy();
});

test("правка: стек плашками — Enter добавляет, крестик убирает; PATCH с новыми полями", async () => {
  const { user, calls } = await openEdit({ description: "Трекер" });
  const stack = screen.getByLabelText("Стек");
  await user.type(stack, "TypeScript{Enter}");
  await user.type(stack, "React{Enter}");
  await user.click(screen.getByRole("button", { name: "Убрать «React» из стека" }));
  expect(screen.queryByRole("button", { name: "Убрать «React» из стека" })).toBeNull();
  await user.type(screen.getByLabelText(/^Текущая цель/), "Выпустить 1.0");
  await user.click(screen.getByRole("button", { name: "Добавить ссылку" }));
  await user.type(screen.getByLabelText("Подпись ссылки 1"), "Репозиторий");
  await user.type(screen.getByLabelText("Адрес ссылки 1"), "https://example.com/r");
  await section(user, /^Как работать/);
  await user.clear(screen.getByLabelText(/^Исполнителей одновременно/));
  await user.type(screen.getByLabelText(/^Исполнителей одновременно/), "4");
  await user.type(screen.getByLabelText(/^Потолок запуска/), "5");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
  expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({
    stack: ["TypeScript"],
    goal: "Выпустить 1.0",
    links: [{ label: "Репозиторий", url: "https://example.com/r" }],
    max_runners: 4,
    default_budget_usd: 5,
  });
});

test("пустые необязательные поля не мешают сохранению; пустая строка ссылки отбрасывается", async () => {
  const { user, calls } = await openEdit({ name: "alpha" });
  await user.click(screen.getByRole("button", { name: "Добавить ссылку" }));
  await user.type(screen.getByLabelText(/^Название/), "2");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
  expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ name: "alpha2" });
});

test("адрес без http(s):// — ошибка у поля, запрос не уходит, раздел открыт, фокус в поле", async () => {
  const { user, calls } = await openEdit();
  await user.click(screen.getByRole("button", { name: "Добавить ссылку" }));
  await user.type(screen.getByLabelText("Подпись ссылки 1"), "Сайт");
  await user.type(screen.getByLabelText("Адрес ссылки 1"), "example.com");
  await section(user, /^Как работать/);
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  expect(await screen.findByText("Адрес должен начинаться с http:// или https://")).toBeTruthy();
  expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Адрес ссылки 1")));
  expect(screen.getByRole("button", { name: /^О проекте/ }).getAttribute("aria-current")).toBe("true");
  expect(screen.getByRole("button", { name: /^О проекте/ }).textContent).toContain("есть ошибка");
});

test("файлы «только дописывать»: показывает пути проекта, правит через PATCH; плохой путь — ошибка у поля", async () => {
  const { user, calls } = await openEdit({ append_only: ["app/shared/src/index.ts"] });
  await section(user, /^Как работать/);
  const field = screen.getByLabelText("Файлы «только дописывать»") as HTMLTextAreaElement;
  expect(field.value).toBe("app/shared/src/index.ts");
  expect((screen.getByLabelText(/^Исполнителей одновременно/) as HTMLInputElement).max).toBe("10");

  await user.clear(field);
  await user.type(field, "/abs/path");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  expect(await screen.findByText("«/abs/path» — нужен относительный путь внутри репозитория")).toBeTruthy();
  expect(calls.some((c) => c.method === "PATCH")).toBe(false);

  await user.clear(field);
  await user.type(field, "CHANGELOG.md{Enter}docs/index.md");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ append_only: ["CHANGELOG.md", "docs/index.md"] }));
});

test.each(["0", "11"])("исполнителей %s — ошибка у поля, переключает на «Как работать»", async (value) => {
  const { user, calls } = await openEdit();
  await user.click(screen.getByRole("button", { name: /^Как работать/ }));
  const field = screen.getByLabelText(/^Исполнителей одновременно/);
  await user.clear(field);
  await user.type(field, value);
  await section(user, /^О проекте/);
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  expect(await screen.findByText("Число исполнителей — целое от 1 до 10")).toBeTruthy();
  expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  await waitFor(() => expect(document.activeElement).toBe(field));
  expect(screen.getByRole("button", { name: /^Как работать/ }).getAttribute("aria-current")).toBe("true");
});

test("ошибка в «Проверка и команды» при открытом «О проекте» открывает нужный раздел", async () => {
  const { user, calls } = await openEdit();
  await section(user, /^Проверка и команды/);
  const check = screen.getByLabelText(/^Проверка \(check\)/);
  await user.type(check, "npm test{Enter}npm run lint");
  await section(user, /^О проекте/);
  expect(screen.getByRole("button", { name: /^О проекте/ }).getAttribute("aria-current")).toBe("true");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  expect(await screen.findByText("Команда проверки — одна строка")).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Проверка и команды/ }).getAttribute("aria-current")).toBe("true");
  await waitFor(() => expect(document.activeElement).toBe(check));
  expect(calls.some((c) => c.method === "PATCH")).toBe(false);
});

test("правка: блок «Готовность проекта» со ссылками на исправление", async () => {
  await openEdit(
    {},
    { "GET /api/projects/overview": [projectOverview({ id: 1, readiness: readiness(["description", "kb"]) })] },
  );
  const block = await screen.findByRole("region", { name: "Готовность проекта" });
  expect(within(block).getByText("готово 4 из 6")).toBeTruthy();
  expect(within(block).getByRole("link", { name: "Добавить описание" }).getAttribute("href")).toBe("/projects/1/edit?section=about");
  expect(within(block).getByRole("link", { name: "Заполнить базу знаний" }).getAttribute("href")).toBe("/p/1/kb");
  expect(within(block).queryByRole("link", { name: "Добавить агентов" })).toBeNull();
});

test("ссылка ?section=check открывает раздел «Проверка и команды»", async () => {
  api({ "GET /api/projects/1": project({ id: 1 }) });
  renderAt("/projects/1/edit?section=check");
  await screen.findByLabelText(/^Проверка \(check\)/);
  expect(screen.getByRole("button", { name: /^Проверка и команды/ }).getAttribute("aria-current")).toBe("true");
});

test("шаг 1: индикатор шагов, «Что нашли» не текущий", async () => {
  api();
  renderAt("/projects/new");
  expect(await screen.findByText("Шаг 1 из 2 · Папка")).toBeTruthy();
  expect(document.querySelector('[aria-current="step"]')?.textContent).toContain("Папка");
  expect(screen.getAllByRole("heading", { name: "Подключить проект" })).toHaveLength(1);
});

test("уже подключён — alert с ролью alert", async () => {
  api({ "POST /api/projects/inspect": inspection({ connected: { id: 7, name: "alpha", archived: false } }) });
  const user = userEvent.setup();
  renderAt("/projects/new");
  await pickAlpha(user);
  const link = await screen.findByRole("link", { name: "«alpha»" });
  expect(link.closest('[role="alert"]')).toBeTruthy();
});

test("без старых стилей: нет css-файлов, src/ui и классов project-form-*, ui-btn", () => {
  for (const f of ["ProjectFormPage.tsx", "ProjectFields.tsx", "KitImportPanel.tsx", "FolderPicker.tsx", "CheckTryPanel.tsx"]) {
    const text = readFileSync(new URL(f, import.meta.url), "utf8");
    expect(text, f).not.toMatch(/project-form|project-picker|ui-btn|\.css"|\/ui\/index/);
  }
});

test("правка: «Слияние: локально / через PR на GitHub» шлёт merge_mode; ошибка gh показывается у поля", async () => {
  const { user, calls } = await openEdit(
    { merge_mode: "local" },
    {
      "PATCH /api/projects/1": () =>
        json({ error: "bad_request", message: "Error: Режим PR недоступен: установите gh и выполните gh auth login." }, 400),
    },
  );
  await section(user, /^Как работать/);
  const select = screen.getByLabelText("Слияние");
  expect(selectedValue(select)).toBe("local");
  expect(await optionLabels(user, select)).toEqual(["локально", "через PR на GitHub"]);
  await pickOption(user, select, "pr");
  await section(user, /^О проекте/);
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ merge_mode: "pr" }));
  expect(await screen.findByText(/Режим PR недоступен: установите gh и выполните gh auth login\./)).toBeTruthy();
  expect(select.getAttribute("aria-invalid")).toBe("true");
  expect(screen.getByRole("button", { name: /^Как работать/ }).getAttribute("aria-current")).toBe("true");
  await waitFor(() => expect(document.activeElement).toBe(select));
  expect(screen.queryByRole("alert")).toBeNull();
  // смена значения снимает ошибку с поля
  await pickOption(user, select, "local");
  expect(select.getAttribute("aria-invalid")).toBeNull();
});

test("мастер: выбор режима PR уходит в POST /api/projects; ошибка gh — у поля", async () => {
  const { calls } = api({
    "POST /api/projects/inspect": inspection({ kit: null }),
    "POST /api/projects": () =>
      json({ error: "bad_request", message: "Режим PR недоступен: установите gh и выполните gh auth login." }, 400),
  });
  const user = userEvent.setup();
  renderAt("/projects/new");
  await pickAlpha(user);
  await screen.findByLabelText(/^Название/);
  await user.click(screen.getByRole("button", { name: /^Как работать/ }));
  const select = screen.getByLabelText("Слияние") as HTMLSelectElement;
  await pickOption(user, select, "pr");
  await user.click(screen.getByRole("button", { name: "Подключить" }));
  await waitFor(() => expect(posts(calls, "/api/projects")[0]?.body).toMatchObject({ merge_mode: "pr" }));
  expect(await screen.findByText(/Режим PR недоступен/)).toBeTruthy();
  expect(select.getAttribute("aria-invalid")).toBe("true");
  expect(screen.queryByRole("alert")).toBeNull();
});

// Форма мастера большая: запросы по роли с именем на всё дерево под нагрузкой
// тянутся секундами, поэтому блок черновика и раздел ищем селектором и текстом.
function draftBlock(): HTMLElement | null {
  return document.querySelector<HTMLElement>('section[aria-label="Черновик правил"]');
}

async function openRulesSection(user: User): Promise<HTMLElement> {
  const nav = document.querySelector<HTMLElement>('nav[aria-label="Разделы настроек"]')!;
  const tab = within(nav).getByText("Правила для агентов").closest("button")!;
  await user.click(tab);
  return tab;
}

test("мастер: черновик WORKFLOW.md виден только в разделе «Правила для агентов» и копируется", async () => {
  const text = "---\ndone: []\n---\nЧерновик правил";
  const { calls } = api({ "POST /api/projects/inspect": inspection({ workflow_draft: text }) });
  const user = userEvent.setup();
  renderAt("/projects/new");
  await pickAlpha(user);
  await screen.findByLabelText(/^Название/);
  expect(draftBlock()).toBeNull();
  await openRulesSection(user);
  const draft = await waitFor(() => {
    const el = draftBlock();
    if (!el) throw new Error("нет блока «Черновик правил»");
    return el;
  });
  expect(draft.querySelector("pre")!.textContent).toBe(text);
  await user.click(within(draft).getByText("Скопировать"));
  expect(await within(draft).findByText("Скопировано")).toBeTruthy();
  expect(await navigator.clipboard.readText()).toBe(text);
  // По желанию: копирование ничего не отправляет на сервис.
  expect(calls.filter((c) => c.method !== "GET").map((c) => c.url)).toEqual(["/api/projects/inspect"]);
});

test("мастер: осмотр не дал черновик (файл правил уже есть) — блока черновика нет", async () => {
  api({ "POST /api/projects/inspect": inspection() });
  const user = userEvent.setup();
  renderAt("/projects/new");
  await pickAlpha(user);
  await screen.findByLabelText(/^Название/);
  const tab = await openRulesSection(user);
  expect(tab.getAttribute("aria-current")).toBe("true");
  expect(draftBlock()).toBeNull();
});

test("правка снаружи (помощник, «Разрешить»): нетронутая форма берёт новые правила, правленая владельцем — остаётся его", async () => {
  api({ "GET /api/projects/1": project({ id: 1 }) });
  const user = userEvent.setup();
  const view = renderAt("/projects/1/edit?section=rules");
  const field = (await screen.findByLabelText(/^Правила/, { selector: "textarea" })) as HTMLTextAreaElement;
  expect(field.value).toBe("");

  // проект поменяли снаружи — форма не тронута: показывает новое
  view.client.setQueryData(["projects", 1], project({ id: 1, rules: "1. Тесты рядом с кодом." }));
  await waitFor(() => expect(field.value).toBe("1. Тесты рядом с кодом."));

  // владелец начал править — следующая правка снаружи его текст не затирает
  await user.type(field, " Своё.");
  view.client.setQueryData(["projects", 1], project({ id: 1, rules: "2. Другое." }));
  await new Promise((r) => setTimeout(r, 50));
  expect(field.value).toBe("1. Тесты рядом с кодом. Своё.");
});
