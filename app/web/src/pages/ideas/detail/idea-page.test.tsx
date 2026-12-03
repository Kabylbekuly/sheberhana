import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Idea } from "@sheberhana/shared";
import { FakeSocket, json, mockApi } from "../../../test/helpers.tsx";
import { renderLegacyAt as renderAt } from "../../../test/legacy-pages.tsx";
import { orchestra, orchestraBuild, orchestraDetail, planDetail, project, run, task } from "../../../test/fixtures.ts";
import { ideaDefaultTab, ideaNow, ideaTabsOn, runsCost, splitResult } from "./idea-page-rules.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const BASE = {
  "GET /api/health": HEALTH,
  "GET /api/projects": [project({ id: 1, name: "alpha" })],
};

beforeEach(() => {
  FakeSocket.reset();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function idea(over: Partial<Idea> = {}): Idea {
  return {
    key: "orchestra:5",
    project_id: 1,
    project_name: "alpha",
    title: "Вход по коду из письма",
    stage: "discuss",
    waiting: null,
    last: null,
    outcome: null,
    roles: [],
    cost_total: 0,
    tasks_total: 0,
    tasks_merged: 0,
    links: { chat: 5, orchestra: null, plan: null, main_task: null },
    updated: "2026-11-29 10:00:00",
    ...over,
  };
}

const A = task({ id: "SPR-1-WEB-PART_A", title: "Часть A", status: "done", plan_id: 9, merged: "2026-11-29 11:00" });
const B = task({ id: "SPR-1-WEB-PART_B", title: "Часть B", status: "done", plan_id: 9 });
const C = task({ id: "SPR-1-WEB-PART_C", title: "Часть C", status: "hold", plan_id: 9, hold_reason: "нет ключа" });
const DRAFT = task({ id: "SPR-1-WEB-PART_D", title: "Черновик", status: "draft", plan_id: 9 });

// --- правила

test("«Что сейчас»: одна кнопка по waiting", () => {
  const chat = { chat: 5, orchestra: null, plan: null, main_task: null };
  const full = { chat: 5, orchestra: 6, plan: 9, main_task: null };
  expect(ideaNow(idea({ waiting: { kind: "owner_question", text: "Какая почта?" } }), null)).toEqual({
    text: "Какая почта?",
    label: "Ответить",
    to: "/p/1/chats/5",
  });
  expect(ideaNow(idea({ waiting: { kind: "summary", text: "" }, links: chat }), null).label).toBe("Одобрить итог");
  const plan = ideaNow(idea({ waiting: { kind: "plan_approval", text: "" }, links: full }), null);
  expect(plan).toMatchObject({ label: "Утвердить план", to: "/p/1/plans/9" });
  expect(ideaNow(idea({ waiting: { kind: "owner_question", text: "?" }, links: full }), null).to).toBe("/p/1/orchestras/6");
  // закрытая, не влитая задача — «Влить» на её странице
  const merge = ideaNow(idea({ stage: "tasks", links: full, tasks_total: 2, tasks_merged: 1 }), [A, B]);
  expect(merge).toMatchObject({ label: "Влить", to: "/p/1/tasks/SPR-1-WEB-PART_B" });
  // всё влито — «Оценить»
  const rate = ideaNow(idea({ stage: "done", links: { ...full, main_task: "SPR-1-WEB-PART_A" } }), [A]);
  expect(rate).toMatchObject({ label: "Оценить", to: "/p/1/tasks/SPR-1-WEB-PART_A" });
  // ничего не нужно — фраза об этом
  expect(ideaNow(idea(), null).text).toMatch(/От вас ничего не нужно/);
});

test("вкладки: до чего идея не дошла — выключены; по умолчанию — текущий этап", () => {
  expect(ideaTabsOn(idea())).toEqual({ talk: true, summary: false, plan: false, tasks: false, result: false });
  const done = idea({ stage: "done", outcome: "Стоит", tasks_total: 2, tasks_merged: 2, links: { chat: 5, orchestra: 6, plan: 9, main_task: null } });
  expect(ideaTabsOn(done)).toEqual({ talk: true, summary: true, plan: true, tasks: true, result: true });
  expect(ideaDefaultTab(done)).toBe("result");
  expect(ideaDefaultTab(idea({ stage: "plan", links: { chat: null, orchestra: null, plan: 3, main_task: null }, key: "plan:3" }))).toBe("plan");
});

test("результат: влито и не вошло без черновиков; цена проверок отдельно", () => {
  const s = splitResult([A, B, C, DRAFT]);
  expect(s.merged.map((t) => t.id)).toEqual([A.id]);
  expect(s.left.map((t) => t.id)).toEqual([B.id, C.id]);
  const usage = (run_id: number, cost_usd: number) => ({
    run_id, status: "ok", turns: 1, input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd, model: "m",
  });
  expect(
    runsCost([
      { run: run({ id: 1, role: "worker" }), usage: usage(1, 1.5) },
      { run: run({ id: 2, role: "reviewer" }), usage: usage(2, 0.25) },
      { run: run({ id: 3, role: "worker" }), usage: null },
    ]),
  ).toEqual({ tasks: 1.5, checks: 0.25 });
});

// --- страница

function fullApi(ideaOver: Partial<Idea> = {}) {
  const i = idea({
    stage: "tasks",
    outcome: "Стоит делать",
    cost_total: 4.5,
    tasks_total: 3,
    tasks_merged: 1,
    links: { chat: 5, orchestra: 6, plan: 9, main_task: null },
    ...ideaOver,
  });
  const usage = (run_id: number, cost_usd: number) => ({
    run_id, status: "ok", turns: 1, input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd, model: "m",
  });
  return mockApi({
    ...BASE,
    "GET /api/ideas": [i],
    "GET /api/orchestras/5": orchestraDetail({
      orchestra: orchestra({ id: 5, kind: "idea", goal: "Вход по коду", status: "summary" }),
      build: orchestraBuild({ id: 41, orchestra_id: 5, summary: "## Вывод\nСтоит делать." }),
      spent_total: 0.5,
    }),
    "GET /api/orchestras/6": orchestraDetail({
      orchestra: orchestra({ id: 6, kind: "build", source_id: 5, goal: "Вход по коду", status: "swarm" }),
      build: orchestraBuild({ id: 42, orchestra_id: 6, summary: "" }),
      spent_total: 1,
    }),
    "GET /api/projects/1/plans/9": planDetail({ id: 9, status: "approved", tasks: [A, B, C, DRAFT], usage: usage(9, 0.75) }),
    [`GET /api/projects/1/runs?task=${A.id}`]: [{ run: run({ id: 11, task_id: A.id, role: "worker" }), usage: usage(11, 1) }],
    [`GET /api/projects/1/runs?task=${B.id}`]: [
      { run: run({ id: 12, task_id: B.id, role: "worker" }), usage: usage(12, 0.5) },
      { run: run({ id: 13, task_id: B.id, role: "reviewer" }), usage: usage(13, 0.25) },
    ],
    [`GET /api/projects/1/runs?task=${C.id}`]: [],
  });
}

test("страница идеи: «Что сейчас» с одной кнопкой «Влить», вкладки этапов", async () => {
  fullApi();
  renderAt("/ideas/orchestra%3A5");
  expect(await screen.findByRole("heading", { level: 1, name: "Вход по коду из письма" })).toBeTruthy();
  const now = await screen.findByRole("region", { name: "Что сейчас" });
  await waitFor(() => expect(within(now).getByRole("link").textContent).toBe("Влить"));
  expect(within(now).getAllByRole("link")).toHaveLength(1);
  expect(within(now).getByRole("link").getAttribute("href")).toBe(`/p/1/tasks/${B.id}`);

  const tabs = screen.getByRole("tablist", { name: "Этапы идеи" });
  const names = within(tabs).getAllByRole("tab").map((t) => t.textContent);
  expect(names).toEqual(["Обсуждение", "Итог", "План", "Задачи1/3", "Результат"]);
  // по умолчанию — «Задачи»: черновик не показан
  const list = await screen.findByRole("list", { name: "Задачи плана" });
  expect(within(list).getAllByRole("listitem").map((li) => li.dataset.task)).toEqual([A.id, B.id, C.id]);
});

test("«Результат»: что влито, что не вошло и разбивка цены", async () => {
  fullApi();
  const user = userEvent.setup();
  renderAt("/ideas/orchestra%3A5");
  await user.click(await screen.findByRole("tab", { name: "Результат" }));
  const merged = await screen.findByRole("list", { name: "Влито" });
  expect(within(merged).getAllByRole("listitem").map((li) => li.dataset.task)).toEqual([A.id]);
  const left = screen.getByRole("list", { name: "Не вошло" });
  expect(within(left).getByText("закрыта, не влита")).toBeTruthy();
  expect(within(left).getByText("на паузе: нет ключа")).toBeTruthy();

  const cost = document.querySelector<HTMLElement>("[data-part=cost]")!;
  const value = (part: string) => cost.querySelector(`[data-part=${part}] dd`)?.textContent;
  await waitFor(() => expect(value("cost-tasks")).not.toBe("…"));
  expect(value("cost-chat")).toMatch(/0[.,]50/);
  expect(value("cost-orchestra")).toMatch(/1[.,]00/);
  expect(value("cost-lead")).toMatch(/0[.,]75/);
  expect(value("cost-tasks")).toMatch(/1[.,]50/);
  expect(value("cost-checks")).toMatch(/0[.,]25/);
  expect(cost.querySelector("[data-part=cost-total] dd")?.textContent).toMatch(/4[.,]50/);
});

test("неактивные этапы выключены; «Утвердить план» ведёт на план", async () => {
  mockApi({
    ...BASE,
    "GET /api/ideas": [
      idea({ key: "plan:3", stage: "plan", waiting: { kind: "plan_approval", text: "" }, links: { chat: null, orchestra: null, plan: 3, main_task: null } }),
    ],
    "GET /api/projects/1/plans/3": planDetail({ id: 3, status: "ready" }),
  });
  renderAt("/ideas/plan%3A3");
  const now = await screen.findByRole("region", { name: "Что сейчас" });
  expect(within(now).getByRole("link", { name: "Утвердить план" }).getAttribute("href")).toBe("/p/1/plans/3");
  const tab = (name: string) => screen.getByRole("tab", { name });
  expect(tab("Обсуждение").hasAttribute("disabled")).toBe(true);
  expect(tab("Результат").hasAttribute("disabled")).toBe(true);
  expect(tab("План").getAttribute("aria-selected")).toBe("true");
  expect(await screen.findByText("ждёт утверждения")).toBeTruthy();
});

test("план идеи со всеми влитыми задачами — «готово»", async () => {
  const user = userEvent.setup();
  mockApi({
    ...BASE,
    "GET /api/ideas": [
      idea({ key: "plan:3", stage: "done", tasks_total: 1, tasks_merged: 1, links: { chat: null, orchestra: null, plan: 3, main_task: null } }),
    ],
    "GET /api/projects/1/plans/3": planDetail({
      id: 3,
      status: "approved",
      done: true,
      tasks: [A],
      parallelism: { width: 1, levels: 1, text: "параллельно: до 1 задачи, уровней: 1" },
      issues: [{ kind: "scope_overlap", level: "warning", task_ids: ["SPR-1-WEB-A", "SPR-1-WEB-B"], text: "пересекаются по scope: app/web/" }],
    }),
    [`GET /api/projects/1/runs?task=${A.id}`]: [],
  });
  renderAt("/ideas/plan%3A3");
  await user.click(await screen.findByRole("tab", { name: "План" }));
  const card = await waitFor(() => {
    const el = document.querySelector<HTMLElement>("[data-part=plan]");
    expect(el).not.toBeNull();
    return el!;
  });
  // ширина плана и пересечения файлов — словами сервиса
  expect(within(card).getByText("параллельно: до 1 задачи, уровней: 1")).toBeTruthy();
  expect(card.querySelector("[data-part=plan-width-overlap]")?.textContent).toContain("пересекаются по scope: app/web/");
  expect(within(card).getByText("готово")).toBeTruthy();
  expect(within(card).queryByText("утверждён")).toBeNull();
});

test("«В архив» на странице идеи: подтверждение, затем плашка «В архиве с …» и «Вернуть»", async () => {
  const user = userEvent.setup();
  const ONE = idea({ key: "plan:3", stage: "plan", links: { chat: null, orchestra: null, plan: 3, main_task: null } });
  let archived = false;
  mockApi({
    ...BASE,
    "GET /api/ideas": () => json(archived ? [] : [ONE]),
    "GET /api/ideas?archived=1": () => json(archived ? [{ ...ONE, archived_at: "2026-12-01 11:43:38" }] : []),
    "GET /api/projects/1/plans/3": planDetail({ id: 3, status: "ready" }),
    "POST /api/ideas/plan%3A3/archive": () => {
      archived = true;
      return json({ ...ONE, archived_at: "2026-12-01 11:43:38" });
    },
    "POST /api/ideas/plan%3A3/unarchive": () => {
      archived = false;
      return json(ONE);
    },
  });
  renderAt("/ideas/plan%3A3");
  await user.click(await screen.findByRole("button", { name: "В архив" }));
  const dlg = await screen.findByRole("alertdialog");
  expect(within(dlg).getByText(/Вернуть можно из «Архива»/)).toBeTruthy();
  await user.click(within(dlg).getByRole("button", { name: "В архив" }));

  const banner = await screen.findByRole("region", { name: "Идея в архиве" });
  expect(within(banner).getByText("В архиве с 01.12.2026")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "В архив" })).toBeNull();
  expect(screen.getByRole("heading", { level: 1, name: "Вход по коду из письма" })).toBeTruthy();

  await user.click(within(banner).getByRole("button", { name: "Вернуть" }));
  await waitFor(() => expect(screen.queryByRole("region", { name: "Идея в архиве" })).toBeNull());
  expect(await screen.findByRole("button", { name: "В архив" })).toBeTruthy();
});

test("архивная идея открывается по прямой ссылке; 409 при архивации — текст сервиса", async () => {
  mockApi({
    ...BASE,
    "GET /api/ideas": [],
    "GET /api/ideas?archived=1": [idea({ key: "orchestra:5", archived_at: "2026-11-30 08:00:00" })],
    "GET /api/orchestras/5": orchestraDetail({ orchestra: orchestra({ id: 5, kind: "idea" }) }),
  });
  const first = renderAt("/ideas/orchestra%3A5");
  const banner = await screen.findByRole("region", { name: "Идея в архиве" });
  expect(within(banner).getByText("В архиве с 30.11.2026")).toBeTruthy();
  expect(within(banner).getByRole("button", { name: "Вернуть" })).toBeTruthy();
  first.unmount();

  const user = userEvent.setup();
  mockApi({
    ...BASE,
    "GET /api/ideas": [idea({ key: "orchestra:5" })],
    "GET /api/orchestras/5": orchestraDetail({ orchestra: orchestra({ id: 5, kind: "idea" }) }),
    "POST /api/ideas/orchestra%3A5/archive": () =>
      json({ error: "conflict", message: "По идее сейчас работает агент (чат №5) — сначала остановите его" }, 409),
  });
  renderAt("/ideas/orchestra%3A5");
  await user.click(await screen.findByRole("button", { name: "В архив" }));
  const dlg = await screen.findByRole("alertdialog");
  await user.click(within(dlg).getByRole("button", { name: "В архив" }));
  expect(await within(dlg).findByText("По идее сейчас работает агент (чат №5) — сначала остановите его")).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Идея в архиве" })).toBeNull();
});

test("загрузка, ошибка и «не найдена»", async () => {
  mockApi({ ...BASE, "GET /api/ideas": () => json({ error: "boom", message: "сломалось" }, 500) });
  const first = renderAt("/ideas/orchestra%3A5");
  expect(await screen.findByText("Идея не загрузилась")).toBeTruthy();
  first.unmount();

  mockApi({ ...BASE, "GET /api/ideas": [] });
  renderAt("/ideas/orchestra%3A99");
  expect(await screen.findByRole("heading", { level: 1, name: "Идея не найдена" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "К идеям" }).getAttribute("href")).toBe("/ideas");
});

// в jsdom нет Canvas: холст графа подменён заглушкой
vi.mock("force-graph", async () => ({ default: (await import("../../../test/force-graph-mock.ts")).FakeForceGraph }));

const gnode = (key: string, kind: "task" | "idea" | "plan", label: string) => ({
  key, kind, id: key.slice(key.indexOf(":") + 1), label, subtitle: null, status: null, page_kind: null, link_kind: null,
  with_links: false, degree: 1,
});
const IDEA_GRAPH = {
  nodes: [gnode("idea:5", "idea", "Вход по коду"), gnode("plan:9", "plan", "План входа"), gnode(`task:${A.id}`, "task", "Часть A")],
  edges: [
    { kind: "idea", from: "idea:5", to: "plan:9" },
    { kind: "plan", from: "plan:9", to: `task:${A.id}` },
  ],
};

test("блок «Граф» идеи: свёрнут и граф не запрашивает; раскрыли — идея → план → задачи", async () => {
  const user = userEvent.setup();
  const calls: string[] = [];
  fullApi();
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/api/projects/1/graph")) {
      calls.push(url);
      return json(IDEA_GRAPH);
    }
    return real(input, init);
  });
  renderAt("/ideas/orchestra%3A5");
  const block = await screen.findByRole("region", { name: "Граф" });
  expect(within(block).getByRole("button", { name: "Граф" }).getAttribute("aria-expanded")).toBe("false");
  await screen.findByRole("list", { name: "Задачи плана" });
  expect(calls).toHaveLength(0);

  await user.click(within(block).getByRole("button", { name: "Граф" }));
  // центр — идея (её чат); «идеи» включены и не снимаются
  const box = await within(block).findByRole("group", { name: "Граф вокруг объекта: узлов 2, связей 1" });
  expect(calls).toHaveLength(1);
  expect(within(box).getByRole("button", { name: /идея «Вход по коду»/ }).getAttribute("data-match")).toBe("true");
  const ideas = within(within(block).getByRole("group", { name: "Собрать по" })).getByRole("button", { name: "идеи" });
  expect(ideas.getAttribute("aria-pressed")).toBe("true");
  expect((ideas as HTMLButtonElement).disabled).toBe(true);
  await user.click(within(block).getByRole("button", { name: "Глубина 2" }));
  expect(await within(block).findByRole("button", { name: /задача «Часть A»/ })).toBeTruthy();
  expect(within(block).getByRole("link", { name: "Открыть в полном графе" }).getAttribute("href")).toBe(
    "/p/1/kb/graph?node=idea%3A5",
  );
});

test("идея без чата: центр графа — её план; без чата и плана блока нет", async () => {
  const user = userEvent.setup();
  mockApi({
    ...BASE,
    "GET /api/ideas": [
      idea({ key: "plan:9", stage: "plan", links: { chat: null, orchestra: null, plan: 9, main_task: null } }),
      idea({ key: "orchestra:8", links: { chat: null, orchestra: null, plan: null, main_task: null } }),
    ],
    "GET /api/projects/1/plans/9": planDetail({ id: 9, status: "approved", tasks: [A] }),
    "GET /api/projects/1/graph": IDEA_GRAPH,
  });
  const first = renderAt("/ideas/plan%3A9");
  const block = await screen.findByRole("region", { name: "Граф" });
  await user.click(within(block).getByRole("button", { name: "Граф" }));
  const box = await within(block).findByRole("group", { name: /^Граф вокруг объекта:/ });
  expect(within(box).getByRole("button", { name: /план «План входа»/ }).getAttribute("data-match")).toBe("true");
  first.unmount();

  renderAt("/ideas/orchestra%3A8");
  await screen.findByRole("region", { name: "Что сейчас" });
  expect(screen.queryByRole("region", { name: "Граф" })).toBeNull();
});
