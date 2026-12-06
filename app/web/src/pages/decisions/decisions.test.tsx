import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Decision } from "@sheberhana/shared";
import { mockApi, renderAt, sent } from "../../test/helpers.tsx";
import { kbPage, kbTree, project, task } from "../../test/fixtures.ts";
import { pickOption } from "../../test/select.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function adr(over: Partial<Decision> = {}): Decision {
  return {
    id: 1,
    project_id: 1,
    num: 1,
    title: "SQLite вместо Postgres",
    status: "accepted",
    context: "Нужна простая установка.",
    decision: "Берём SQLite.",
    alternatives: "Postgres — тяжело ставить.",
    consequences: "Один писатель.",
    scope: ["app/server/src/db/"],
    source_kind: "manual",
    source_ref: "",
    superseded_by: null,
    author: "owner",
    created: "2026-11-20 10:00:00",
    decided: "2026-11-20 11:00:00",
    ...over,
  };
}

const PROPOSED = adr({
  id: 3,
  num: 3,
  title: "Токен только у владельца",
  status: "proposed",
  decision: "Агенты не пишут решения.",
  source_kind: "question",
  source_ref: "SPR-5-SERVER-ADD_X#42",
  decided: null,
  scope: ["app/server/"],
});
const REJECTED = adr({ id: 2, num: 2, title: "Redis для очереди", status: "rejected", scope: [] });
const SETTLED = "status=accepted,rejected,superseded";

function api(extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1": project({ id: 1, name: "alpha" }),
    "GET /api/projects/1/kb": kbTree(),
    "GET /api/projects/1/decisions?status=proposed": [PROPOSED],
    [`GET /api/projects/1/decisions?${SETTLED}`]: [adr(), REJECTED],
    ...extra,
  });
}

test("список: статусы, источник-ссылка, область; фильтры меняют запрос", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    [`GET /api/projects/1/decisions?status=accepted`]: [adr()],
    [`GET /api/projects/1/decisions?${SETTLED}&path=app%2Fweb%2F`]: [],
  });
  renderAt("/p/1/kb/decisions");
  const list = await screen.findByRole("list", { name: "Решения" });
  expect(within(list).getByText("SQLite вместо Postgres")).toBeTruthy();
  expect(within(list).getByText("принято")).toBeTruthy();
  expect(within(list).getByText("отклонено")).toBeTruthy();
  expect(within(list).getByText("весь проект")).toBeTruthy();
  expect(within(list).getByText("app/server/src/db/")).toBeTruthy();

  await pickOption(user, screen.getByLabelText("Статус"), "accepted");
  await waitFor(() => expect(calls.some((c) => c.url === "/api/projects/1/decisions?status=accepted")).toBe(true));
  await pickOption(user, screen.getByLabelText("Статус"), "all");
  await user.type(screen.getByRole("textbox", { name: "Путь" }),"app/web/{Enter}");
  expect(await screen.findByText("Решений нет")).toBeTruthy();
  expect(calls.some((c) => c.url === `/api/projects/1/decisions?${SETTLED}&path=app%2Fweb%2F`)).toBe(true);
});

test("предложение: источник — ссылка на задачу", async () => {
  api();
  renderAt("/p/1/kb/decisions");
  const block = await screen.findByRole("region", { name: "Предложенные решения" });
  expect(within(block).getByText("Предложено: 1")).toBeTruthy();
  expect(within(block).getByRole("link", { name: "SPR-5-SERVER-ADD_X" }).getAttribute("href")).toBe(
    "/p/1/tasks/SPR-5-SERVER-ADD_X",
  );
});

test("в базе знаний — ссылка «Решения» со счётчиком предложений", async () => {
  api({ "GET /api/projects/1/kb/pages/3": { ...kbPage(), links: [], backlinks: [] } });
  renderAt("/p/1/kb");
  const link = await screen.findByRole("link", { name: /Решения/ });
  expect(link.getAttribute("href")).toBe("/p/1/kb/decisions");
  expect(await within(link).findByLabelText("предложено: 1")).toBeTruthy();
});

test("принять предложение, поправив текст: сначала правка, потом accept", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "PATCH /api/projects/1/decisions/3": { ...PROPOSED, decision: "Агенты только предлагают." },
    "POST /api/projects/1/decisions/3/accept": { ...PROPOSED, status: "accepted" },
  });
  renderAt("/p/1/kb/decisions");
  const area = await screen.findByLabelText("Решение ADR-3");
  await user.clear(area);
  await user.type(area, "Агенты только предлагают.");
  await user.click(screen.getByRole("button", { name: "Принять ADR-3" }));
  await waitFor(() => expect(sent(calls, "POST", "/api/projects/1/decisions/3/accept")).toHaveLength(1));
  expect(sent(calls, "PATCH", "/api/projects/1/decisions/3")[0]?.body).toEqual({
    title: "Токен только у владельца",
    decision: "Агенты только предлагают.",
  });
});

test("принять без правок не шлёт PATCH; отклонить шлёт reject", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "POST /api/projects/1/decisions/3/accept": { ...PROPOSED, status: "accepted" },
    "POST /api/projects/1/decisions/3/reject": { ...PROPOSED, status: "rejected" },
  });
  renderAt("/p/1/kb/decisions");
  await user.click(await screen.findByRole("button", { name: "Принять ADR-3" }));
  await waitFor(() => expect(sent(calls, "POST", "/api/projects/1/decisions/3/accept")).toHaveLength(1));
  expect(sent(calls, "PATCH", "/api/projects/1/decisions/3")).toHaveLength(0);
  await user.click(await screen.findByRole("button", { name: "Отклонить ADR-3" }));
  await waitFor(() => expect(sent(calls, "POST", "/api/projects/1/decisions/3/reject")).toHaveLength(1));
});

test("записать решение: поля и пути области уходят предложением", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "POST /api/projects/1/decisions": adr({ id: 4, num: 4, status: "proposed", title: "Новое" }),
    "GET /api/projects/1/decisions/4": adr({ id: 4, num: 4, status: "proposed", title: "Новое" }),
  });
  renderAt("/p/1/kb/decisions/new");
  await user.type(await screen.findByLabelText("Заголовок"), "Новое");
  await user.type(screen.getByLabelText("Решение"), "Делаем так");
  await user.type(screen.getByLabelText("Путь области"), "app/web/{Enter}");
  expect(screen.getByRole("list", { name: "Пути области" }).textContent).toContain("app/web/");
  await user.click(screen.getByRole("button", { name: "Записать" }));
  await waitFor(() => expect(sent(calls, "POST", "/api/projects/1/decisions")).toHaveLength(1));
  expect(sent(calls, "POST", "/api/projects/1/decisions")[0]?.body).toMatchObject({
    title: "Новое",
    decision: "Делаем так",
    scope: ["app/web/"],
  });
  expect(await screen.findByRole("heading", { name: /ADR-4: Новое/ })).toBeTruthy();
});

test("страница решения и «Заменить новым»: контекст заполнен, старое заменяется", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "GET /api/projects/1/decisions/1": adr(),
    "POST /api/projects/1/decisions": adr({ id: 5, num: 5, status: "proposed", title: "Postgres" }),
    "POST /api/projects/1/decisions/1/supersede": adr({ status: "superseded", superseded_by: 5 }),
    "GET /api/projects/1/decisions/5": adr({ id: 5, num: 5, title: "Postgres" }),
  });
  renderAt("/p/1/kb/decisions/1");
  expect(await screen.findByRole("heading", { name: /ADR-1: SQLite вместо Postgres/ })).toBeTruthy();
  expect(screen.getByText("Один писатель.")).toBeTruthy();
  expect(screen.getByText("Postgres — тяжело ставить.")).toBeTruthy();
  await user.click(screen.getByRole("link", { name: "Заменить новым" }));
  const context = (await screen.findByLabelText("Контекст")) as HTMLTextAreaElement;
  expect(context.value).toContain("Заменяет ADR-1");
  expect(context.value).toContain("Нужна простая установка.");
  await user.type(screen.getByLabelText("Заголовок"), "Postgres");
  await user.click(screen.getByRole("button", { name: "Заменить" }));
  await waitFor(() => expect(sent(calls, "POST", "/api/projects/1/decisions/1/supersede")).toHaveLength(1));
  expect(sent(calls, "POST", "/api/projects/1/decisions/1/supersede")[0]?.body).toEqual({ by: 5 });
});

test("замененное решение помечено ссылкой на новое", async () => {
  api({ "GET /api/projects/1/decisions/1": adr({ status: "superseded", superseded_by: 5 }) });
  renderAt("/p/1/kb/decisions/1");
  const link = await screen.findByRole("link", { name: "ADR-5" });
  expect(link.getAttribute("href")).toBe("/p/1/kb/decisions/5");
  expect(link.closest("p")?.textContent).toContain("заменено");
  expect(screen.queryByRole("link", { name: "Заменить новым" })).toBeNull();
});

test("старая страница «Решения» ссылается на журнал решений", async () => {
  api({
    "GET /api/projects/1/kb": kbTree({ pages: [{ ...(kbTree().pages[0]!), id: 6, kind: "decisions", title: "Решения" }] }),
    "GET /api/projects/1/kb/pages/6": { ...kbPage({ id: 6, kind: "decisions", title: "Решения" }), links: [], backlinks: [] },
  });
  renderAt("/p/1/kb/6");
  const link = await screen.findByRole("link", { name: "журнале решений" });
  expect(link.getAttribute("href")).toBe("/p/1/kb/decisions");
});

test("задача: «Решения по этим файлам» — принятые по путям scope без повторов", async () => {
  api({
    "GET /api/projects/1/tasks/SPR-1-WEB-A": {
      ...task({ id: "SPR-1-WEB-A", scope: ["app/server/src/db/", "app/server/"] }),
      body: "x",
      events: [],
    },
    "GET /api/projects/1/tasks": [],
    "GET /api/agents": [],
    "GET /api/projects/1/tasks/SPR-1-WEB-A/links": { links: [], backlinks: [] },
    "GET /api/projects/1/decisions?status=accepted&path=app%2Fserver%2Fsrc%2Fdb%2F": [adr()],
    "GET /api/projects/1/decisions?status=accepted&path=app%2Fserver%2F": [adr(), adr({ id: 9, num: 9, title: "Журнал аудита" })],
  });
  renderAt("/p/1/tasks/SPR-1-WEB-A");
  const block = await screen.findByRole("region", { name: "Решения по этим файлам" });
  expect(within(block).getAllByRole("link")).toHaveLength(2);
  expect(within(block).getByRole("link", { name: "ADR-9" }).getAttribute("href")).toBe("/p/1/kb/decisions/9");
  expect(within(block).getByText("SQLite вместо Postgres")).toBeTruthy();
});

test("задача без решений по файлам: блока нет", async () => {
  api({
    "GET /api/projects/1/tasks/SPR-1-WEB-A": { ...task({ id: "SPR-1-WEB-A", scope: ["app/web/"] }), body: "x", events: [] },
    "GET /api/projects/1/tasks": [],
    "GET /api/agents": [],
    "GET /api/projects/1/tasks/SPR-1-WEB-A/links": { links: [], backlinks: [] },
    "GET /api/projects/1/decisions?status=accepted&path=app%2Fweb%2F": [],
  });
  renderAt("/p/1/tasks/SPR-1-WEB-A");
  await screen.findByRole("region", { name: "Связи" });
  await waitFor(() => expect(screen.queryByText("решения…")).toBeNull());
  expect(screen.queryByRole("region", { name: "Решения по этим файлам" })).toBeNull();
});
