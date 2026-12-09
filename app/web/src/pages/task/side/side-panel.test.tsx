import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { Task, TaskCi, TaskPanel } from "@sheberhana/shared";
import { mockApi, newClient, renderAt, sent } from "../../../test/helpers.tsx";
import { project, task } from "../../../test/fixtures.ts";
import { SidePanel, type SideTab } from "./SidePanel.tsx";
import { outOfScope } from "./scope.ts";
import { SIDE_DEFAULT, SIDE_MIN, clampWidth } from "./prefs.ts";

// Правая панель задачи: кнопки решения и что им мешает, «Изменения» (файлы вне scope), «Проверки», «Файлы»,
// скрытие и ширина в браузере, место панели на широком и узком экране.

const PID = 1;
const ID = "SPR-1-WEB-ADD_X";
const API = `/api/projects/${PID}/tasks/${ID}`;
const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

const panel = (over: Partial<TaskPanel> = {}): TaskPanel => ({
  github: true,
  merge_mode: "local",
  branch: true,
  worktree: true,
  live: false,
  conflict: false,
  blockers: { merge: null, pr: null, return: null, hold: null },
  checks: { trusted: true, done_check: { state: "trusted" }, lenses: { pending: false, rounds: [] }, verify: { state: "off" } },
  ...over,
});

const diff = {
  id: ID,
  source: "branch",
  base: "main",
  head: `task/${ID}`,
  files: [
    { path: "app/web/a.ts", status: "modified", added: 2, removed: 1 },
    { path: "README.md", status: "modified", added: 1, removed: 0 },
  ],
  patch: "",
  truncated: false,
};

let client: QueryClient;

function show(t: Task, routes: Record<string, unknown>, tab: SideTab = "changes") {
  const { calls } = mockApi({ [`GET ${API}/diff`]: diff, ...routes });
  const onTab = vi.fn();
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SidePanel pid={PID} task={t} tab={tab} onTab={onTab} onHide={() => {}} docked={false} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { calls, onTab, ...view };
}

const decisions = () => within(document.querySelector<HTMLElement>("[data-part='decisions']")!);
const btn = (name: string) => decisions().getByRole("button", { name });

beforeEach(() => {
  client = newClient();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

test("что мешает: кнопки выключены, причины видны под ними одной строкой на причину", async () => {
  show(task({ id: ID, status: "done", scope: ["app/web/"] }), {
    [`GET ${API}/panel`]: panel({
      conflict: true,
      blockers: { merge: "ветка конфликтует с main", pr: null, return: null, hold: null },
    }),
  });
  const reasons = await waitFor(() => {
    const r = document.querySelector("[data-part='blockers']");
    if (!r) throw new Error("причин ещё нет");
    return r;
  });
  expect((btn("Влить") as HTMLButtonElement).disabled).toBe(true);
  expect((btn("Создать PR") as HTMLButtonElement).disabled).toBe(false);
  expect(reasons.textContent).toBe("Влить — ветка конфликтует с main");
  expect(btn("Влить").getAttribute("aria-describedby")).toBe(reasons.id);
});

test("одна причина на несколько кнопок — одной строкой; живая сессия мешает слиянию", async () => {
  show(task({ id: ID, status: "work", owner: "dev-1" }), {
    [`GET ${API}/panel`]: panel({
      live: true,
      blockers: {
        merge: "агент ещё работает",
        pr: "агент ещё работает",
        return: "агент ещё работает — напишите ему в «Терминале»",
        hold: null,
      },
    }),
    [`GET ${API}/live`]: { live: true, state: "running" },
    [`GET /api/projects/${PID}/runs?task=${ID}`]: [],
  }, "terminal");
  await screen.findByText("Влить, Создать PR");
  expect(screen.getByLabelText("идёт живая сессия")).toBeTruthy();
  expect((btn("Отложить") as HTMLButtonElement).disabled).toBe(false);
});

test("«Влить» одним нажатием — через очередь слияния POST /merge {id}", async () => {
  const { calls } = show(task({ id: ID, status: "done" }), {
    [`GET ${API}/panel`]: panel(),
    [`POST /api/projects/${PID}/merge`]: [{ id: ID, result: "merged", sha: "abc1234", message: "влита" }],
  });
  const user = userEvent.setup();
  await waitFor(() => expect((btn("Влить") as HTMLButtonElement).disabled).toBe(false));
  await user.click(btn("Влить"));
  await waitFor(() => expect(sent(calls, "POST", `/api/projects/${PID}/merge`)).toHaveLength(1));
  expect(sent(calls, "POST", `/api/projects/${PID}/merge`)[0]!.body).toEqual({ id: ID });
  // оценка не отправлялась: без звёзд
  expect(calls.some((c) => c.url.endsWith("/rating"))).toBe(false);
});

test("«Влить»: очередь вернула задачу — сообщение под кнопками", async () => {
  show(task({ id: ID, status: "done" }), {
    [`GET ${API}/panel`]: panel(),
    [`POST /api/projects/${PID}/merge`]: [{ id: ID, result: "bounced", message: "конфликт с main — задача возвращена" }],
  });
  await waitFor(() => expect((btn("Влить") as HTMLButtonElement).disabled).toBe(false));
  await userEvent.setup().click(btn("Влить"));
  expect((await screen.findByRole("status")).textContent).toBe("конфликт с main — задача возвращена");
});

test("«Создать PR» — POST …/pr; без GitHub кнопки нет; открытый PR — ссылка", async () => {
  const { calls } = show(task({ id: ID, status: "done" }), {
    [`GET ${API}/panel`]: panel(),
    [`POST ${API}/pr`]: { id: ID, result: "skipped", message: "PR #7 отправлен; ждём CI и ревью" },
  });
  await waitFor(() => expect((btn("Создать PR") as HTMLButtonElement).disabled).toBe(false));
  await userEvent.setup().click(btn("Создать PR"));
  await waitFor(() => expect(sent(calls, "POST", `${API}/pr`)).toHaveLength(1));
  expect(await screen.findByText("PR #7 отправлен; ждём CI и ревью", { selector: "[data-part='decision-result']" })).toBeTruthy();
  cleanup();

  client = newClient();
  show(task({ id: ID, status: "done" }), { [`GET ${API}/panel`]: panel({ github: false }) });
  await waitFor(() => expect((btn("Влить") as HTMLButtonElement).disabled).toBe(false));
  expect(decisions().queryByRole("button", { name: "Создать PR" })).toBeNull();
  cleanup();

  client = newClient();
  show(task({ id: ID, status: "done", pr_number: 7, pr_url: "https://github.com/org/repo/pull/7" }), { [`GET ${API}/panel`]: panel() });
  const link = await decisions().findByRole("link", { name: "PR #7" });
  expect(link.getAttribute("href")).toBe("https://github.com/org/repo/pull/7");
  expect(decisions().queryByRole("button", { name: "Создать PR" })).toBeNull();
});

test("«Вернуть агенту»: поле замечания, отправка — POST …/return {text, comments}", async () => {
  const { calls } = show(task({ id: ID, status: "done" }), {
    [`GET ${API}/panel`]: panel(),
    [`POST ${API}/return`]: task({ id: ID, status: "new" }),
  });
  const user = userEvent.setup();
  await waitFor(() => expect((btn("Вернуть агенту") as HTMLButtonElement).disabled).toBe(false));
  await user.click(btn("Вернуть агенту"));
  const box = screen.getByLabelText("Замечание агенту");
  const submit = screen.getByRole("button", { name: "Отправить агенту" }) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  await user.type(box, "тесты не проходят");
  await user.click(submit);
  await waitFor(() => expect(sent(calls, "POST", `${API}/return`)).toHaveLength(1));
  expect(sent(calls, "POST", `${API}/return`)[0]!.body).toEqual({ text: "тесты не проходят", comments: [] });
  await waitFor(() => expect(screen.queryByLabelText("Замечание агенту")).toBeNull());
});

test("«Отложить» одним нажатием — POST …/hold с причиной", async () => {
  const { calls } = show(task({ id: ID, status: "done" }), {
    [`GET ${API}/panel`]: panel(),
    [`POST ${API}/hold`]: task({ id: ID, status: "hold" }),
  });
  await waitFor(() => expect((btn("Отложить") as HTMLButtonElement).disabled).toBe(false));
  await userEvent.setup().click(btn("Отложить"));
  await waitFor(() => expect(sent(calls, "POST", `${API}/hold`)).toHaveLength(1));
  expect(sent(calls, "POST", `${API}/hold`)[0]!.body).toEqual({ reason: "Отложено владельцем из панели задачи" });
});

test("«Изменения»: файлы вне scope отмечены, число +/− строк видно", async () => {
  show(task({ id: ID, status: "done", scope: ["app/web/"] }), { [`GET ${API}/panel`]: panel() });
  await screen.findByText("README.md");
  const rows = [...document.querySelectorAll("[data-diff-file]")];
  const readme = rows.find((r) => r.textContent?.includes("README.md"))!;
  const web = rows.find((r) => r.textContent?.includes("app/web/a.ts"))!;
  expect(readme.querySelector("[data-out-of-scope]")?.textContent).toBe("вне scope");
  expect(web.querySelector("[data-out-of-scope]")).toBeNull();
  expect(web.textContent).toContain("+2 −1");
  // блока «Приёмка» в панели нет: возврат — в кнопках решения
  expect(screen.queryByRole("region", { name: "Приёмка" })).toBeNull();
});

test("«Проверки»: задача на доверии без проверок — одна строка", async () => {
  show(task({ id: ID, status: "done" }), { [`GET ${API}/panel`]: panel() }, "checks");
  expect(await screen.findByText("Задача на доверии — проверок нет")).toBeTruthy();
});

test("«Проверки»: check, линзы, проверяющий агент и CI по PR со ссылками", async () => {
  const ci: TaskCi = {
    pr: { number: 7, url: "https://github.com/org/repo/pull/7", state: "OPEN", mergeable: "MERGEABLE" },
    checks: [
      { name: "test", state: "success", url: "https://github.com/org/repo/actions/runs/1" },
      { name: "lint", state: "failure" },
    ],
  };
  show(
    task({ id: ID, status: "done", pr_number: 7, pr_url: ci.pr!.url, strict_tests: true, verify_agent: true }),
    {
      [`GET ${API}/panel`]: panel({
        checks: {
          trusted: false,
          done_check: { state: "passed", text: "готово, проверка check прошла" },
          lenses: { pending: false, rounds: [{ lenses: ["security"], findings: 2, head: "abc1234def", created: "2026-12-09 10:00:00" }] },
          verify: { state: "approved", who: "dev-1-verify", text: "ок" },
        },
      }),
      [`GET ${API}/ci`]: ci,
    },
    "checks",
  );
  const done = await screen.findByText("Проверка при закрытии");
  expect(done.closest("li")!.getAttribute("data-tone")).toBe("ok");
  expect(screen.getByText("Линзы").closest("li")!.textContent).toContain("находок: 2");
  expect(screen.getByText("Проверка другим агентом").closest("li")!.textContent).toContain("одобрено");
  const ciRow = (await screen.findByText("CI на GitHub")).closest("li")!;
  expect(ciRow.getAttribute("data-tone")).toBe("bad");
  expect(within(ciRow).getByRole("link", { name: "test" }).getAttribute("href")).toBe("https://github.com/org/repo/actions/runs/1");
  expect(within(ciRow).getByRole("link", { name: /PR #7/ }).getAttribute("target")).toBe("_blank");
});

test("«Файлы»: дерево раскрывается по папкам, файл открывается только для чтения", async () => {
  const { calls } = show(task({ id: ID, status: "done" }), {
    [`GET ${API}/panel`]: panel(),
    [`GET ${API}/tree`]: { source: "worktree", dir: "", entries: [{ name: "src", path: "src", kind: "dir" }, { name: "a.txt", path: "a.txt", kind: "file" }], truncated: false },
    [`GET ${API}/tree?dir=src`]: { source: "worktree", dir: "src", entries: [{ name: "main.ts", path: "src/main.ts", kind: "file" }], truncated: false },
    [`GET ${API}/tree/file?path=src%2Fmain.ts`]: { path: "src/main.ts", size: 20, binary: false, content: "export const x = 1;\n", truncated: false },
  }, "files");
  const user = userEvent.setup();
  const tree = await screen.findByRole("tree", { name: "Файлы рабочей копии" });
  await user.click(within(tree).getByRole("button", { name: "src" }));
  await user.click(await within(tree).findByRole("button", { name: "main.ts" }));
  const view = await screen.findByRole("region", { name: "src/main.ts" });
  expect(view.textContent).toContain("export const x = 1;");
  expect(view.querySelector("textarea, input")).toBeNull();
  expect(sent(calls, "GET", `${API}/tree/file`)[0]!.url).toBe(`${API}/tree/file?path=src%2Fmain.ts`);
});

test("outOfScope: префиксы, звёздочка, свободный scope", () => {
  expect(outOfScope("README.md", ["app/web/"])).toBe(true);
  expect(outOfScope("app/web/a.ts", ["app/web/"])).toBe(false);
  expect(outOfScope("app/web/a.ts", ["app/web"])).toBe(false);
  expect(outOfScope("app/website.ts", ["app/web"])).toBe(true);
  expect(outOfScope("app/web.test.ts", ["app/web*"])).toBe(false);
  expect(outOfScope("x.ts", ["-"])).toBe(false);
  expect(outOfScope("x.ts", [])).toBe(false);
});

test("ширина: в пределах от наименьшей до доли окна", () => {
  expect(clampWidth(100, 1440)).toBe(SIDE_MIN);
  expect(clampWidth(5000, 1000)).toBe(700);
  expect(clampWidth(SIDE_DEFAULT, 1440)).toBe(SIDE_DEFAULT);
});

// ── на странице задачи ──────────────────────────────────────────────────────────

function pageApi(status: Task["status"] = "done") {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project()],
    [`GET ${API}`]: { ...task({ id: ID, status }), body: "## Цель\n\nсделать", events: [] },
    [`GET ${API}/panel`]: panel(),
    [`GET ${API}/diff`]: diff,
    [`GET ${API}/links`]: { out: [], in: [] },
    [`GET ${API}/files`]: [],
    "GET /api/projects/1/decisions": [],
  });
}

function wideScreen() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("min-width: 1024px"),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

test("широкое окно: панель справа от содержимого, ширина тянется стрелками и запоминается", async () => {
  wideScreen();
  pageApi();
  renderAt(`/p/1/tasks/${ID}`);
  const side = await screen.findByRole("complementary", { name: "Панель задачи" });
  expect(side.getAttribute("data-docked")).toBe("true");
  expect(side.style.width).toBe(`${SIDE_DEFAULT}px`);
  // содержимое — слева, в своей прокрутке; панель — следом в той же строке
  const main = document.querySelector("[data-part='task-main']")!;
  expect(main.compareDocumentPosition(side) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  // свойства в широком окне с панелью — свёрнутым блоком
  expect(screen.getByRole("region", { name: "Поля задачи" }).closest("details")).toBeTruthy();
  // «Влить» — в панели, не в шапке
  expect(document.querySelector("[data-task-actions='main']")).toBeNull();

  const handle = screen.getByRole("separator", { name: "Ширина панели задачи" });
  fireEvent.keyDown(handle, { key: "ArrowLeft" });
  await waitFor(() => expect(side.style.width).toBe(`${SIDE_DEFAULT + 20}px`));
  expect(localStorage.getItem("sheberhana.task-side.width")).toBe(String(SIDE_DEFAULT + 20));
});

test("скрыть панель: запоминается, кнопка «Панель задачи» возвращает", async () => {
  wideScreen();
  pageApi();
  const user = userEvent.setup();
  renderAt(`/p/1/tasks/${ID}`);
  const side = await screen.findByRole("complementary", { name: "Панель задачи" });
  await user.click(within(side).getByRole("button", { name: "Скрыть панель" }));
  expect(screen.queryByRole("complementary", { name: "Панель задачи" })).toBeNull();
  expect(localStorage.getItem("sheberhana.task-side.hidden")).toBe("1");
  // без панели «Влить» снова в шапке
  expect(document.querySelector("[data-task-actions='main']")?.textContent).toContain("Влить");
  await user.click(screen.getByRole("button", { name: "Панель задачи" }));
  expect(await screen.findByRole("complementary", { name: "Панель задачи" })).toBeTruthy();
  expect(localStorage.getItem("sheberhana.task-side.hidden")).toBeNull();
});

test("узкий экран (телефон): панель уходит под содержимое, без ручки ширины", async () => {
  pageApi();
  renderAt(`/p/1/tasks/${ID}`);
  const side = await screen.findByRole("complementary", { name: "Панель задачи" });
  expect(side.getAttribute("data-docked")).toBe("false");
  expect(screen.queryByRole("separator", { name: "Ширина панели задачи" })).toBeNull();
  const tabs = screen.getByRole("tablist", { name: "Разделы задачи" });
  expect(tabs.compareDocumentPosition(side) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
