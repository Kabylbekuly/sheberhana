import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { OrchestraDetail } from "@sheberhana/shared";
import { setLanguageForTests } from "@/i18n";
import { connectEvents } from "../../../events.ts";
import { qk } from "../../../api.ts";
import { FakeSocket, json, mockApi, renderAt } from "../../../test/helpers.tsx";
import { orchestra, orchestraBuild, orchestraDetail, project } from "../../../test/fixtures.ts";
import { pickOption } from "../../../test/select.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const BASE = {
  "GET /api/health": HEALTH,
  "GET /api/projects": [project({ id: 1, name: "alpha" })],
  "GET /api/projects/1": project({ id: 1, name: "alpha" }),
};
const URL = "/p/1/orchestras/7";
const O = "/api/orchestras/7";

let closeEvents: (() => void) | null = null;

beforeEach(() => {
  FakeSocket.reset();
  localStorage.clear();
});
afterEach(async () => {
  cleanup();
  closeEvents?.();
  closeEvents = null;
  vi.unstubAllGlobals();
  await setLanguageForTests("ru");
});

const btn = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

async function open(detail: OrchestraDetail, extra: Record<string, unknown> = {}, url = URL) {
  const api = mockApi({ ...BASE, [`GET ${O}`]: detail, ...extra });
  const r = renderAt(url);
  await screen.findByRole("toolbar", { name: "Действия оркестра" });
  return { ...api, ...r };
}

test("шапка, этапы и три колонки", async () => {
  await open(orchestraDetail({ stage: "build", spent_total: 1.5 }));
  expect(screen.getByRole("heading", { level: 1, name: "Оркестр №7" })).toBeTruthy();
  expect(screen.getByText("Сделать вход по почте")).toBeTruthy();
  expect(screen.getByText("идёт чат")).toBeTruthy();
  expect(screen.getByText("$1.50")).toBeTruthy();

  const stages = within(screen.getByRole("list", { name: "Этапы оркестра" })).getAllByRole("listitem");
  expect(stages.map((s) => s.dataset.stage)).toEqual(["team", "need", "build", "summary", "swarm", "report"]);
  expect(stages.map((s) => s.dataset.state)).toEqual(["done", "done", "current", "next", "next", "next"]);
  expect(stages[2]!.getAttribute("aria-current")).toBe("step");
  expect(stages[2]!.textContent).toContain("как сделать");

  for (const name of ["Команда", "Чат", "Итог"]) expect(screen.getByRole("heading", { level: 2, name })).toBeTruthy();
});

test("команда ждёт: «Одобрить роли» активна и шлёт approve", async () => {
  const detail = orchestraDetail({ stage: "team" });
  const { calls } = await open(detail, {
    [`POST ${O}/team/approve`]: () => json({ ...detail, stage: "need" }),
  });
  expect(btn("Одобрить роли").disabled).toBe(false);
  expect(btn("Запустить рой").disabled).toBe(true);
  expect(btn("Пересобрать чат").disabled).toBe(true);
  expect(btn("Пауза")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Продолжить" })).toBeNull();

  await userEvent.setup().click(btn("Одобрить роли"));
  await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url === `${O}/team/approve`)).toBe(true));
  expect(calls.find((c) => c.url === `${O}/team/approve`)?.body).toEqual({});
});

test("доступность кнопок на разных статусах", async () => {
  // чат идёт — роли уже одобрены
  await open(orchestraDetail({ stage: "need" }));
  expect(btn("Одобрить роли").disabled).toBe(true);
  cleanup();

  // команда без ролей — одобрять нечего
  await open(orchestraDetail({ stage: "team", roles: [] }));
  expect(btn("Одобрить роли").disabled).toBe(true);
  cleanup();

  // пауза
  await open(orchestraDetail({ orchestra: orchestra({ status: "paused" }), stage: "need" }));
  expect(btn("Продолжить")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Пауза" })).toBeNull();
  cleanup();

  // итог собирается — рой нельзя, пересборка можно
  await open(
    orchestraDetail({ orchestra: orchestra({ status: "summary" }), stage: "summary", result: { state: "running", plan_id: null, error: "" } }),
  );
  expect(btn("Запустить рой").disabled).toBe(true);
  expect(screen.getByRole("link", { name: "Пересобрать чат" }).getAttribute("href")).toBe("/p/1/orchestras/7/summary");
  cleanup();

  // сбой — пересобрать можно
  await open(orchestraDetail({ orchestra: orchestra({ status: "failed" }), stage: "need" }));
  expect(screen.getByRole("link", { name: "Пересобрать чат" })).toBeTruthy();
  expect(btn("Остановить")).toBeTruthy();
  cleanup();

  // готово — ни остановки, ни паузы, переключатели выключены
  await open(orchestraDetail({ orchestra: orchestra({ status: "done" }), stage: "report" }));
  expect(screen.queryByRole("button", { name: "Остановить" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Пауза" })).toBeNull();
  expect((screen.getByRole("switch", { name: "Автопилот" }) as HTMLButtonElement).disabled).toBe(true);
});

test("«Автопилот» и «Автопилот роя» шлют PATCH и отражают ответ", async () => {
  const user = userEvent.setup();
  let current = orchestra();
  const { calls } = await open(orchestraDetail(), {
    [`PATCH ${O}`]: async (req: Request) => {
      const body = (await req.json()) as Partial<typeof current>;
      current = { ...current, ...body };
      return json(current);
    },
  });
  const auto = screen.getByRole("switch", { name: "Автопилот" });
  const autoSwarm = screen.getByRole("switch", { name: "Автопилот роя" });
  expect(auto.getAttribute("aria-checked")).toBe("false");

  await user.click(auto);
  await waitFor(() => expect(auto.getAttribute("aria-checked")).toBe("true"));
  expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ autopilot: true });

  await user.click(autoSwarm);
  await waitFor(() => expect(autoSwarm.getAttribute("aria-checked")).toBe("true"));
  expect(calls.filter((c) => c.method === "PATCH").at(-1)?.body).toEqual({ autopilot_swarm: true });
});

test("ошибка PATCH: переключатель не меняется", async () => {
  const user = userEvent.setup();
  await open(orchestraDetail(), {
    [`PATCH ${O}`]: () => json({ error: "conflict", message: "нельзя" }, 409),
  });
  const auto = screen.getByRole("switch", { name: "Автопилот" });
  await user.click(auto);
  await waitFor(() => expect((auto as HTMLButtonElement).disabled).toBe(false));
  expect(auto.getAttribute("aria-checked")).toBe("false");
});

test("«Запустить рой» — только после подтверждения", async () => {
  const user = userEvent.setup();
  const detail = orchestraDetail({
    orchestra: orchestra({ status: "summary" }),
    stage: "summary",
    result: { state: "ready", plan_id: 5, error: "" },
  });
  const { calls } = await open(detail, {
    [`POST ${O}/swarm`]: () => json({ ...detail, orchestra: orchestra({ status: "swarm" }), stage: "swarm" }),
  });
  expect(btn("Запустить рой").disabled).toBe(false);
  await user.click(btn("Запустить рой"));
  expect(calls.some((c) => c.url === `${O}/swarm`)).toBe(false);
  const dlg = await screen.findByRole("alertdialog");
  await user.click(within(dlg).getByRole("button", { name: "Запустить рой" }));
  await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url === `${O}/swarm`)).toBe(true));
});

test("«Остановить» — с подтверждением", async () => {
  const user = userEvent.setup();
  const { calls } = await open(orchestraDetail(), {
    [`POST ${O}/stop`]: () => json(orchestra({ status: "stopped" })),
  });
  await user.click(btn("Остановить"));
  const dlg = await screen.findByRole("alertdialog");
  await user.click(within(dlg).getByRole("button", { name: "Остановить" }));
  await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url === `${O}/stop`)).toBe(true));
});

test("старая сборка: только просмотр, переключатель сборок меняет адрес", async () => {
  const user = userEvent.setup();
  const builds = [
    { number: 1, status: "rebuilt" as const },
    { number: 2, status: "running" as const },
  ];
  const last = orchestraDetail({ stage: "team", build: orchestraBuild({ id: 12, number: 2 }), builds });
  const old = orchestraDetail({ stage: "team", build: orchestraBuild({ number: 1, status: "rebuilt" }), builds });
  const { calls, router } = await open(last, { [`GET ${O}?build=1`]: old });
  expect(btn("Одобрить роли").disabled).toBe(false);

  const select = screen.getByLabelText("Сборка") as HTMLSelectElement;
  expect(select.value).toBe("2");
  await pickOption(user, select, "1");
  await waitFor(() => expect(router.state.location.search).toBe("?build=1"));
  expect(await screen.findByText("Старая сборка 1 — только просмотр")).toBeTruthy();
  expect(calls.some((c) => c.url === `${O}?build=1`)).toBe(true);
  expect(btn("Одобрить роли").disabled).toBe(true);
  expect(screen.queryByRole("button", { name: "Остановить" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Пауза" })).toBeNull();
  expect((screen.getByRole("switch", { name: "Автопилот" }) as HTMLButtonElement).disabled).toBe(true);

  await pickOption(user, screen.getByLabelText("Сборка"), "2");
  await waitFor(() => expect(router.state.location.search).toBe(""));
  await waitFor(() => expect(screen.queryByText(/только просмотр/)).toBeNull());
});

test("старая сборка по прямой ссылке ?build=1", async () => {
  const old = orchestraDetail({
    build: orchestraBuild({ number: 1, status: "rebuilt" }),
    builds: [
      { number: 1, status: "rebuilt" },
      { number: 2, status: "running" },
    ],
  });
  mockApi({ ...BASE, [`GET ${O}?build=1`]: old });
  renderAt(`${URL}?build=1`);
  expect(await screen.findByText("Старая сборка 1 — только просмотр")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Открыть последнюю сборку" }).getAttribute("href")).toBe(URL);
});

test("событие orchestra.typing меняет writing в кэше без перезапроса", async () => {
  const { calls, client } = await open(orchestraDetail());
  closeEvents = connectEvents(client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  FakeSocket.last().open();
  const gets = () => calls.filter((c) => c.method === "GET" && c.url === O).length;
  const before = gets();

  act(() =>
    FakeSocket.last().emit({ type: "orchestra.typing", project_id: 1, orchestra_id: 7, build: 1, writing: ["analyst"] }),
  );
  await waitFor(() => expect(client.getQueryData<OrchestraDetail>(qk.orchestra(7))?.writing).toEqual(["analyst"]));

  // чужой оркестр и чужая сборка не трогают кэш
  act(() => FakeSocket.last().emit({ type: "orchestra.typing", project_id: 1, orchestra_id: 8, build: 1, writing: ["x"] }));
  act(() => FakeSocket.last().emit({ type: "orchestra.typing", project_id: 1, orchestra_id: 7, build: 2, writing: ["y"] }));
  expect(client.getQueryData<OrchestraDetail>(qk.orchestra(7))?.writing).toEqual(["analyst"]);
  expect(gets()).toBe(before);
});

test("ошибка загрузки и «не найден»", async () => {
  mockApi({ ...BASE, [`GET ${O}`]: () => json({ error: "boom", message: "сломалось" }, 500) });
  renderAt(URL);
  expect(await screen.findByText("сломалось")).toBeTruthy();
  cleanup();

  mockApi({ ...BASE, [`GET ${O}`]: () => json({ error: "not_found", message: "нет" }, 404) });
  renderAt(URL);
  expect(await screen.findByRole("link", { name: "К списку оркестров" })).toBeTruthy();
});

test("английский интерфейс: страница оркестра показывает английские заголовки и кнопки", async () => {
  await setLanguageForTests("en");
  mockApi({ ...BASE, [`GET ${O}`]: orchestraDetail({ stage: "team", spent_total: 1.5 }) });
  renderAt(URL);
  await screen.findByRole("toolbar", { name: "Orchestra actions" });

  expect(screen.getByRole("heading", { level: 1, name: "Orchestra #7" })).toBeTruthy();
  expect(screen.getByText("chat running")).toBeTruthy();
  for (const name of ["Team", "Chat", "Summary"]) {
    expect(screen.getByRole("heading", { level: 2, name })).toBeTruthy();
  }
  expect(btn("Approve roles").disabled).toBe(false);
  expect(btn("Rebuild chat").disabled).toBe(true);
  expect(btn("Launch swarm").disabled).toBe(true);
  expect(btn("Pause")).toBeTruthy();
  expect(btn("Stop")).toBeTruthy();
  expect(screen.getByRole("switch", { name: "Autopilot" })).toBeTruthy();
  expect(screen.getByRole("switch", { name: "Swarm autopilot" })).toBeTruthy();
});
