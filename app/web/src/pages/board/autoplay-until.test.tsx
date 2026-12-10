import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { FakeSocket, json, mockApi, renderAt } from "../../test/helpers.tsx";
import { project, task } from "../../test/fixtures.ts";
import { formatUntil, localInputToIso } from "./AutoplayUntilDialog.tsx";

afterEach(() => {
  toast.dismiss();
  cleanup();
  vi.unstubAllGlobals();
  FakeSocket.reset();
  localStorage.clear();
});

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const CHECKS = { full: { running: 0, waiting: 0, limit: 2 }, fast: { running: 0, waiting: 0, limit: 4 }, running: 0, waiting: 0 };
const WAITING = { tasks: [], load: { runners: { live: 0, idle: 0, max: 5 }, auto_start: false, engines: [], checks: CHECKS } };
const TASKS = [task({ id: "SPR-1-WEB-A", title: "Новая А", status: "new", scope: ["a.ts"] })];

const pad = (n: number) => String(n).padStart(2, "0");
/** Значение поля datetime-local через `ms` миллисекунд от сейчас. */
function localValue(ms: number): string {
  const d = new Date(Date.now() + ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const HOUR = 3_600_000;

function board(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project()],
    "GET /api/projects/1": project(),
    "GET /api/projects/1/tasks": TASKS,
    "GET /api/projects/1/runners": [],
    "GET /api/projects/1/waiting": WAITING,
    ...over,
  });
}

const puts = (calls: { method: string; url: string; body: unknown }[]) => calls.filter((c) => c.method === "PUT").map((c) => [c.url, c.body]);

async function openForm() {
  renderAt("/p/1");
  await screen.findByText("Новая А");
  const fab = screen.getByRole("button", { name: /^Автоплей/ });
  await waitFor(() => expect(fab.hasAttribute("disabled")).toBe(false));
  await userEvent.click(fab);
  const dialog = await screen.findByRole("dialog");
  return { fab, dialog };
}

test("localInputToIso: местное время → абсолютный ISO по часовому поясу", () => {
  const prev = process.env.TZ;
  try {
    process.env.TZ = "Asia/Almaty";
    expect(localInputToIso("2026-12-10T22:00", Date.parse("2026-12-10T00:00:00Z"))).toEqual({ ok: true, iso: "2026-12-10T17:00:00.000Z" });
    process.env.TZ = "America/New_York";
    expect(localInputToIso("2026-12-10T22:00", Date.parse("2026-12-10T00:00:00Z"))).toEqual({ ok: true, iso: "2026-12-11T03:00:00.000Z" });
  } finally {
    if (prev === undefined) delete process.env.TZ;
    else process.env.TZ = prev;
  }
});

test("localInputToIso: пустое, битое и прошедшее — ошибка, прошедшее не становится завтрашним", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  expect(localInputToIso("", now)).toEqual({ ok: false, error: "Укажите дату и время" });
  expect(localInputToIso("   ", now).ok).toBe(false);
  expect(localInputToIso("не время", now)).toEqual({ ok: false, error: "Некорректные дата и время" });
  expect(localInputToIso("2020-01-01T10:00", now)).toEqual({ ok: false, error: "Это время уже прошло: выберите будущее" });
});

test("форма: конкретный срок уходит абсолютным ISO, срок из ответа сервера виден в статусе", async () => {
  const value = localValue(2 * HOUR);
  const expected = new Date(value).toISOString();
  const served = "2026-12-31T18:30:00.000Z";
  let on = false;
  const { calls } = board({
    "GET /api/projects/1": () => json(project({ auto_start: on })),
    "PUT /api/projects/1/autoplay": () => {
      on = true;
      return json({ enabled: true, until: served });
    },
    "GET /api/projects/1/autoplay": { enabled: true, until: served },
  });
  const { fab, dialog } = await openForm();
  expect(within(dialog).getByText(/Местное время браузера \(/)).toBeTruthy();
  fireEvent.change(within(dialog).getByLabelText("Выключить автоплей в"), { target: { value } });
  await userEvent.click(within(dialog).getByRole("button", { name: "Включить до этого времени" }));
  await waitFor(() => expect(puts(calls)).toEqual([["/api/projects/1/autoplay", { enabled: true, until: expected }]]));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(fab.getAttribute("aria-pressed")).toBe("true"));
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe(`идёт: 0 в работе · осталось 1 · до ${formatUntil(served)}`));
});

test("форма: «До вечера» отправляет evening, «Без срока» — включение без until", async () => {
  const served = "2026-12-10T14:00:00.000Z";
  const { calls } = board({
    "PUT /api/projects/1/autoplay": async (req: Request) => {
      const body = (await req.json()) as { until?: string };
      return json({ enabled: true, until: body.until === "evening" ? served : null });
    },
  });
  const { dialog } = await openForm();
  await userEvent.click(within(dialog).getByRole("button", { name: "До вечера" }));
  await screen.findByText(`Автоплей включён до ${formatUntil(served)} · alpha`);
  expect(puts(calls)).toEqual([["/api/projects/1/autoplay", { enabled: true, until: "evening" }]]);
});

test("форма: пустой и прошедший ввод не отправляются; ввод остаётся", async () => {
  const { calls } = board();
  const { fab, dialog } = await openForm();
  const submit = within(dialog).getByRole("button", { name: "Включить до этого времени" });
  await userEvent.click(submit);
  expect((await within(dialog).findByRole("alert")).textContent).toBe("Укажите дату и время");
  const input = within(dialog).getByLabelText("Выключить автоплей в") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "2020-01-01T10:00" } });
  await userEvent.click(submit);
  expect((await within(dialog).findByRole("alert")).textContent).toBe("Это время уже прошло: выберите будущее");
  expect(input.value).toBe("2020-01-01T10:00");
  expect(puts(calls)).toEqual([]);
  expect(fab.getAttribute("aria-pressed")).toBe("false");
});

test("форма: отказ сервера оставляет форму и ввод, автоплей не включается; повторная отправка исключена во время запроса", async () => {
  let release: () => void = () => {};
  let n = 0;
  const { calls } = board({
    "PUT /api/projects/1/autoplay": () => {
      n++;
      if (n === 1) return new Promise<Response>((resolve) => (release = () => resolve(json({ error: "bad_request", message: "срок в прошлом" }, 400))));
      return json({ enabled: true, until: null });
    },
  });
  const { fab, dialog } = await openForm();
  const value = localValue(HOUR);
  fireEvent.change(within(dialog).getByLabelText("Выключить автоплей в"), { target: { value } });
  const submit = within(dialog).getByRole("button", { name: "Включить до этого времени" });
  fireEvent.click(submit);
  await waitFor(() => expect(submit.hasAttribute("disabled")).toBe(true));
  fireEvent.click(submit);
  fireEvent.click(within(dialog).getByRole("button", { name: "Без срока" }));
  release();
  expect((await within(dialog).findByRole("alert")).textContent).toBe("срок в прошлом");
  expect(puts(calls)).toHaveLength(1);
  expect((within(dialog).getByLabelText("Выключить автоплей в") as HTMLInputElement).value).toBe(value);
  expect(fab.getAttribute("aria-pressed")).toBe("false");
  await userEvent.click(within(dialog).getByRole("button", { name: "Без срока" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(puts(calls)).toHaveLength(2);
});

test("выключение — быстрое действие без формы: PUT enabled:false", async () => {
  let on = true;
  const { calls } = board({
    "GET /api/projects/1": () => json(project({ auto_start: on })),
    "GET /api/projects/1/autoplay": { enabled: true, until: null },
    "PUT /api/projects/1/autoplay": () => {
      on = false;
      return json({ enabled: false, until: null });
    },
  });
  renderAt("/p/1");
  await screen.findByText("Новая А");
  const fab = await screen.findByRole("button", { name: /^Автоплей/, pressed: true });
  await userEvent.click(fab);
  await screen.findByText("Автоплей выключен · alpha");
  expect(puts(calls)).toEqual([["/api/projects/1/autoplay", { enabled: false }]]);
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() => expect(fab.getAttribute("aria-pressed")).toBe("false"));
});

test("срок истёк на сервере: интерфейс сам обновляется и показывает выключенный автоплей", async () => {
  let expired = false;
  board({
    "GET /api/projects/1": () => json(project({ auto_start: !expired })),
    "GET /api/projects/1/autoplay": () => json(expired ? { enabled: false, until: null } : { enabled: true, until: new Date(Date.now() + 300).toISOString() }),
  });
  renderAt("/p/1");
  await screen.findByText("Новая А");
  const fab = await screen.findByRole("button", { name: /^Автоплей/, pressed: true });
  await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/· до /));
  expired = true;
  await waitFor(() => expect(fab.getAttribute("aria-pressed")).toBe("false"), { timeout: 4000 });
  expect(screen.getByRole("status").textContent).toBe("");
});

const THREE = [project(), project({ id: 2, name: "beta", path: "/work/beta" }), project({ id: 3, name: "gamma", path: "/work/gamma" })];
const SCOPED = [
  task({ id: "SPR-1-WEB-Q1", title: "Альфа 1", status: "new", project_id: 1, scope: ["a.ts"] }),
  task({ id: "SPR-2-WEB-Q3", title: "Бета 1", status: "new", project_id: 2, scope: ["c.ts"] }),
  task({ id: "SPR-3-WEB-Q4", title: "Гамма 1", status: "new", project_id: 3, scope: ["d.ts"] }),
];

test("общая доска: «Включить везде» шлёт один срок каждому кандидату; частичная ошибка остаётся видна", async () => {
  const state: Record<number, boolean> = {};
  let betaFails = true;
  const value = localValue(3 * HOUR);
  const expected = new Date(value).toISOString();
  const { calls } = mockApi({
    "GET /api/health": HEALTH,
    "GET /api/tasks": SCOPED,
    "GET /api/projects": () => json(THREE.map((p) => ({ ...p, auto_start: state[p.id] ?? false }))),
    "PUT /api/projects/1/autoplay": () => ((state[1] = true), json({ enabled: true, until: expected })),
    "PUT /api/projects/2/autoplay": () => {
      if (betaFails) return json({ error: "internal", message: "сбой беты" }, 500);
      state[2] = true;
      return json({ enabled: true, until: expected });
    },
    "PUT /api/projects/3/autoplay": () => ((state[3] = true), json({ enabled: true, until: expected })),
    "GET /api/projects/1/autoplay": { enabled: true, until: expected },
    "GET /api/projects/3/autoplay": { enabled: true, until: expected },
    "GET /api/projects/2/autoplay": { enabled: true, until: expected },
  });
  const user = userEvent.setup();
  renderAt("/board");
  await screen.findByText("Альфа 1");
  const fab = screen.getByRole("button", { name: /^Автоплей/ });
  await waitFor(() => expect(fab.hasAttribute("disabled")).toBe(false));
  await user.click(fab);
  await user.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Включить везде, где есть задачи" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("Выключить автоплей в"), { target: { value } });
  await user.click(within(dialog).getByRole("button", { name: "Включить до этого времени" }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe("Не удалось включить в проектах: beta");
  expect(puts(calls)).toEqual([
    ["/api/projects/1/autoplay", { enabled: true, until: expected }],
    ["/api/projects/2/autoplay", { enabled: true, until: expected }],
    ["/api/projects/3/autoplay", { enabled: true, until: expected }],
  ]);
  expect((within(dialog).getByLabelText("Выключить автоплей в") as HTMLInputElement).value).toBe(value);
  // повтор касается только неудавшегося проекта
  betaFails = false;
  await user.click(within(dialog).getByRole("button", { name: "Включить до этого времени" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(puts(calls).slice(3)).toEqual([["/api/projects/2/autoplay", { enabled: true, until: expected }]]);
});

test("общая доска: срок включённого проекта виден в меню по ответу сервера", async () => {
  const served = "2026-12-31T18:30:00.000Z";
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/tasks": SCOPED,
    "GET /api/projects": THREE.map((p) => (p.id === 2 ? { ...p, auto_start: true } : p)),
    "GET /api/projects/2/autoplay": { enabled: true, until: served },
  });
  const user = userEvent.setup();
  renderAt("/board");
  await screen.findByText("Альфа 1");
  const fab = screen.getByRole("button", { name: /^Автоплей/ });
  await waitFor(() => expect(fab.hasAttribute("disabled")).toBe(false));
  await user.click(fab);
  const items = within(await screen.findByRole("menu")).getAllByRole("menuitemcheckbox");
  await waitFor(() => expect(items[1]!.textContent).toBe(`betaосталось 1 · до ${formatUntil(served)}`));
});
