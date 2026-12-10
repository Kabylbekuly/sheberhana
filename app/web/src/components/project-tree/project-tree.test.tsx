// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, expect, test, vi } from "vitest";
import type { ChatView } from "@sheberhana/shared";
import { SidebarProvider } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { dashboard, dashboardProject, project } from "../../test/fixtures.ts";
import { json, mockApi, newClient, sent } from "../../test/helpers.tsx";
import { ProjectTree } from "./ProjectTree.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

function chat(id: number, over: Partial<ChatView> = {}): ChatView {
  return {
    id,
    project_id: 1,
    title: `чат ${id}`,
    agent_id: null,
    archived: false,
    created: "2026-12-03 10:00:00",
    updated: "2026-12-03 10:00:00",
    agent_name: null,
    engine: null,
    model: null,
    spent_usd: 0,
    ...over,
  };
}

function Where() {
  const l = useLocation();
  return <output data-testid="where">{l.pathname}</output>;
}

function setup(url: string, pid: number | null = 1) {
  const client = newClient();
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <TooltipProvider>
          <SidebarProvider>
            <Routes>
              <Route path="*" element={<ProjectTree pid={pid} />} />
            </Routes>
            <Where />
          </SidebarProvider>
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const PROJECTS = [project({ id: 1, name: "beta" }), project({ id: 2, name: "alpha" }), project({ id: 3, name: "old", archived: true })];
const DASH = dashboard({ projects: [dashboardProject({ id: 1, state: "waiting" }), dashboardProject({ id: 2, state: "idle" })] });

test("проекты по имени, отключённые скрыты; раскрыт только текущий; раскрытие запоминается", async () => {
  mockApi({ "GET /api/projects": PROJECTS, "GET /api/dashboard": DASH, "GET /api/projects/1/chats": [] });
  const user = userEvent.setup();
  setup("/p/1");
  const links = await screen.findAllByRole("link", { name: /alpha|beta|old/ });
  expect(links.map((l) => l.textContent)).toEqual(["Aalpha", "Bbeta"]);
  expect(await screen.findByRole("link", { name: "Документы" })).toBeTruthy();
  expect(screen.getAllByRole("link", { name: "Доска" })).toHaveLength(1);

  await user.click(screen.getByRole("button", { name: "Свернуть проект beta" }));
  expect(screen.queryByRole("link", { name: "Документы" })).toBeNull();
  expect(JSON.parse(window.localStorage.getItem("sheberhana.projectTree.open") ?? "{}")).toEqual({ "1": false });
});

test("раскрытое меню: точный набор ссылок — проект, чаты, доска, документы, подключение; «О проекте» и «Настройки» нет", async () => {
  mockApi({ "GET /api/projects": PROJECTS, "GET /api/dashboard": DASH, "GET /api/projects/1/chats": [chat(5)] });
  setup("/p/1");
  await screen.findByRole("link", { name: "чат 5" });
  const nav = document.querySelector<HTMLElement>("[data-slot=project-tree]")!;
  const hrefs = within(nav).getAllByRole("link").map((l) => [l.textContent, l.getAttribute("href")]);
  expect(hrefs).toEqual([
    ["Aalpha", "/p/2"],
    ["Bbeta", "/p/1"],
    ["чат 5", "/p/1/c/5"],
    ["Доска", "/p/1"],
    ["Документы", "/p/1/docs"],
    ["Подключить новый проект", "/projects/new"],
  ]);
  expect(within(nav).getAllByRole("button").map((b) => b.textContent)).toContain("Новый чат");
  // адреса бывших пунктов ничего не подсвечивают
  cleanup();
  for (const url of ["/p/1/overview", "/p/1/agents", "/projects/1/edit"]) {
    setup(url);
    await screen.findByRole("link", { name: "Документы" });
    expect(document.querySelector("[aria-current=page]")).toBeNull();
    cleanup();
  }
});

test("раскрытие чужого проекта грузит его чаты, запомненное восстанавливается", async () => {
  window.localStorage.setItem("sheberhana.projectTree.open", JSON.stringify({ "2": true }));
  const { calls } = mockApi({
    "GET /api/projects": PROJECTS,
    "GET /api/dashboard": DASH,
    "GET /api/projects/1/chats": [],
    "GET /api/projects/2/chats": [chat(7, { project_id: 2, title: "про альфу" })],
  });
  setup("/p/1");
  expect(await screen.findByRole("link", { name: "про альфу" })).toBeTruthy();
  expect(calls.some((c) => c.url.startsWith("/api/projects/2/chats"))).toBe(true);
});

test("чаты — последние по активности сверху, до 15, «Ещё N» раскрывает остальные", async () => {
  const many = Array.from({ length: 18 }, (_, i) =>
    chat(i + 1, { updated: `2026-12-03 10:${String(i).padStart(2, "0")}:00` }),
  );
  mockApi({ "GET /api/projects": PROJECTS, "GET /api/dashboard": DASH, "GET /api/projects/1/chats": many });
  const user = userEvent.setup();
  setup("/p/1");
  const first = await screen.findByRole("link", { name: "чат 18" });
  const chatLinks = () => screen.getAllByRole("link", { name: /^чат \d+$/ }).map((l) => l.textContent);
  expect(chatLinks()).toHaveLength(15);
  expect(chatLinks()[0]).toBe("чат 18");
  expect(first.getAttribute("href")).toBe("/p/1/c/18");
  await user.click(screen.getByRole("button", { name: "Ещё 3" }));
  expect(chatLinks()).toHaveLength(18);
  expect(chatLinks().at(-1)).toBe("чат 1");
  expect(screen.queryByRole("button", { name: /Ещё/ })).toBeNull();
});

test("«Новый чат» создаёт чат один раз и переходит на него", async () => {
  let release: (r: Response) => void = () => {};
  const { calls } = mockApi({
    "GET /api/projects": PROJECTS,
    "GET /api/dashboard": DASH,
    "GET /api/projects/1/chats": [],
    "POST /api/projects/1/chats": () => new Promise<Response>((res) => (release = res)),
  });
  const user = userEvent.setup();
  setup("/p/1");
  const btn = await screen.findByRole("button", { name: "Новый чат" });
  await user.click(btn);
  await user.click(btn);
  await waitFor(() => expect(sent(calls, "POST", "/api/projects/1/chats")).toHaveLength(1));
  expect(sent(calls, "POST", "/api/projects/1/chats")[0]?.body).toEqual({});
  release(json(chat(42)));
  await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/p/1/c/42"));
  expect(sent(calls, "POST", "/api/projects/1/chats")).toHaveLength(1);
});

test("активный пункт выделен по адресу: чат, доска (и задачи), документы", async () => {
  mockApi({ "GET /api/projects": PROJECTS, "GET /api/dashboard": DASH, "GET /api/projects/1/chats": [chat(5)] });
  const cases: [string, string][] = [
    ["/p/1/c/5", "чат 5"],
    ["/p/1/tasks/SPR-1-WEB-X", "Доска"],
    ["/p/1", "Доска"],
    ["/p/1/docs/9", "Документы"],
    ["/p/1/kb", "Документы"],
    ["/p/1/kb/7/edit", "Документы"],
    ["/p/1/kb/trash", "Документы"],
  ];
  for (const [url, name] of cases) {
    setup(url);
    const link = await screen.findByRole("link", { name });
    expect(link.getAttribute("aria-current")).toBe("page");
    expect(link.getAttribute("data-active")).toBe("true");
    const others = within(link.closest("ul") as HTMLElement).getAllByRole("link").filter((l) => l !== link);
    expect(others.some((l) => l.getAttribute("aria-current") === "page")).toBe(false);
    cleanup();
  }
});

test("граф проекта (/kb/graph) не подсвечивает «Документы»", async () => {
  mockApi({ "GET /api/projects": PROJECTS, "GET /api/dashboard": DASH, "GET /api/projects/1/chats": [chat(5)] });
  for (const url of ["/p/1/kb/graph", "/p/1/kb/graph/3"]) {
    setup(url);
    const link = await screen.findByRole("link", { name: "Документы" });
    expect(link.getAttribute("aria-current")).toBeNull();
    expect(link.getAttribute("data-active")).not.toBe("true");
    cleanup();
  }
});

test("ошибка загрузки чатов не ломает меню", async () => {
  mockApi({
    "GET /api/projects": PROJECTS,
    "GET /api/dashboard": DASH,
    "GET /api/projects/1/chats": () => json({ error: "сбой" }, 500),
  });
  setup("/p/1");
  expect(await screen.findByText("чаты не загрузились")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Документы" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "alpha" })).toBeTruthy();
});

test("ссылка «Подключить новый проект» ведёт на /projects/new", async () => {
  mockApi({ "GET /api/projects": PROJECTS, "GET /api/dashboard": DASH, "GET /api/projects/1/chats": [] });
  setup("/p/1");
  const link = await screen.findByRole("link", { name: "Подключить новый проект" });
  expect(link.getAttribute("href")).toBe("/projects/new");
});
