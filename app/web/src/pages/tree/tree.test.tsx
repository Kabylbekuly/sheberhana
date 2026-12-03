import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, configure, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ProjectTree, TreeFile, TreeFileDetail } from "@sheberhana/shared";
import { json, mockApi } from "../../test/helpers.tsx";
import { renderLegacyAt as renderAt } from "../../test/legacy-pages.tsx";
import { dashboard, dashboardProject, engineInfo, project, task } from "../../test/fixtures.ts";
import { passport } from "../passport/fixtures.ts";

configure({ asyncUtilTimeout: 5000 });

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function file(path: string, over: Partial<TreeFile> = {}): TreeFile {
  return {
    path,
    size: 1200,
    lines: 40,
    now: { active: [], new: [] },
    history: { count: 0, last: null },
    zones: [],
    ...over,
  };
}

const SAMPLE_TREE: ProjectTree = {
  branch: "main",
  sha: "a".repeat(40),
  truncated: false,
  total: 5,
  files: [
    file("app/web/App.tsx", {
      size: 24_000,
      lines: 620,
      now: { active: [{ id: "SPR-40-WEB-TREE", status: "work", owner: "auto-3" }], new: [] },
      history: { count: 8, last: "2026-11-30T10:00:00Z" },
      zones: ["conflict_zone"],
    }),
    file("app/web/routes.tsx", {
      size: 4_500,
      lines: 120,
      now: { active: [], new: [{ id: "SPR-40-WEB-NEXT", status: "new" }] },
      history: { count: 2, last: "2026-11-28T09:00:00Z" },
      zones: ["append_only"],
    }),
    file("app/server/index.ts", {
      size: 2_000,
      lines: 55,
      now: { active: [], new: [] },
      history: { count: 4, last: "2026-11-29T12:00:00Z" },
      zones: [],
    }),
    file("assets/logo.png", {
      size: 51_200,
      lines: null,
      now: { active: [], new: [] },
      history: { count: 0, last: null },
      zones: [],
    }),
    file("README.md", {
      size: 900,
      lines: 25,
      now: { active: [], new: [] },
      history: { count: 1, last: "2026-11-15T08:00:00Z" },
      zones: [],
    }),
  ],
};

const APP_DETAIL: TreeFileDetail = {
  path: "app/web/App.tsx",
  exists: true,
  size: 24_000,
  lines: 620,
  zones: ["conflict_zone"],
  now: {
    active: [{ id: "SPR-40-WEB-TREE", title: "Дерево файлов", status: "work", owner: "auto-3" }],
    new: [{ id: "SPR-41-WEB-POLISH", title: "Полировка дерева", status: "new" }],
  },
  history: [
    { id: "SPR-10-WEB-INIT", title: "Каркас сайта", merged_at: "2026-11-20T12:00:00Z", status: "done" },
    { id: "SPR-20-WEB-NAV", title: "Навигация", merged_at: "2026-11-25T15:30:00Z", status: "done" },
  ],
};

const ACTIVE_TASK = task({ id: "SPR-40-WEB-TREE", title: "Дерево файлов", status: "work", owner: "auto-3" });

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "sheberhana" })],
    "GET /api/projects/1": project({ id: 1, name: "sheberhana" }),
    "GET /api/projects/1/summary": {
      waiting: { count: 0, top3: [] },
      live: [],
      stuck: { count: 0, top3: [] },
      plan: null,
      merged_7d: 0,
      cost_today: 0,
      cost_7d: 0,
      estimates_alert: null,
    },
    "GET /api/dashboard": dashboard({ projects: [dashboardProject({ id: 1, name: "sheberhana" })] }),
    "GET /api/projects/1/passport": passport({ name: "sheberhana" }),
    "GET /api/projects/1/tree": SAMPLE_TREE,
    "GET /api/projects/1/tree/file?path=app%2Fweb%2FApp.tsx": APP_DETAIL,
    "GET /api/projects/1/tasks": [ACTIVE_TASK],
    "GET /api/projects/1/tasks/SPR-40-WEB-TREE": { ...ACTIVE_TASK, body: "Описание дерева", events: [] },
    "GET /api/projects/1/tasks?parent=SPR-40-WEB-TREE": [],
    "GET /api/projects/1/tasks/SPR-40-WEB-TREE/links": { links: [], backlinks: [] },
    "GET /api/projects/1/runners": [],
    "GET /api/engines": [engineInfo()],
    "POST /api/routing/estimate": { level: "normal", reason: "обычная задача" },
    ...over,
  });
}

const rowByPath = (p: string) => document.querySelector<HTMLElement>(`[data-path="${p}"]`);

test("вкладка по ?tab=tree, сворачиваемое дерево и сводка по папке", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/p/1/overview?tab=tree");

  expect(screen.getByRole("tab", { name: "Дерево" }).getAttribute("aria-selected")).toBe("true");
  // в главном меню пункта «Дерево» нет
  const nav = await screen.findByRole("navigation", { name: "Разделы" });
  expect(within(nav).queryByRole("link", { name: "Дерево" })).toBeNull();

  await waitFor(() => expect(rowByPath("app")).not.toBeNull());
  // корневые элементы видны, а вложенные не рисуются, пока папка свёрнута
  expect(rowByPath("README.md")).not.toBeNull();
  expect(rowByPath("app/web")).toBeNull();
  expect(rowByPath("app/web/App.tsx")).toBeNull();

  // сводка по папке app/: 1 занят (App.tsx), меняли 14 раз (8+2+4), 3 файла
  const appDir = rowByPath("app")!;
  expect(appDir.dataset.activeFiles).toBe("1");
  expect(appDir.dataset.historyChanges).toBe("14");
  const summary = appDir.querySelector("[data-slot=dir-summary]")!.textContent!;
  expect(summary).toContain("занято 1");
  expect(summary).toContain("меняли 14 раз");
  expect(summary).toContain("3 файла");

  // раскрываем app/ → видим app/web и app/server, но файлы внутри app/web ещё скрыты
  await user.click(within(appDir).getByRole("button", { name: /app\// }));
  expect(rowByPath("app/web")).not.toBeNull();
  expect(rowByPath("app/server")).not.toBeNull();
  expect(rowByPath("app/web/App.tsx")).toBeNull();

  // сводка по app/web/: занято 1, меняли 10 раз (8+2), 2 файла
  const webSummary = rowByPath("app/web")!.querySelector("[data-slot=dir-summary]")!.textContent!;
  expect(webSummary).toContain("занято 1");
  expect(webSummary).toContain("меняли 10 раз");
  expect(webSummary).toContain("2 файла");

  // раскрываем app/web/ → видим файлы
  await user.click(within(rowByPath("app/web")!).getByRole("button", { name: /web\// }));
  expect(rowByPath("app/web/App.tsx")).not.toBeNull();
  expect(rowByPath("app/web/routes.tsx")).not.toBeNull();

  // сворачиваем app/ обратно → вложенные исчезают
  await user.click(within(rowByPath("app")!).getByRole("button", { name: /app\// }));
  expect(rowByPath("app/web")).toBeNull();
  expect(rowByPath("app/web/App.tsx")).toBeNull();
});

test("четыре слоя («Сейчас», «История», «Зоны», «Размер») и фильтр по пути", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/p/1/overview?tab=tree");

  await waitFor(() => expect(rowByPath("app")).not.toBeNull());
  // раскрываем app/web/ и assets/
  await user.click(within(rowByPath("app")!).getByRole("button", { name: /app\// }));
  await user.click(within(rowByPath("app/web")!).getByRole("button", { name: /web\// }));
  await user.click(within(rowByPath("assets")!).getByRole("button", { name: /assets\// }));

  // 1. Слой «Сейчас» по умолчанию: активная задача выделена, новая — бледнее
  const appRow = rowByPath("app/web/App.tsx")!;
  const routesRow = rowByPath("app/web/routes.tsx")!;
  expect(appRow.dataset.held).toBe("active");
  expect(within(appRow).getByText("SPR-40-WEB-TREE").dataset.taskKind).toBe("active");
  expect(routesRow.dataset.held).toBe("new");
  expect(within(routesRow).getByText("SPR-40-WEB-NEXT").dataset.taskKind).toBe("new");
  expect(rowByPath("README.md")!.dataset.held).toBe("none");

  // 2. Слой «История»: тепловая заливка по числу влитых задач (max = 8)
  await user.click(screen.getByRole("radio", { name: "История" }));
  expect(rowByPath("app/web/App.tsx")!.dataset.heat).toBe("4");
  expect(rowByPath("app/web/App.tsx")!.textContent).toContain("8 задач");
  expect(rowByPath("app/web/routes.tsx")!.dataset.heat).toBe("1");
  expect(rowByPath("app/web/routes.tsx")!.textContent).toContain("2 задачи");
  expect(rowByPath("assets/logo.png")!.dataset.heat).toBe("0");

  // 3. Слой «Зоны»: конфликтные и «только дописывать»
  await user.click(screen.getByRole("radio", { name: "Зоны" }));
  expect(within(rowByPath("app/web/App.tsx")!).getByText("Конфликтная")).toBeTruthy();
  expect(within(rowByPath("app/web/routes.tsx")!).getByText("Только дописывать")).toBeTruthy();

  // 4. Слой «Размер»: строки, > 500 — предупреждение, двоичные — байты
  await user.click(screen.getByRole("radio", { name: "Размер" }));
  expect(rowByPath("app/web/App.tsx")!.dataset.large).toBe("true");
  expect(rowByPath("app/web/App.tsx")!.textContent).toContain("620 строк");
  expect(rowByPath("app/web/routes.tsx")!.dataset.large).toBeUndefined();
  expect(rowByPath("app/web/routes.tsx")!.textContent).toContain("120 строк");
  expect(rowByPath("assets/logo.png")!.textContent).toContain("50 КБ");

  // 5. Фильтр по пути: находит вложенный файл, скрывает остальные; пустой результат — сброс
  const filterInput = screen.getByLabelText("Фильтр по пути");
  await user.type(filterInput, "server/");
  expect(rowByPath("app/server/index.ts")).not.toBeNull();
  expect(rowByPath("app/web/App.tsx")).toBeNull();
  expect(rowByPath("README.md")).toBeNull();

  await user.clear(filterInput);
  await user.type(filterInput, "nonexistent");
  expect(screen.getByText("Ничего не найдено")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Сбросить фильтр" }));
  expect(rowByPath("README.md")).not.toBeNull();
});

test("панель файла со списками задач и переходом в панель задачи", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/overview?tab=tree");

  await waitFor(() => expect(rowByPath("app")).not.toBeNull());
  await user.click(within(rowByPath("app")!).getByRole("button", { name: /app\// }));
  await user.click(within(rowByPath("app/web")!).getByRole("button", { name: /web\// }));
  await user.click(within(rowByPath("app/web/App.tsx")!).getByRole("button", { name: "App.tsx" }));

  const panel = await screen.findByLabelText("Сведения о файле");
  await waitFor(() => expect(within(panel).getByText("Дерево файлов")).toBeTruthy());

  // кто держит сейчас: активная и новая задачи
  const nowSection = panel.querySelector<HTMLElement>("[data-section=now]")!;
  expect(within(nowSection).getByText("SPR-40-WEB-TREE")).toBeTruthy();
  expect(within(nowSection).getByText("auto-3")).toBeTruthy();
  expect(within(nowSection).getByText("Полировка дерева")).toBeTruthy();

  // история изменений: влитые задачи
  const historySection = panel.querySelector<HTMLElement>("[data-section=history]")!;
  expect(within(historySection).getByText("Каркас сайта")).toBeTruthy();
  expect(within(historySection).getByText("Навигация")).toBeTruthy();
  expect(within(historySection).getByRole("link", { name: "Каркас сайта" }).getAttribute("href")).toBe(
    "/p/1/tasks/SPR-10-WEB-INIT",
  );

  // клик по ссылке открывает панель задачи поверх «Проекта», Esc возвращает назад
  await user.click(within(nowSection).getByRole("link", { name: "Дерево файлов" }));
  const taskDialog = await screen.findByRole("dialog");
  expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-40-WEB-TREE");
  expect(await within(taskDialog).findByText("Описание дерева")).toBeTruthy();

  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(router.state.location.pathname).toBe("/p/1/overview");
  expect(router.state.location.search).toBe("?tab=tree");
});

test("выбор файлов и папок → «Новая задача с этими файлами» открывает форму с заполненным scope", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/overview?tab=tree");

  await waitFor(() => expect(rowByPath("app")).not.toBeNull());
  const createBtn = screen.getByRole("button", { name: "Новая задача с этими файлами" });
  expect((createBtn as HTMLButtonElement).disabled).toBe(true);

  // раскрываем app/ и выбираем файл внутри app/web/, потом саму папку app/web/ — файл поглощается папкой
  await user.click(within(rowByPath("app")!).getByRole("button", { name: /app\// }));
  await user.click(within(rowByPath("app/web")!).getByRole("button", { name: /web\// }));
  await user.click(screen.getByLabelText("Выбрать файл app/web/App.tsx"));
  await user.click(screen.getByLabelText("Выбрать папку app/web/"));
  await user.click(screen.getByLabelText("Выбрать файл README.md"));

  expect(document.querySelector("[data-slot=selected-count]")?.textContent).toBe("Выбрано: 2");
  expect((createBtn as HTMLButtonElement).disabled).toBe(false);

  await user.click(createBtn);
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/tasks/new"));
  const scopeField = (await screen.findByLabelText("Какие файлы можно менять")) as HTMLTextAreaElement;
  expect(scopeField.value).toBe("app/web/\nREADME.md");
});

test("truncated предупреждение, ошибка с повтором, пустой репозиторий и тысячи файлов по требованию", async () => {
  // 1. Ошибка загрузки → повтор
  let fail = true;
  api({
    "GET /api/projects/1/tree": () =>
      fail
        ? json({ error: "internal", message: "сбой git" }, 500)
        : json({ ...SAMPLE_TREE, truncated: true, total: 25_400 }),
  });
  const user = userEvent.setup();
  renderAt("/p/1/overview?tab=tree");
  expect(await screen.findByRole("button", { name: /Повторить/ })).toBeTruthy();

  fail = false;
  await user.click(screen.getByRole("button", { name: /Повторить/ }));
  const trunc = await waitFor(() => {
    const el = document.querySelector<HTMLElement>("[data-slot=tree-truncated]");
    expect(el).not.toBeNull();
    return el!;
  });
  expect(trunc.textContent).toMatch(/показаны первые 20 000 файлов/i);
  cleanup();

  // 2. Пустой репозиторий
  api({ "GET /api/projects/1/tree": { branch: "main", sha: "b".repeat(40), truncated: false, total: 0, files: [] } });
  renderAt("/p/1/overview?tab=tree");
  expect(await screen.findByText("В репозитории нет файлов")).toBeTruthy();
  cleanup();

  // 3. Тысячи файлов: свёрнутые папки не рисуют детей, большая папка показывает порцию с кнопкой «Показать ещё»
  const many: TreeFile[] = [];
  for (let i = 0; i < 600; i++) many.push(file(`big/file-${String(i).padStart(4, "0")}.ts`));
  for (let i = 0; i < 600; i++) many.push(file(`other/file-${String(i).padStart(4, "0")}.ts`));
  api({ "GET /api/projects/1/tree": { branch: "main", sha: "c".repeat(40), truncated: false, total: many.length, files: many } });
  renderAt("/p/1/overview?tab=tree");
  await waitFor(() => expect(rowByPath("big")).not.toBeNull());
  // в DOM только 2 корневые папки из 1200 файлов
  expect(document.querySelectorAll("[role=treeitem]").length).toBe(2);

  await user.click(within(rowByPath("big")!).getByRole("button", { name: /big\// }));
  // порция 250 строк, не все 602 сразу
  expect(document.querySelectorAll("[role=treeitem]").length).toBe(250);
  expect(screen.getByRole("button", { name: /Показать ещё/ })).toBeTruthy();
});
