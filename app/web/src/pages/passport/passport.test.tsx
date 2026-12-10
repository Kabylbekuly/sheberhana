import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, configure, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Passport, ProjectSummary } from "@sheberhana/shared";
import { json, mockApi, sent, renderAt } from "../../test/helpers.tsx";
import { dashboard, dashboardProject, project } from "../../test/fixtures.ts";
import { passport, passportDraft } from "./fixtures.ts";
import { fieldPatch, freshnessText } from "./text.ts";

configure({ asyncUtilTimeout: 5000 });

// В приложении /p/:pid/overview ведёт на доску (SPR-85); страница сохранена, здесь подключаем её обратно.
vi.mock("../project-overview/route.tsx", async () => {
  const { ProjectOverviewPage } = await import("../project-overview/ProjectOverviewPage.tsx");
  const { createElement } = await import("react");
  return { route: { path: "p/:pid/overview", element: createElement(ProjectOverviewPage) }, routes: undefined };
});

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SUMMARY: ProjectSummary = {
  waiting: { count: 0, top3: [] },
  live: [],
  stuck: { count: 0, top3: [] },
  plan: null,
  merged_7d: 0,
  cost_today: 0,
  cost_7d: 0,
  estimates_alert: null,
};

/** `YYYY-MM-DD HH:MM` местного времени `days` дней назад. */
function daysAgo(days: number): string {
  const d = new Date(Date.now() - days * 86400_000 - 60_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Заполненный паспорт, как у sheberhana. */
const FULL = passport({
  description: "Трекер задач для агентов",
  stack: ["TypeScript", "React", "SQLite"],
  goal: "Выпустить v0.1",
  rules: "Миграции только вперёд",
  links: [{ label: "Репозиторий", url: "https://example.com/sheberhana" }],
  commands: { check: "npm test", check_fast: "npm run check:affected", setup: "npm ci" },
  workflow: {
    exists: true,
    branch: "main",
    done: ["npm test в app/ проходит", "новые зависимости названы"],
    protected: ["app/server/src/token.ts", ".github/"],
    errors: [],
  },
  conflict_zones: ["app/shared/src/index.ts"],
  freshness: { updated: daysAgo(3), merged_since: 4 },
});

function api(p: Passport, over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } },
    "GET /api/projects": [project({ id: 1, name: "sheberhana" })],
    "GET /api/projects/1": project({ id: 1, name: "sheberhana", description: p.description }),
    "GET /api/projects/1/summary": SUMMARY,
    "GET /api/dashboard": dashboard({ projects: [dashboardProject({ id: 1, name: "sheberhana" })] }),
    "GET /api/projects/1/passport": p,
    ...over,
  });
}

const card = () =>
  waitFor(() => {
    const el = document.querySelector("[data-block=passport]") as HTMLElement | null;
    expect(el?.querySelector("[data-part], [data-slot=passport-empty]")).toBeTruthy();
    return el!;
  });
const slot = (name: string) => document.querySelector(`[data-slot=${name}]`) as HTMLElement | null;

test("карточка паспорта на «Сводке» под сводкой и «Кто сейчас работает»: поля, команды, WORKFLOW.md с подписью, конфликтные зоны, давность", async () => {
  api(FULL);
  renderAt("/p/1/overview");
  const el = await card();
  // наверху — сводка и кто работает, паспорт ниже
  await waitFor(() => {
    const blocks = [...document.querySelectorAll("[role=tabpanel] [data-block]")].map((b) => b.getAttribute("data-block"));
    expect(blocks.indexOf("live")).toBeGreaterThanOrEqual(0);
    expect(blocks.indexOf("passport")).toBeGreaterThan(blocks.indexOf("live"));
  });

  const c = within(el);
  expect(c.getByText("Трекер задач для агентов")).toBeTruthy();
  expect(within(slot("passport-stack")!).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["TypeScript", "React", "SQLite"]);
  expect(c.getByText("Выпустить v0.1")).toBeTruthy();
  expect(c.getByText("Миграции только вперёд")).toBeTruthy();
  expect(c.getByRole("link", { name: "Репозиторий" }).getAttribute("href")).toBe("https://example.com/sheberhana");
  expect(c.getByText("npm run check:affected")).toBeTruthy();

  const wf = slot("passport-workflow")!;
  const done = wf.querySelector("[data-part=done]") as HTMLElement;
  expect(done.textContent).toContain("из .sheberhana/WORKFLOW.md");
  expect(within(done).getAllByRole("listitem")).toHaveLength(2);
  const prot = wf.querySelector("[data-part=protected]") as HTMLElement;
  expect(prot.textContent).toContain("из .sheberhana/WORKFLOW.md");
  expect(prot.textContent).toContain("app/server/src/token.ts");
  // только чтение: правки у «Готово, когда» и защищённых путей нет
  expect(within(wf).queryByRole("button")).toBeNull();
  expect(el.querySelector("[data-part=conflict-zones]")?.textContent).toContain("app/shared/src/index.ts");

  expect(slot("passport-freshness")?.textContent).toBe("изменён 3 дня назад · влито 4 задачи с тех пор");
  expect(slot("passport-stale")).toBeNull();
});

test("WORKFLOW.md нет в ветке — так и сказано", async () => {
  api({ ...FULL, workflow: { exists: false, branch: "main", done: [], protected: [], errors: [] } });
  renderAt("/p/1/overview");
  await card();
  expect(slot("passport-workflow")?.textContent).toContain("Файла .sheberhana/WORKFLOW.md в ветке main нет");
});

test("правка поля на месте: сохранение по кнопке шлёт PATCH проекта и перечитывает паспорт", async () => {
  let current = FULL;
  const { calls } = api(FULL, {
    "GET /api/projects/1/passport": () => json(current),
    "PATCH /api/projects/1": async (req: Request) => {
      const body = (await req.json()) as Partial<Pick<Passport, "goal" | "stack">>;
      current = { ...current, ...body };
      return json(project({ id: 1, name: "sheberhana", ...body }));
    },
  });
  const user = userEvent.setup();
  renderAt("/p/1/overview");
  const el = await card();

  await user.click(within(el).getByRole("button", { name: "Изменить: Текущая цель" }));
  const box = within(el).getByRole("textbox", { name: "Текущая цель" });
  expect((box as HTMLTextAreaElement).value).toBe("Выпустить v0.1");
  await user.clear(box);
  await user.type(box, "Выпустить v0.2");
  await user.click(within(el).getByRole("button", { name: "Сохранить" }));

  await waitFor(() => expect(within(el).queryByRole("textbox")).toBeNull());
  expect(sent(calls, "PATCH", "/api/projects/1").map((c) => c.body)).toEqual([{ goal: "Выпустить v0.2" }]);
  expect(await within(el).findByText("Выпустить v0.2")).toBeTruthy();

  // стек — через запятую в метки
  await user.click(within(el).getByRole("button", { name: "Изменить: Стек" }));
  const stack = within(el).getByRole("textbox", { name: "Стек" });
  await user.clear(stack);
  await user.type(stack, "Go, Postgres");
  await user.click(within(el).getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(sent(calls, "PATCH", "/api/projects/1").at(-1)?.body).toEqual({ stack: ["Go", "Postgres"] }));
});

test("правка поля: ошибка сохранения — рядом с полем, редактор не закрывается", async () => {
  const { calls } = api(FULL, {
    "PATCH /api/projects/1": () => json({ error: "bad_request", message: "Слишком длинное описание" }, 400),
  });
  const user = userEvent.setup();
  renderAt("/p/1/overview");
  const el = await card();
  await user.click(within(el).getByRole("button", { name: "Изменить: Описание" }));
  const box = within(el).getByRole("textbox", { name: "Описание" });
  await user.type(box, "!");
  await user.click(within(el).getByRole("button", { name: "Сохранить" }));

  const field = el.querySelector("[data-field=description]") as HTMLElement;
  await waitFor(() => expect(field.querySelector("[data-slot=field-error]")?.textContent).toBe("Не сохранено: Слишком длинное описание"));
  expect(box.getAttribute("aria-invalid")).toBe("true");
  expect((box as HTMLTextAreaElement).value).toBe("Трекер задач для агентов!");
  expect(sent(calls, "PATCH", "/api/projects/1")).toHaveLength(1);

  // «Отмена» возвращает просмотр
  await user.click(within(el).getByRole("button", { name: "Отмена" }));
  expect(within(el).queryByRole("textbox")).toBeNull();
});

test("правка ссылок: неверная строка — ошибка у поля без запроса", async () => {
  const { calls } = api(FULL);
  const user = userEvent.setup();
  renderAt("/p/1/overview");
  const el = await card();
  await user.click(within(el).getByRole("button", { name: "Изменить: Ссылки" }));
  const box = within(el).getByRole("textbox", { name: "Ссылки" });
  await user.clear(box);
  await user.type(box, "Документация без адреса");
  await user.click(within(el).getByRole("button", { name: "Сохранить" }));
  expect(el.querySelector("[data-field=links] [data-slot=field-error]")?.textContent).toContain("в конце нужна ссылка");
  expect(sent(calls, "PATCH", "/api/projects/1")).toHaveLength(0);
});

test("черновик от модели: запуск, ожидание, сравнение «сейчас / предлагается / почему», применение выбранных полей", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const draft = passportDraft({
    description: { value: "Доска задач для ИИ-агентов", why: "Так в README" },
    stack: { value: ["TypeScript", "React", "SQLite", "Fastify"], why: "Fastify в package.json" },
    goal: { value: "Выпустить v0.2", why: "ROADMAP.md" },
    done: { value: ["npm run typecheck проходит"], why: "Есть typecheck" },
  });
  const after = passport({ ...FULL, description: "Доска задач для ИИ-агентов", goal: "Выпустить v0.2" });
  const { calls } = api(FULL, {
    "POST /api/projects/1/passport/draft": async () => {
      await gate;
      return json(draft);
    },
    "POST /api/projects/1/passport/draft/accept": () => json(after),
  });
  const user = userEvent.setup();
  renderAt("/p/1/overview");
  const el = await card();

  await user.click(within(el).getByRole("button", { name: "Черновик от модели" }));
  // ожидание: кнопка занята, видна строка о том, что модель работает
  expect(await within(el).findByRole("button", { name: "Модель читает репозиторий…" })).toHaveProperty("disabled", true);
  expect(slot("draft-running")).toBeTruthy();
  release();

  const cmp = await waitFor(() => {
    const d = slot("passport-draft");
    expect(d).toBeTruthy();
    return d!;
  });
  expect(slot("draft-running")).toBeNull();
  const row = (f: string) => cmp.querySelector(`[data-draft-field=${f}]`) as HTMLElement;
  expect([...cmp.querySelectorAll("[data-draft-field]")].map((r) => r.getAttribute("data-draft-field"))).toEqual(["description", "stack", "goal"]);
  expect(row("description").querySelector("[data-col=now]")?.textContent).toBe("Трекер задач для агентов");
  expect(row("description").querySelector("[data-col=proposed]")?.textContent).toBe("Доска задач для ИИ-агентов");
  expect(row("description").querySelector("[data-col=why]")?.textContent).toBe("Так в README");
  expect(row("stack").querySelector("[data-col=proposed]")?.textContent).toBe("TypeScript, React, SQLite, Fastify");
  // «Готово, когда» сервис не применяет — показано отдельно, без галочки
  expect(slot("draft-done")?.textContent).toContain("npm run typecheck проходит");

  // все галочки стоят; снимаем стек
  const boxes = within(cmp).getAllByRole("checkbox");
  expect(boxes.map((b) => b.getAttribute("aria-checked"))).toEqual(["true", "true", "true"]);
  await user.click(within(cmp).getByRole("checkbox", { name: "Принять: Стек" }));
  await user.click(within(cmp).getByRole("button", { name: "Применить выбранное" }));

  await waitFor(() => expect(slot("passport-draft")).toBeNull());
  expect(sent(calls, "POST", "/api/projects/1/passport/draft/accept").map((c) => c.body)).toEqual([{ fields: ["description", "goal"] }]);
  expect(within(el).getByText("Доска задач для ИИ-агентов")).toBeTruthy();
});

test("черновик: «Применить выбранное» без галочек недоступно; «Отклонить» удаляет черновик", async () => {
  const draft = passportDraft({ rules: { value: "Тесты рядом с кодом", why: "Так устроены папки" } });
  const { calls } = api(
    { ...FULL, has_draft: true },
    {
      "GET /api/projects/1/passport/draft": draft,
      "DELETE /api/projects/1/passport/draft": () => new Response(null, { status: 204 }),
    },
  );
  const user = userEvent.setup();
  renderAt("/p/1/overview");
  // сохранённый черновик подхватывается при открытии
  const cmp = await waitFor(() => {
    const d = slot("passport-draft");
    expect(d).toBeTruthy();
    return d!;
  });
  expect(cmp.querySelector("[data-draft-field=rules] [data-col=now]")?.textContent).toBe("Миграции только вперёд");
  await user.click(within(cmp).getByRole("checkbox", { name: "Принять: Правила" }));
  expect(within(cmp).getByRole("button", { name: "Применить выбранное" })).toHaveProperty("disabled", true);

  await user.click(within(cmp).getByRole("button", { name: "Отклонить" }));
  await waitFor(() => expect(slot("passport-draft")).toBeNull());
  expect(sent(calls, "DELETE", "/api/projects/1/passport/draft")).toHaveLength(1);
  expect(sent(calls, "POST", "/api/projects/1/passport/draft/accept")).toHaveLength(0);
  expect(within(document.querySelector("[data-block=passport]") as HTMLElement).getByRole("button", { name: "Черновик от модели" })).toBeTruthy();
});

test("черновик: ошибка модели — сообщение, паспорт на месте", async () => {
  api(FULL, {
    "POST /api/projects/1/passport/draft": () => json({ error: "bad_request", message: "Модель не составила черновик: лимит" }, 400),
  });
  const user = userEvent.setup();
  renderAt("/p/1/overview");
  const el = await card();
  await user.click(within(el).getByRole("button", { name: "Черновик от модели" }));
  expect(await within(el).findByText("Модель не составила черновик: лимит")).toBeTruthy();
  expect(within(el).getByText("Трекер задач для агентов")).toBeTruthy();
});

test("пустой паспорт: объяснение и две кнопки; «Заполнить» открывает правку описания", async () => {
  api(passport({ freshness: { updated: null, merged_since: 3 } }));
  const user = userEvent.setup();
  renderAt("/p/1/overview");
  const el = await card();
  const empty = slot("passport-empty")!;
  expect(empty.textContent).toContain("идут в каждое задание агента");
  expect(within(empty).getByRole("button", { name: "Заполнить" })).toBeTruthy();
  expect(within(empty).getByRole("button", { name: "Черновик от модели" })).toBeTruthy();
  expect(slot("passport-freshness")?.textContent).toBe("ещё не правился · влито 3 задачи всего");

  await user.click(within(empty).getByRole("button", { name: "Заполнить" }));
  expect(within(el).getByRole("textbox", { name: "Описание" })).toBeTruthy();
  expect(slot("passport-empty")).toBeNull();
  // пока паспорт пуст — заметная подсказка обновить
  expect(slot("passport-stale")?.textContent).toContain("Обновить паспорт");
});

test("давность: влито больше 20 задач с правки — подсказка «Обновить паспорт» с запуском черновика", async () => {
  api({ ...FULL, freshness: { updated: daysAgo(12), merged_since: 24 } });
  renderAt("/p/1/overview");
  await card();
  expect(slot("passport-freshness")?.textContent).toBe("изменён 12 дней назад · влито 24 задачи с тех пор");
  const stale = slot("passport-stale")!;
  expect(stale.textContent).toContain("Обновить паспорт");
  expect(stale.textContent).toContain("больше 20 задач");
  expect(within(stale).getByRole("button", { name: "Черновик от модели" })).toBeTruthy();
});

test("ошибка загрузки паспорта — сообщение с повтором, сводка работает", async () => {
  api(FULL, { "GET /api/projects/1/passport": () => json({ error: "internal", message: "сбой паспорта" }, 500) });
  renderAt("/p/1/overview");
  expect(await screen.findByText("сбой паспорта")).toBeTruthy();
  expect(within(document.querySelector("[data-block=passport]") as HTMLElement).getByRole("button", { name: "Повторить" })).toBeTruthy();
  expect(await screen.findByText(/Ничего не ждёт/)).toBeTruthy();
});

test("текст давности и разбор полей", () => {
  const now = new Date(2026, 10, 30, 12, 0);
  expect(freshnessText(passport({ freshness: { updated: "2026-11-29 11:00", merged_since: 1 } }), now)).toBe(
    "изменён 1 день назад · влито 1 задача с тех пор",
  );
  expect(freshnessText(passport({ freshness: { updated: "2026-11-30 09:00", merged_since: 0 } }), now)).toBe(
    "изменён 3 ч назад · влито 0 задач с тех пор",
  );
  expect(fieldPatch("links", "Сайт https://a.example\n\nhttps://b.example")).toEqual({
    links: [
      { label: "Сайт", url: "https://a.example" },
      { label: "https://b.example", url: "https://b.example" },
    ],
  });
  expect(fieldPatch("rules", "  правило  ")).toEqual({ rules: "правило" });
});
