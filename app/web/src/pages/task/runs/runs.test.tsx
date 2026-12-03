import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { COMPLEXITY_LABEL, MODEL_SOURCE_LABEL, type Run, type RunFeed, type RunFeedItem, type Usage } from "@sheberhana/shared";
import { connectEvents } from "../../../events.ts";
import { FakeSocket, mockApi, newClient } from "../../../test/helpers.tsx";
import { run } from "../../../test/fixtures.ts";
import { RunsPanel } from "./RunsPanel.tsx";
import { FEED_THROTTLE_MS, feedKeys } from "./RunFeed.tsx";
import { LIVE_LIMIT, appendLive, parseLog } from "./log.ts";

/** Сколько подписок `subscribeEvents` сейчас живо. */
const subs = vi.hoisted(() => ({ active: 0 }));
vi.mock("../../../events.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../../events.ts")>();
  return {
    ...orig,
    subscribeEvents: (fn: Parameters<typeof orig.subscribeEvents>[0]) => {
      const off = orig.subscribeEvents(fn);
      subs.active++;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        subs.active--;
        off();
      };
    },
  };
});

const PID = 1;
const TASK = "SPR-1-WEB-ADD_X";
const RUNS = `GET /api/projects/${PID}/runs?task=${TASK}`;
const LOG = (id: number) => `GET /api/projects/${PID}/runs/${id}/log`;
const LINE = '[data-part="line"]';
const TEXT = '[data-part="text"]';
const TOOL = '[data-part="tool"]';
const TIME = '[data-part="time"]';

function usage(over: Partial<Usage> = {}): Usage {
  return {
    run_id: 7,
    status: "ok",
    turns: 12,
    input: 1000,
    output: 2000,
    cache_read: 30_000,
    cache_write: 4000,
    cost_usd: 0.274,
    model: "opus",
    ...over,
  };
}

function finished(over: Partial<Run> = {}): Run {
  return run({ finished: "2026-11-20 10:05:00", status: "ok", exit_code: 0, seconds: 300, ...over });
}

let client: QueryClient;
let closeEvents: (() => void) | null = null;

function show() {
  return render(
    <QueryClientProvider client={client}>
      <RunsPanel pid={PID} taskId={TASK} />
    </QueryClientProvider>,
  );
}

function text(body: string): Response {
  return new Response(body, { status: 200, headers: { "Content-Type": "text/plain" } });
}

/** Раскрытый запуск по умолчанию — лента; переключиться на сырой лог (без переноса фокуса). */
async function toLog() {
  fireEvent.click(await screen.findByRole("button", { name: "Лог" }));
}

beforeEach(() => {
  FakeSocket.reset();
  client = newClient();
});

afterEach(() => {
  cleanup();
  closeEvents?.();
  closeEvents = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("таблица: новые сверху, роль проверки, токены с разбивкой, цена и итог по задаче", async () => {
  mockApi({
    [RUNS]: [
      { run: finished({ id: 7, agent: "dev-1", engine: "claude", model: "opus" }), usage: usage({ run_id: 7 }) },
      {
        run: finished({ id: 9, agent: "rev-1", role: "reviewer", engine: "codex", status: "error", exit_code: 1 }),
        usage: usage({ run_id: 9, turns: 3, input: 500, output: 500, cache_read: 0, cache_write: 0, cost_usd: 0.05 }),
      },
      { run: finished({ id: 8, agent: "dev-2", status: "stopped", exit_code: null }), usage: null },
    ],
  });
  show();
  const table = await screen.findByRole("table");
  const rows = within(table).getAllByRole("row").slice(1);
  expect(rows.map((r) => r.getAttribute("data-run"))).toEqual(["9", "8", "7"]);

  expect(rows[0].textContent).toContain("rev-1");
  expect(rows[0].textContent).toContain("проверка");
  expect(rows[0].textContent).toContain("error, код 1");
  expect(rows[0].textContent).toContain("$0.05");
  expect(rows[0].textContent).toContain("3");

  expect(rows[1].textContent).toContain("stopped, код —");
  expect(rows[1].textContent).toContain("—");

  expect(rows[2].textContent).toContain("исполнитель");
  expect(rows[2].textContent).toContain("opus");
  expect(rows[2].textContent).toContain("5 мин 00 с");
  const tok = within(rows[2]).getByText("37 тыс.");
  expect(tok.getAttribute("title")).toBe("вход 1000, выход 2000, чтение кэша 30000, запись кэша 4000");
  expect(rows[2].textContent).toContain("$0.27");

  const total = screen.getByText(/Всего:/);
  expect(total.textContent).toBe("Всего: запусков 3 · токенов 38 тыс. · цена $0.32");
});

test("сервис прислал week_pct: «% недели» вместо цены, «≈» у оценок, «—» без процента, итог по задаче", async () => {
  mockApi({
    [RUNS]: [
      { run: finished({ id: 7, week_pct: 12.3 }), usage: usage({ run_id: 7 }) },
      { run: finished({ id: 8, week_pct: 0.42, estimate: true }), usage: usage({ run_id: 8 }) },
      { run: finished({ id: 9, week_pct: null }), usage: usage({ run_id: 9 }) },
    ],
  });
  show();
  const table = await screen.findByRole("table");
  expect(within(table).getByRole("columnheader", { name: "% недели" })).toBeTruthy();
  expect(within(table).queryByRole("columnheader", { name: "Цена" })).toBeNull();
  const rows = within(table).getAllByRole("row").slice(1);
  expect(rows.map((r) => r.getAttribute("data-run"))).toEqual(["9", "8", "7"]);
  expect(rows[0].textContent).not.toContain("$");
  expect(within(rows[1]).getByText("≈0,4%")).toBeTruthy();
  expect(within(rows[2]).getByText("12%")).toBeTruthy();
  expect(screen.getByText(/Всего:/).textContent).toBe("Всего: запусков 3 · токенов 111 тыс. · % недели ≈13%");
});

test("причина выбора модели и уровень сложности видны; старый запуск без полей выглядит как раньше", async () => {
  mockApi({
    [RUNS]: [
      {
        run: finished({
          id: 8,
          agent: "dev-1",
          engine: "claude",
          model: "claude-opus-5-5",
          complexity: "hard",
          model_source: "project_rule",
          model_reason: "правило проекта: сложная → claude-opus-5-5",
        }),
        usage: null,
      },
      { run: finished({ id: 7, agent: "dev-2", engine: "claude", model: "opus" }), usage: null },
    ],
  });
  show();
  const table = await screen.findByRole("table");
  const rows = within(table).getAllByRole("row").slice(1);

  const reason = within(rows[0]).getByText("правило проекта: сложная → claude-opus-5-5");
  expect(reason.className).toContain("text-muted-foreground");
  expect(within(rows[0]).getByText(COMPLEXITY_LABEL.hard)).toBeTruthy();
  const cell = rows[0].querySelectorAll("td")[2];
  expect(cell.getAttribute("title")).toBe(MODEL_SOURCE_LABEL.project_rule);

  expect(within(rows[1]).queryByText(COMPLEXITY_LABEL.hard)).toBeNull();
  expect(within(rows[1]).queryByText(/правило/)).toBeNull();
  expect(rows[1].querySelectorAll("td")[2].hasAttribute("title")).toBe(false);
  expect(rows[1].querySelectorAll("td")[2].textContent).toBe("claude / opus");
});

test("пустой список — «запусков не было»", async () => {
  mockApi({ [RUNS]: [] });
  show();
  expect(await screen.findByText("запусков не было")).toBeTruthy();
});

test("идущий запуск помечен «идёт», длительность считается от начала", async () => {
  const started = new Date(Date.now() - 65_000);
  const p = (n: number) => String(n).padStart(2, "0");
  const s = `${started.getFullYear()}-${p(started.getMonth() + 1)}-${p(started.getDate())} ${p(started.getHours())}:${p(started.getMinutes())}:${p(started.getSeconds())}`;
  mockApi({ [RUNS]: [{ run: run({ id: 7, started: s }), usage: null }] });
  show();
  const row = await screen.findByText("идёт");
  expect(row.closest("tr")?.textContent).toMatch(/1 мин 0[5-7] с/);
  expect(row.querySelector("i")).toBeTruthy();
});

test("клик раскрывает лог: строки трёх типов, \\n — перенос; второй клик закрывает", async () => {
  const log = [
    "2026-11-20 10:00:00 start worker dev-1 · SPR-1-WEB-ADD_X · claude",
    "2026-11-20 10:00:05 text Первая строка\\nвторая строка",
    "2026-11-20 10:00:07 step Bash: npm test",
    "2026-11-20 10:05:00 end ok, код 0 · 12 шагов · $0.27",
    "",
  ].join("\n");
  const { calls } = mockApi({ [RUNS]: [{ run: finished({ id: 7 }), usage: usage() }], [LOG(7)]: () => text(log) });
  show();
  const user = userEvent.setup();
  const row = (await screen.findAllByRole("row")).find((r) => r.getAttribute("data-run") === "7")!;
  await user.click(row);
  await toLog();
  const box = await screen.findByRole("log");
  expect(calls.some((c) => c.url === "/api/projects/1/runs/7/log")).toBe(true);

  const lines = box.querySelectorAll(LINE);
  expect([...lines].map((l) => l.getAttribute("data-type"))).toEqual(["start", "text", "step", "end"]);
  expect(lines[1].querySelector(TEXT)?.textContent).toBe("Первая строка\nвторая строка");
  expect(lines[2].querySelector(TOOL)?.textContent).toBe("Bash");
  expect(lines[2].querySelector(TEXT)?.textContent).toBe("Bash npm test");
  expect(lines[3].getAttribute("data-type")).toBe("end");
  expect(lines[3].querySelector('[data-part="type"]')?.textContent).toBe("end");
  expect(lines[0].querySelector(TIME)?.textContent).toBe("10:00:00");

  await user.click(row);
  expect(screen.queryByRole("log")).toBeNull();
});

test("пустой лог — «лога нет»", async () => {
  mockApi({ [RUNS]: [{ run: finished({ id: 7 }), usage: null }], [LOG(7)]: () => text("") });
  show();
  const user = userEvent.setup();
  await user.click(await screen.findByText("dev-1", { exact: false }));
  await toLog();
  expect(await screen.findByText("лога нет")).toBeTruthy();
  expect(subs.active).toBe(0);
});

test("живой запуск: run.event своего запуска дописываются, чужие — нет; run.finished перечитывает лог; отписка", async () => {
  closeEvents = connectEvents(client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  const sock = FakeSocket.last();
  sock.open();

  let logReads = 0;
  const live = run({ id: 7 });
  let runs: unknown = [{ run: live, usage: null }];
  mockApi({
    [RUNS]: () => new Response(JSON.stringify(runs), { headers: { "Content-Type": "application/json" } }),
    [LOG(7)]: () => {
      logReads++;
      return text(
        logReads === 1
          ? "2026-11-20 10:00:00 start worker dev-1\n"
          : "2026-11-20 10:00:00 start worker dev-1\n2026-11-20 10:00:01 text из файла\n2026-11-20 10:00:02 end ok, код 0\n",
      );
    },
  });
  const view = show();
  const user = userEvent.setup();
  await user.click(await screen.findByText("идёт"));
  await toLog();
  const box = await screen.findByRole("log");
  await waitFor(() => expect(subs.active).toBe(1));

  const ev = (run_id: number, event: unknown) => ({ type: "run.event", run_id, project_id: PID, task_id: TASK, event });
  act(() => {
    sock.emit(ev(7, { type: "text", text: "живой\nтекст" }));
    sock.emit(ev(8, { type: "text", text: "чужой" }));
    sock.emit(ev(7, { type: "step", tool: "Read", text: "a.ts" }));
    sock.emit(ev(7, { type: "usage", ...usage(), run_id: undefined }));
  });
  await waitFor(() => expect(box.querySelectorAll(LINE)).toHaveLength(3));
  const lines = box.querySelectorAll(LINE);
  expect(lines[1].querySelector(TEXT)?.textContent).toBe("живой\nтекст");
  expect(lines[2].getAttribute("data-type")).toBe("step");
  expect(lines[2].querySelector(TOOL)?.textContent).toBe("Read");
  expect(box.textContent).not.toContain("чужой");

  // окончание чужого запуска — ничего
  act(() => sock.emit({ type: "run.finished", run: finished({ id: 8 }), usage: null }));
  expect(logReads).toBe(1);

  const done = finished({ id: 7 });
  runs = [{ run: done, usage: usage() }];
  act(() => sock.emit({ type: "run.finished", run: done, usage: usage() }));
  await waitFor(() => expect(logReads).toBe(2));
  await waitFor(() => expect(screen.getByRole("log").textContent).toContain("из файла"));
  const after = screen.getByRole("log").querySelectorAll(LINE);
  expect([...after].map((l) => l.getAttribute("data-type"))).toEqual(["start", "text", "end"]);
  expect(subs.active).toBe(0);
  await waitFor(() => expect(screen.queryByText("идёт")).toBeNull());

  // после перечитывания новые события не дописываются
  act(() => sock.emit(ev(7, { type: "text", text: "поздно" })));
  expect(screen.getByRole("log").textContent).not.toContain("поздно");

  view.unmount();
  expect(subs.active).toBe(0);
});

test("размонтирование и закрытие лога снимают подписку", async () => {
  mockApi({ [RUNS]: [{ run: run({ id: 7 }), usage: null }], [LOG(7)]: () => text("2026-11-20 10:00:00 start x\n") });
  const view = show();
  const user = userEvent.setup();
  const row = (await screen.findByText("идёт")).closest("tr")!;
  await user.click(row);
  await toLog();
  await screen.findByRole("log");
  await waitFor(() => expect(subs.active).toBe(1));
  await user.click(row);
  expect(subs.active).toBe(0);

  await user.click(row);
  await toLog();
  await screen.findByRole("log");
  await waitFor(() => expect(subs.active).toBe(1));
  view.unmount();
  expect(subs.active).toBe(0);
});

test("корень с data-pid/data-task, заголовок только для чтения с экрана; строка раскрывается Enter и пробелом", async () => {
  mockApi({ [RUNS]: [{ run: finished({ id: 7 }), usage: null }], [LOG(7)]: () => text("2026-11-20 10:00:00 start x\n") });
  const { container } = show();
  const root = container.querySelector("section")!;
  expect(root.getAttribute("data-pid")).toBe(String(PID));
  expect(root.getAttribute("data-task")).toBe(TASK);
  expect(screen.getByRole("heading", { name: "Запуски" }).classList.contains("sr-only")).toBe(true);

  const user = userEvent.setup();
  const row = (await screen.findAllByRole("row")).find((r) => r.getAttribute("data-run") === "7")!;
  expect(row.getAttribute("aria-expanded")).toBe("false");
  await user.tab();
  expect(document.activeElement).toBe(row);
  await user.keyboard("{Enter}");
  await toLog();
  expect(await screen.findByRole("log", { name: "Лог запуска 7" })).toBeTruthy();
  expect(row.getAttribute("aria-expanded")).toBe("true");
  expect(row.getAttribute("data-state")).toBe("selected");
  await user.keyboard(" ");
  expect(screen.queryByRole("log")).toBeNull();
  expect(row.getAttribute("aria-expanded")).toBe("false");
});

test("ошибка списка — «Повторить» перезапрашивает", async () => {
  let n = 0;
  mockApi({
    [RUNS]: () => {
      n++;
      return n === 1
        ? new Response(JSON.stringify({ error: "упало" }), { status: 500, headers: { "Content-Type": "application/json" } })
        : new Response("[]", { headers: { "Content-Type": "application/json" } });
    },
  });
  show();
  const user = userEvent.setup();
  expect(await screen.findByText("Запуски не загрузились")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Повторить" }));
  expect(await screen.findByText("запусков не было")).toBeTruthy();
});

test("ошибка лога — «Лог не открылся»", async () => {
  mockApi({
    [RUNS]: [{ run: finished({ id: 7 }), usage: null }],
    [LOG(7)]: () => new Response(JSON.stringify({ error: "нет файла" }), { status: 404, headers: { "Content-Type": "application/json" } }),
  });
  show();
  const user = userEvent.setup();
  await user.click(await screen.findByText("dev-1", { exact: false }));
  await toLog();
  expect(await screen.findByText("Лог не открылся")).toBeTruthy();
});

/** Даёт лог-блоку размеры, которых нет в jsdom; `scrollTop` становится обычным полем. */
function fakeScroll(el: HTMLElement, size: { height: number; client: number }) {
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => size.height });
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => size.client });
  Object.defineProperty(el, "scrollTop", { configurable: true, writable: true, value: 0 });
}

test("идущий запуск: лог держится внизу, ушли вверх — «К концу» возвращает и снова прилипает", async () => {
  closeEvents = connectEvents(client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  const sock = FakeSocket.last();
  sock.open();
  mockApi({ [RUNS]: [{ run: run({ id: 7 }), usage: null }], [LOG(7)]: () => text("2026-11-20 10:00:00 start x\n") });
  show();
  const user = userEvent.setup();
  await user.click(await screen.findByText("идёт"));
  await toLog();
  const box = await screen.findByRole("log");
  await waitFor(() => expect(subs.active).toBe(1));
  const size = { height: 1000, client: 200 };
  fakeScroll(box, size);
  const say = (t: string) =>
    act(() => sock.emit({ type: "run.event", run_id: 7, project_id: PID, task_id: TASK, event: { type: "text", text: t } }));

  say("раз");
  expect(box.scrollTop).toBe(1000);
  expect(screen.queryByRole("button", { name: "К концу" })).toBeNull();

  // ушли вверх — не дёргаем, показываем кнопку
  box.scrollTop = 100;
  fireEvent.scroll(box);
  const toEnd = await screen.findByRole("button", { name: "К концу" });
  size.height = 1200;
  say("два");
  expect(box.scrollTop).toBe(100);

  await user.click(toEnd);
  expect(box.scrollTop).toBe(1200);
  expect(screen.queryByRole("button", { name: "К концу" })).toBeNull();

  size.height = 1400;
  say("три");
  expect(box.scrollTop).toBe(1400);
});

test("законченный запуск: прокрутка вверх кнопку «К концу» не показывает", async () => {
  mockApi({ [RUNS]: [{ run: finished({ id: 7 }), usage: null }], [LOG(7)]: () => text("2026-11-20 10:00:00 start x\n") });
  show();
  const user = userEvent.setup();
  await user.click(await screen.findByText("dev-1", { exact: false }));
  await toLog();
  const box = await screen.findByRole("log");
  fakeScroll(box, { height: 1000, client: 200 });
  box.scrollTop = 100;
  fireEvent.scroll(box);
  expect(screen.queryByRole("button", { name: "К концу" })).toBeNull();
});

const FEED = (id: number) => `GET /api/projects/${PID}/runs/${id}/feed`;

function feedItem(over: Partial<RunFeedItem> = {}): RunFeedItem {
  return { kind: "other", at: "2026-11-20 10:00:00", title: "шаг", text: "", count: 1, ...over };
}

function feedOf(items: RunFeedItem[], over: Partial<RunFeed> = {}): RunFeed {
  return { run_id: 7, items, truncated: false, bytes: 100, ...over };
}

const FULL_FEED = feedOf([
  feedItem({ kind: "start", title: "начал: worker dev-1" }),
  feedItem({ kind: "think", at: "2026-11-20 10:00:02", title: "подумал", text: "раз\nдва\nтри\nчетыре\nпять" }),
  feedItem({
    kind: "read",
    at: "2026-11-20 10:00:03",
    until: "2026-11-20 10:00:09",
    title: "прочитал 3 файла",
    text: "a.ts\nb.ts\nc.ts",
    tool: "Read",
    count: 3,
  }),
  feedItem({ kind: "edit", at: "2026-11-20 10:01:00", title: "изменил app/x.ts", text: "app/x.ts", tool: "Edit" }),
  feedItem({ kind: "run", at: "2026-11-20 10:02:00", title: "запустил npm test", text: "npm test", tool: "Bash" }),
  feedItem({ kind: "end", at: "2026-11-20 10:05:00", title: "ok, код 0 · 12 шагов" }),
]);

test("лента по умолчанию: виды с подписями, время диапазоном, счётчик ×N, мысль свёрнута с «ещё»", async () => {
  const { calls } = mockApi({ [RUNS]: [{ run: finished({ id: 7 }), usage: null }], [FEED(7)]: FULL_FEED });
  show();
  const user = userEvent.setup();
  await user.click(await screen.findByText("dev-1", { exact: false }));
  const list = await screen.findByRole("list", { name: "Лента запуска 7" });
  expect(calls.some((c) => c.url === "/api/projects/1/runs/7/feed")).toBe(true);
  expect(calls.some((c) => c.url === "/api/projects/1/runs/7/log")).toBe(false);
  expect(screen.getByRole("button", { name: "Лента" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("button", { name: "Лог" }).getAttribute("aria-pressed")).toBe("false");

  const items = [...list.querySelectorAll<HTMLElement>('[data-part="item"]')];
  expect(items.map((i) => i.dataset.kind)).toEqual(["start", "think", "read", "edit", "run", "end"]);
  expect(items.map((i) => i.querySelector('[data-part="kind"]')?.textContent)).toEqual([
    "начало",
    "подумал",
    "прочитал",
    "изменил",
    "запустил",
    "итог",
  ]);
  expect(items[2].querySelector(TIME)?.textContent).toBe("10:00:03–10:00:09");
  expect(items[0].querySelector(TIME)?.textContent).toBe("10:00:00");
  expect(items[2].querySelector('[data-part="count"]')?.textContent).toBe("×3");
  expect(items[3].querySelector('[data-part="count"]')).toBeNull();
  expect(items[2].querySelector('[data-part="title"]')?.textContent).toBe("прочитал 3 файла");
  expect(items[2].querySelector(TEXT)?.textContent).toBe("a.ts\nb.ts\nc.ts");
  expect(items[5].querySelector('[data-part="title"]')?.textContent).toBe("ok, код 0 · 12 шагов");
  // у мысли подпись не повторяется заголовком, текст свёрнут до трёх строк
  expect(items[1].querySelector('[data-part="title"]')).toBeNull();
  expect(items[1].querySelector(TEXT)?.textContent).toBe("раз\nдва\nтри…");
  await user.click(within(items[1]).getByRole("button", { name: "ещё" }));
  expect(items[1].querySelector(TEXT)?.textContent).toBe("раз\nдва\nтри\nчетыре\nпять");
  expect(within(items[1]).getByRole("button", { name: "свернуть" })).toBeTruthy();
  expect(screen.queryByText(/показан конец/)).toBeNull();
  expect(subs.active).toBe(0);
});

test("«Лог» грузит сырой лог, «Лента» возвращает ленту", async () => {
  const { calls } = mockApi({
    [RUNS]: [{ run: finished({ id: 7 }), usage: null }],
    [FEED(7)]: FULL_FEED,
    [LOG(7)]: () => text("2026-11-20 10:00:00 start worker dev-1\n"),
  });
  show();
  const user = userEvent.setup();
  await user.click(await screen.findByText("dev-1", { exact: false }));
  await screen.findByRole("list", { name: "Лента запуска 7" });
  await user.click(screen.getByRole("button", { name: "Лог" }));
  expect(await screen.findByRole("log", { name: "Лог запуска 7" })).toBeTruthy();
  expect(calls.some((c) => c.url === "/api/projects/1/runs/7/log")).toBe(true);
  expect(screen.queryByRole("list", { name: "Лента запуска 7" })).toBeNull();
  expect(screen.getByRole("button", { name: "Лог" }).getAttribute("aria-pressed")).toBe("true");
  await user.click(screen.getByRole("button", { name: "Лента" }));
  expect(await screen.findByRole("list", { name: "Лента запуска 7" })).toBeTruthy();
  expect(screen.queryByRole("log")).toBeNull();
});

test("truncated — пометка «показан конец»; пустая лента — «шагов нет»; ошибка — «Лента не открылась»", async () => {
  mockApi({
    [RUNS]: [
      { run: finished({ id: 9 }), usage: null },
      { run: finished({ id: 8 }), usage: null },
      { run: finished({ id: 7 }), usage: null },
    ],
    [FEED(9)]: feedOf([feedItem({ kind: "end", title: "ok" })], { run_id: 9, truncated: true }),
    [FEED(8)]: feedOf([], { run_id: 8 }),
    [FEED(7)]: () => new Response(JSON.stringify({ error: "нет" }), { status: 500, headers: { "Content-Type": "application/json" } }),
  });
  show();
  const user = userEvent.setup();
  const row = async (id: number) => (await screen.findAllByRole("row")).find((r) => r.getAttribute("data-run") === String(id))!;
  await user.click(await row(9));
  expect(await screen.findByText("показан конец: лог длинный, целиком — во вкладке «Лог»")).toBeTruthy();
  expect(screen.getByRole("list", { name: "Лента запуска 9" })).toBeTruthy();
  await user.click(await row(8));
  expect(await screen.findByText("шагов нет")).toBeTruthy();
  expect(screen.queryByText(/показан конец/)).toBeNull();
  await user.click(await row(7));
  expect(await screen.findByText("Лента не открылась")).toBeTruthy();
});

test("живой запуск: run.event перечитывает ленту не чаще раза в 2 с, run.finished — один раз и отписка", async () => {
  closeEvents = connectEvents(client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  const sock = FakeSocket.last();
  sock.open();
  let reads = 0;
  mockApi({
    [RUNS]: [{ run: run({ id: 7 }), usage: null }],
    [FEED(7)]: () => {
      reads++;
      const items = [feedItem({ kind: "start", title: "начал" })];
      if (reads >= 2) items.push(feedItem({ kind: "read", title: `прочитал ${reads}.ts`, at: "2026-11-20 10:00:01" }));
      return new Response(JSON.stringify(feedOf(items)), { headers: { "Content-Type": "application/json" } });
    },
  });
  const view = show();
  const user = userEvent.setup();
  await user.click(await screen.findByText("идёт"));
  const list = await screen.findByRole("list", { name: "Лента запуска 7" });
  expect(subs.active).toBe(1);
  expect(reads).toBe(1);

  const ev = (run_id: number) => ({ type: "run.event", run_id, project_id: PID, task_id: TASK, event: { type: "text", text: "x" } });
  act(() => sock.emit(ev(8)));
  expect(reads).toBe(1);
  act(() => sock.emit(ev(7)));
  await waitFor(() => expect(list.textContent).toContain("прочитал 2.ts"));
  expect(reads).toBe(2);
  // ещё события в пределах 2 с — одно отложенное перечитывание
  act(() => {
    sock.emit(ev(7));
    sock.emit(ev(7));
  });
  await new Promise((r) => setTimeout(r, 200));
  expect(reads).toBe(2);
  await waitFor(() => expect(reads).toBe(3), { timeout: 3000 });
  await waitFor(() => expect(list.textContent).toContain("прочитал 3.ts"));

  act(() => sock.emit({ type: "run.finished", run: finished({ id: 8 }), usage: null }));
  expect(reads).toBe(3);
  act(() => sock.emit({ type: "run.finished", run: finished({ id: 7 }), usage: null }));
  await waitFor(() => expect(reads).toBe(4));
  expect(subs.active).toBe(0);
  act(() => sock.emit(ev(7)));
  await new Promise((r) => setTimeout(r, 50));
  expect(reads).toBe(4);
  view.unmount();
  expect(subs.active).toBe(0);
}, 10_000);

/** Идущий запуск 7 с лентой: сокет, раскрытая строка, список ленты. `feed(n)` — ответ на n-е чтение. */
async function liveFeed(feed: (n: number) => Response | Promise<Response>) {
  closeEvents = connectEvents(client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  const sock = FakeSocket.last();
  sock.open();
  const state = { reads: 0 };
  mockApi({ [RUNS]: [{ run: run({ id: 7 }), usage: null }], [FEED(7)]: () => feed(++state.reads) });
  show();
  const user = userEvent.setup();
  await user.click(await screen.findByText("идёт"));
  const list = await screen.findByRole("list", { name: "Лента запуска 7" });
  await waitFor(() => expect(subs.active).toBe(1));
  /** Сдвиг часов: следующее `run.event` не упирается в ограничение «раз в 2 с». */
  let shift = 0;
  const realNow = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift);
  const event = () => {
    shift += FEED_THROTTLE_MS + 1;
    act(() => sock.emit({ type: "run.event", run_id: 7, project_id: PID, task_id: TASK, event: { type: "text", text: "x" } }));
  };
  const finish = () => act(() => sock.emit({ type: "run.finished", run: finished({ id: 7 }), usage: null }));
  return { sock, user, list, state, event, finish };
}

const feedJson = (items: RunFeedItem[], over: Partial<RunFeed> = {}) =>
  new Response(JSON.stringify(feedOf(items, over)), { headers: { "Content-Type": "application/json" } });

/** Лента из n шагов «прочитал k.ts». */
const steps = (n: number) =>
  Array.from({ length: n }, (_, k) =>
    feedItem({ kind: "read", title: `прочитал ${k + 1}.ts`, at: `2026-11-20 10:00:${String(k).padStart(2, "0")}` }),
  );

test("идущий запуск: лента держится внизу, ушли вверх — «К концу» возвращает и снова прилипает; после конца кнопки нет", async () => {
  const { user, list, event, finish } = await liveFeed((n) => feedJson(steps(n)));
  const size = { height: 1000, client: 200 };
  fakeScroll(list, size);

  event();
  await waitFor(() => expect(list.textContent).toContain("прочитал 2.ts"));
  expect(list.scrollTop).toBe(1000);
  expect(screen.queryByRole("button", { name: "К концу" })).toBeNull();

  // почти у низа (в пределах 16 px) — всё ещё «внизу»
  list.scrollTop = 790;
  fireEvent.scroll(list);
  expect(screen.queryByRole("button", { name: "К концу" })).toBeNull();

  // ушли вверх — не дёргаем, показываем кнопку
  list.scrollTop = 100;
  fireEvent.scroll(list);
  const toEnd = await screen.findByRole("button", { name: "К концу" });
  size.height = 1200;
  event();
  await waitFor(() => expect(list.textContent).toContain("прочитал 3.ts"));
  expect(list.scrollTop).toBe(100);

  await user.click(toEnd);
  expect(list.scrollTop).toBe(1200);
  expect(screen.queryByRole("button", { name: "К концу" })).toBeNull();

  size.height = 1400;
  event();
  await waitFor(() => expect(list.textContent).toContain("прочитал 4.ts"));
  expect(list.scrollTop).toBe(1400);

  // вернулись к низу прокруткой — кнопка уходит сама
  list.scrollTop = 100;
  fireEvent.scroll(list);
  expect(await screen.findByRole("button", { name: "К концу" })).toBeTruthy();
  list.scrollTop = 1200;
  fireEvent.scroll(list);
  expect(screen.queryByRole("button", { name: "К концу" })).toBeNull();

  // запуск закончился: ушли вверх — кнопки нет, лента не дёргается
  list.scrollTop = 100;
  fireEvent.scroll(list);
  expect(await screen.findByRole("button", { name: "К концу" })).toBeTruthy();
  size.height = 1600;
  finish();
  await waitFor(() => expect(list.textContent).toContain("прочитал 5.ts"));
  expect(screen.queryByRole("button", { name: "К концу" })).toBeNull();
  expect(list.scrollTop).toBe(100);
});

test("законченный запуск: прокрутка ленты вверх кнопку «К концу» не показывает", async () => {
  mockApi({ [RUNS]: [{ run: finished({ id: 7 }), usage: null }], [FEED(7)]: feedOf(steps(3)) });
  show();
  const user = userEvent.setup();
  await user.click(await screen.findByText("dev-1", { exact: false }));
  const list = await screen.findByRole("list", { name: "Лента запуска 7" });
  fakeScroll(list, { height: 1000, client: 200 });
  list.scrollTop = 100;
  fireEvent.scroll(list);
  expect(screen.queryByRole("button", { name: "К концу" })).toBeNull();
});

test("живая лента: ответ более раннего перечитывания, пришедший позже, не затирает свежий", async () => {
  let release: (r: Response) => void = () => {};
  const slow = new Promise<Response>((r) => (release = r));
  const { list, state, event, finish } = await liveFeed((n) => (n === 2 ? slow : feedJson(steps(n))));
  event();
  await waitFor(() => expect(state.reads).toBe(2));
  finish();
  await waitFor(() => expect(list.textContent).toContain("прочитал 3.ts"));
  await act(async () => {
    release(feedJson([feedItem({ kind: "note", title: "устаревший ответ" })]));
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(list.textContent).toContain("прочитал 3.ts");
  expect(list.textContent).not.toContain("устаревший ответ");
});

test("живая лента: ошибка перечитывания — «Лента не обновилась» над прежней лентой; удачное чтение её снимает", async () => {
  const { list, event, finish } = await liveFeed((n) =>
    n === 2
      ? new Response(JSON.stringify({ error: "упало" }), { status: 500, headers: { "Content-Type": "application/json" } })
      : feedJson(steps(n)),
  );
  event();
  expect(await screen.findByText("Лента не обновилась")).toBeTruthy();
  expect(screen.queryByText("Лента не открылась")).toBeNull();
  expect(screen.getByRole("list", { name: "Лента запуска 7" })).toBe(list);
  expect(list.textContent).toContain("прочитал 1.ts");
  finish();
  await waitFor(() => expect(list.textContent).toContain("прочитал 3.ts"));
  expect(screen.queryByText("Лента не обновилась")).toBeNull();
});

test("живая лента: сервис отбросил начало — раскрытая мысль остаётся раскрытой, соседняя не раскрывается", async () => {
  const think = (sec: number, word: string) =>
    feedItem({ kind: "think", title: "подумал", at: `2026-11-20 10:00:0${sec}`, text: `${word}1\n${word}2\n${word}3\n${word}4` });
  const head = feedItem({ kind: "start", title: "начал" });
  const { user, list, event } = await liveFeed((n) =>
    n === 1 ? feedJson([head, think(1, "а"), think(2, "б")]) : feedJson([think(1, "а"), think(2, "б"), think(3, "в")], { truncated: true }),
  );
  const texts = () => [...list.querySelectorAll(TEXT)].map((t) => t.textContent);
  await user.click(within(list.querySelectorAll<HTMLElement>('[data-part="item"]')[2]).getByRole("button", { name: "ещё" }));
  expect(texts()).toEqual(["а1\nа2\nа3…", "б1\nб2\nб3\nб4"]);
  event();
  await waitFor(() => expect(list.textContent).toContain("в1"));
  expect(texts()).toEqual(["а1\nа2\nа3…", "б1\nб2\nб3\nб4", "в1\nв2\nв3…"]);
});

/** `run.event` без сдвига часов: попадает в окно «раз в 2 с» и ставит отложенное перечитывание. */
const lateEvent = (sock: FakeSocket) =>
  act(() => sock.emit({ type: "run.event", run_id: 7, project_id: PID, task_id: TASK, event: { type: "text", text: "x" } }));

test("живая лента: run.finished при ожидающем перечитывании отменяет его — после финиша ровно одно чтение", async () => {
  const { sock, list, state, event, finish } = await liveFeed((n) => feedJson(steps(n)));
  event();
  await waitFor(() => expect(list.textContent).toContain("прочитал 2.ts"));
  expect(state.reads).toBe(2);

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  lateEvent(sock);
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(state.reads).toBe(2);
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  finish();
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(state.reads).toBe(3);
  // отложенное перечитывание снято: дальше ни одного запроса /feed
  await act(() => vi.advanceTimersByTimeAsync(FEED_THROTTLE_MS * 3));
  expect(state.reads).toBe(3);
  vi.useRealTimers();
  await waitFor(() => expect(list.textContent).toContain("прочитал 3.ts"));
  await new Promise((r) => setTimeout(r, 50));
  expect(state.reads).toBe(3);
  expect(subs.active).toBe(0);
});

test("живая лента: размонтирование при ожидающем перечитывании снимает таймер — запросов /feed больше нет", async () => {
  const { sock, list, state, event } = await liveFeed((n) => feedJson(steps(n)));
  event();
  await waitFor(() => expect(list.textContent).toContain("прочитал 2.ts"));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  lateEvent(sock);
  expect(state.reads).toBe(2);
  cleanup();
  expect(subs.active).toBe(0);
  await act(() => vi.advanceTimersByTimeAsync(FEED_THROTTLE_MS * 3));
  expect(state.reads).toBe(2);
});

test("лента: подписи «искал», «спросил», «заметка», «шаг»; текст, равный заголовку, не повторяется", async () => {
  mockApi({
    [RUNS]: [{ run: finished({ id: 7 }), usage: null }],
    [FEED(7)]: feedOf([
      feedItem({ kind: "search", at: "2026-11-20 10:00:01", title: "искал TODO", text: "TODO в app/" }),
      feedItem({ kind: "ask", at: "2026-11-20 10:00:02", title: "какой вариант?", text: "какой вариант?" }),
      feedItem({ kind: "note", at: "2026-11-20 10:00:03", title: "заметка в задачу", text: "сделано" }),
      feedItem({ kind: "other", at: "2026-11-20 10:00:04", title: "TodoWrite", text: "TodoWrite" }),
    ]),
  });
  show();
  const user = userEvent.setup();
  await user.click(await screen.findByText("dev-1", { exact: false }));
  const list = await screen.findByRole("list", { name: "Лента запуска 7" });
  const items = [...list.querySelectorAll<HTMLElement>('[data-part="item"]')];
  expect(items.map((i) => i.querySelector('[data-part="kind"]')?.textContent)).toEqual(["искал", "спросил", "заметка", "шаг"]);
  expect(items.map((i) => i.querySelector('[data-part="title"]')?.textContent)).toEqual([
    "искал TODO",
    "какой вариант?",
    "заметка в задачу",
    "TodoWrite",
  ]);
  expect(items.map((i) => i.querySelector(TEXT)?.textContent ?? null)).toEqual(["TODO в app/", null, "сделано", null]);
});

test("ключи ленты: по времени и виду, у совпавших — номер; сдвиг начала ключи не меняет", () => {
  const a = feedItem({ kind: "read", at: "2026-11-20 10:00:01" });
  const b = feedItem({ kind: "edit", at: "2026-11-20 10:00:01" });
  const all = feedKeys([feedItem(), a, b, a]);
  expect(new Set(all).size).toBe(4);
  expect(all[3]).toBe("2026-11-20 10:00:01|read|1");
  expect(feedKeys([a, b, a])).toEqual(all.slice(1));
});

test("разбор лога и буфер живых строк", () => {
  expect(parseLog("2026-11-20 10:00:00 end\nмусор\n")).toEqual([
    { time: "2026-11-20 10:00:00", type: "end", text: "" },
    { time: "", type: "", text: "мусор" },
  ]);
  let buf = [] as ReturnType<typeof parseLog>;
  for (let i = 0; i < LIVE_LIMIT + 5; i++) buf = appendLive(buf, { time: "", type: "text", text: String(i) });
  expect(buf).toHaveLength(LIVE_LIMIT);
  expect(buf[0].text).toBe("5");
  expect(buf.at(-1)?.text).toBe(String(LIVE_LIMIT + 4));
});
