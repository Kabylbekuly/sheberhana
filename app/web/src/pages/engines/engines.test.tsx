import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { FakeSocket, json, mockApi, newClient, sent } from "../../test/helpers.tsx";
import { EnginePing } from "../models/EnginePing.tsx";
import { MemoryReserve } from "./MemoryReserve.tsx";
import { RunLimits } from "./RunLimits.tsx";
import { Reliability } from "./Reliability.tsx";
import { engineInfo, model } from "../../test/fixtures.ts";
import { toast } from "sonner";
import { optionLabels, pickOption } from "../../test/select.ts";

vi.mock("sonner", async (orig) => ({ ...(await orig<typeof import("sonner")>()), toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const SETTINGS = { window: 20, min_runs: 5, max_failure_share: 0.25, overrides: {} };
const GB = 2 ** 30;
const memory = (over: Record<string, unknown> = {}) => ({
  total_bytes: 16 * GB,
  available_bytes: Math.round(2.3 * GB),
  min_free_mb: 2048,
  auto_min_free_mb: 2048,
  custom: false,
  agent_mb: 512,
  ...over,
});

const limits = (over: Record<string, unknown> = {}, machine: Record<string, unknown> = {}) => ({
  run_silent_min: 25,
  run_max_min: 120,
  default_silent_min: 25,
  default_max_min: 120,
  custom_silent: false,
  custom_max: false,
  machine: { load1: 3.58, cores: 12, load_limit: 24, pressure: "normal", swap_used_bytes: 3.5 * GB, swap_total_bytes: 5 * GB, overloaded: null, ...machine },
  ...over,
});

beforeEach(() => {
  localStorage.clear();
  FakeSocket.reset();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/engines": [engineInfo()],
    "GET /api/models": [model(), model({ id: 2, model_id: "gpt-x", provider: "openai" })],
    "GET /api/engines/reliability": { settings: SETTINGS, items: [] },
    "GET /api/engines/memory": memory(),
    "GET /api/engines/run-limits": limits(),
    ...over,
  });
}

const ping = (over: Record<string, unknown> = {}) => ({ name: "claude", ok: true, message: "ok", seconds: 3, ...over });

// Разделы «Движки» переехали в «Модели и движки» (SPR-73): проверка подключения — EnginePing,
// служебные разделы рисуются своими компонентами внутри раскрытия «Дополнительно».
function renderNode(node: ReactNode) {
  return render(<QueryClientProvider client={newClient()}>{node}</QueryClientProvider>);
}

const MODELS = [model(), model({ id: 2, model_id: "gpt-x", provider: "openai" })];

test("открытие не запускает проверку подключения", async () => {
  const { calls } = api();
  renderNode(<EnginePing engine={engineInfo()} models={MODELS} />);
  expect(await screen.findByRole("button", { name: "Проверить подключение" })).toBeTruthy();
  expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  expect(calls.filter((c) => c.url.includes("/ping"))).toHaveLength(0);
});

test("не установлен: кнопка неактивна", async () => {
  api({ "GET /api/engines": [engineInfo({ installed: false, version: undefined, message: "нет в PATH" })] });
  renderNode(<EnginePing engine={engineInfo({ installed: false, version: undefined, message: "нет в PATH" })} models={MODELS} />);
  const btn = await screen.findByRole("button", { name: "Проверить подключение" });
  expect((btn as HTMLButtonElement).disabled).toBe(true);
});

test("проверка без модели и с выбранной; в списке только модели провайдера", async () => {
  const { calls } = api({
    "POST /api/engines/claude/ping": ping({
      usage: { status: "ok", turns: 1, input: 100, output: 20, cache_read: 0, cache_write: 0, cost_usd: 0.01, model: "claude-sonnet-5-5" },
    }),
  });
  renderNode(<EnginePing engine={engineInfo()} models={MODELS} />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Модель" }));
  const select = await screen.findByLabelText("Модель для claude");
  const labels = await optionLabels(user, select);
  expect(labels).toContain("claude-sonnet-5-5");
  expect(labels).not.toContain("gpt-x");
  await user.click(screen.getByRole("button", { name: "Проверить подключение" }));
  expect(await screen.findByText("отвечает")).toBeTruthy();
  expect(vi.mocked(toast.success).mock.calls[0]?.[0]).toMatch(/^claude отвечает · /);
  await pickOption(user, select, "claude-sonnet-5-5");
  await user.click(screen.getByRole("button", { name: "Проверить подключение" }));
  await vi.waitFor(() => expect(calls.filter((c) => c.method === "POST")).toHaveLength(2));
  const posts = calls.filter((c) => c.method === "POST");
  expect(posts[0]?.body).toEqual({});
  expect(posts[1]?.body).toEqual({ model: "claude-sonnet-5-5" });
});

test("не отвечает: сообщение", async () => {
  api({ "POST /api/engines/claude/ping": ping({ ok: false, message: "таймаут" }) });
  renderNode(<EnginePing engine={engineInfo()} models={MODELS} />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Проверить подключение" }));
  expect(await screen.findByText("не отвечает")).toBeTruthy();
  expect(screen.getByText("таймаут")).toBeTruthy();
  expect(vi.mocked(toast.error)).toHaveBeenCalledWith("claude не отвечает: таймаут");
});

test("кнопка занята, пока идёт проверка", async () => {
  let release: (r: Response) => void = () => {};
  api({ "POST /api/engines/claude/ping": () => new Promise<Response>((res) => (release = res)) });
  renderNode(<EnginePing engine={engineInfo()} models={MODELS} />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Проверить подключение" }));
  const btn = await screen.findByRole("button", { name: /Проверить подключение/ });
  expect((btn as HTMLButtonElement).disabled).toBe(true);
  release(json(ping()));
  expect(await screen.findByText("отвечает")).toBeTruthy();
});

test("ошибка запроса проверки: уведомление об ошибке", async () => {
  api({ "POST /api/engines/claude/ping": () => json({ error: "сбой" }, 500) });
  renderNode(<EnginePing engine={engineInfo()} models={MODELS} />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Проверить подключение" }));
  await vi.waitFor(() => expect(vi.mocked(toast.error)).toHaveBeenCalled());
  expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe("claude: проверка не удалась");
});

// --- надёжность (SPR-52-WEB-ENGINE_RELIABILITY)

const rel = (over: Record<string, unknown> = {}) => ({
  engine: "claude",
  model: "claude-fable-5-2",
  runs: 20,
  failures: 1,
  share: 0.05,
  streak: 12,
  kinds: { quit: 1 },
  unreliable: false,
  source: "auto",
  ...over,
});

const AGY = rel({
  engine: "antigravity",
  model: "gemini-4-neon-high",
  runs: 10,
  failures: 4,
  share: 0.4,
  streak: 0,
  kinds: { start: 1, quit: 3 },
  unreliable: true,
  source: "auto",
  last_failure: { time: "2026-12-02 05:10:00", kind: "quit", task_id: "SPR-52-X", text: "Next, I will…" },
});
const CODEX = rel({ engine: "codex", model: "", runs: 6, failures: 0, share: 0, streak: 6, kinds: {}, unreliable: true, source: "override" });
const FEW = rel({ engine: "claude-api", model: "claude-opus-5-5", runs: 2, failures: 0, share: 0, streak: 2, kinds: {}, source: "too_few" });

const relView = (items: unknown[], settings: Record<string, unknown> = SETTINGS) => ({ settings, items });

function rowOf(text: string): HTMLElement {
  const row = screen.getByText(text).closest("tr");
  if (!row) throw new Error(`нет строки ${text}`);
  return row;
}

test("надёжность: строки, доля, виды, серия и бейджи auto / override / too_few", async () => {
  api({
    "GET /api/engines/reliability": relView([rel(), AGY, CODEX, FEW], { ...SETTINGS, overrides: { "codex/": "unreliable" } }),
  });
  renderNode(<Reliability />);
  expect(await screen.findByRole("heading", { name: "Надёжность" })).toBeTruthy();
  await screen.findByText("gemini-4-neon-high");
  const agy = rowOf("gemini-4-neon-high");
  expect(within(agy).getByText("4 (40%)")).toBeTruthy();
  expect(within(agy).getByText("не запустился 1 · вышел, не закрыв 3")).toBeTruthy();
  expect(within(agy).getByText("ненадёжный")).toBeTruthy();
  expect(within(agy).queryByText("вручную")).toBeNull();
  expect(within(agy).getByText(/последний: 2026-12-02 05:10:00 · SPR-52-X/)).toBeTruthy();
  const ok = rowOf("claude-fable-5-2");
  expect(within(ok).getByText("надёжный")).toBeTruthy();
  expect(within(ok).getByText("12")).toBeTruthy();
  expect(within(ok).getByText("вышел, не закрыв 1")).toBeTruthy();
  const codex = rowOf("движок целиком");
  expect(within(codex).getByText("ненадёжный")).toBeTruthy();
  expect(within(codex).getByText("вручную")).toBeTruthy();
  expect(within(codex).getByRole("button", { name: /Как считает сервис/ })).toBeTruthy();
  const few = rowOf("claude-opus-5-5");
  expect(within(few).getByText("мало данных")).toBeTruthy();
  expect(within(few).getAllByText("—")).toHaveLength(2);
});

test("надёжность: пустой список", async () => {
  api();
  renderNode(<Reliability />);
  expect(await screen.findByText("запусков исполнителей ещё не было")).toBeTruthy();
});

test("надёжность: ошибка загрузки видна", async () => {
  api({ "GET /api/engines/reliability": () => json({ error: "internal", message: "база занята" }, 500) });
  renderNode(<Reliability />);
  expect(await screen.findByText("база занята")).toBeTruthy();
});

test("пометка вручную шлёт PUT с ключом antigravity/gemini-4-neon-high", async () => {
  const healthy = rel({ ...AGY, unreliable: false, source: "auto", failures: 0, share: 0, kinds: {} });
  const { calls } = api({
    "GET /api/engines/reliability": relView([healthy]),
    "PUT /api/engines/reliability/settings": relView([{ ...healthy, unreliable: true, source: "override" }], {
      ...SETTINGS,
      overrides: { "antigravity/gemini-4-neon-high": "unreliable" },
    }),
  });
  renderNode(<Reliability />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Пометить ненадёжным: antigravity / gemini-4-neon-high" }));
  await vi.waitFor(() => expect(sent(calls, "PUT", "/api/engines/reliability/settings")).toHaveLength(1));
  expect(sent(calls, "PUT", "/api/engines/reliability/settings")[0]?.body).toEqual({
    ...SETTINGS,
    overrides: { "antigravity/gemini-4-neon-high": "unreliable" },
  });
  expect(await screen.findByText("вручную")).toBeTruthy();
});

test("снять пометку и «как считает сервис» меняют только свою пару", async () => {
  const overrides = { "antigravity/gemini-4-neon-high": "unreliable", "codex/": "reliable" };
  const { calls } = api({
    "GET /api/engines/reliability": relView([{ ...AGY, source: "override" }], { ...SETTINGS, overrides }),
    "PUT /api/engines/reliability/settings": relView([AGY]),
  });
  renderNode(<Reliability />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Как считает сервис: antigravity / gemini-4-neon-high" }));
  await vi.waitFor(() => expect(sent(calls, "PUT", "/api/engines/reliability/settings")).toHaveLength(1));
  expect(sent(calls, "PUT", "/api/engines/reliability/settings")[0]?.body).toEqual({ ...SETTINGS, overrides: { "codex/": "reliable" } });
  await user.click(await screen.findByRole("button", { name: "Снять пометку: antigravity / gemini-4-neon-high" }));
  await vi.waitFor(() => expect(sent(calls, "PUT", "/api/engines/reliability/settings")).toHaveLength(2));
  expect(sent(calls, "PUT", "/api/engines/reliability/settings")[1]?.body).toEqual({
    ...SETTINGS,
    overrides: { "antigravity/gemini-4-neon-high": "reliable" },
  });
});

test("порог: «25» уходит долей 0.25, ошибка 400 — текст сервиса", async () => {
  let status = 400;
  const { calls } = api({
    "GET /api/engines/reliability": relView([AGY], { ...SETTINGS, max_failure_share: 0.3 }),
    "PUT /api/engines/reliability/settings": () =>
      status === 400
        ? json({ error: "bad_request", message: "window: число должно быть не меньше 5" }, 400)
        : json(relView([AGY], { ...SETTINGS, window: 30 })),
  });
  renderNode(<Reliability />);
  const user = userEvent.setup();
  const shareField = await screen.findByLabelText("Доля сбоев, %");
  expect((shareField as HTMLInputElement).value).toBe("30");
  await user.clear(shareField);
  await user.type(shareField, "25");
  const win = screen.getByLabelText("Окно, запусков");
  await user.clear(win);
  await user.type(win, "3");
  await user.click(screen.getByRole("button", { name: "Сохранить порог" }));
  expect(await screen.findByText("window: число должно быть не меньше 5")).toBeTruthy();
  expect(sent(calls, "PUT", "/api/engines/reliability/settings")[0]?.body).toEqual({ ...SETTINGS, window: 3, max_failure_share: 0.25 });
  status = 200;
  await user.clear(win);
  await user.type(win, "30");
  await user.click(screen.getByRole("button", { name: "Сохранить порог" }));
  await vi.waitFor(() => expect(sent(calls, "PUT", "/api/engines/reliability/settings")).toHaveLength(2));
  expect(sent(calls, "PUT", "/api/engines/reliability/settings")[1]?.body).toEqual({ ...SETTINGS, window: 30, max_failure_share: 0.25 });
  await vi.waitFor(() => expect(vi.mocked(toast.success)).toHaveBeenCalledWith("Порог сохранён", undefined));
});

test("память машины: объём, свободно, запас по умолчанию, сколько нужно и чего не хватает", async () => {
  api();
  renderNode(<MemoryReserve />);
  const section = await screen.findByRole("region", { name: "Память машины" });
  const box = within(section);
  expect(await box.findByText("16 ГБ")).toBeTruthy();
  expect(box.getByText("2.3 ГБ")).toBeTruthy();
  expect(box.getByText("2.0 ГБ")).toBeTruthy();
  expect(box.getByText("по умолчанию для этой машины")).toBeTruthy();
  expect(box.getByText("2.5 ГБ")).toBeTruthy();
  expect(box.getByText("сейчас не хватает 0.2 ГБ")).toBeTruthy();
  expect(box.queryByText(/На машине всего/)).toBeNull();
  expect(box.queryByRole("button", { name: /Вернуть по умолчанию/ })).toBeNull();
});

test("маленькая машина: предупреждение с советом уменьшить запас", async () => {
  api({ "GET /api/engines/memory": memory({ total_bytes: 8 * GB, available_bytes: 3 * GB, min_free_mb: 1024, auto_min_free_mb: 1024 }) });
  renderNode(<MemoryReserve />);
  const section = await screen.findByRole("region", { name: "Память машины" });
  expect(await within(section).findByText("На машине всего 8 ГБ памяти")).toBeTruthy();
  expect(within(section).getByText(/уменьшите запас/)).toBeTruthy();
  expect(within(section).getByText("сейчас хватает")).toBeTruthy();
});

test("свой запас: 1,5 ГБ уходит PUT в мегабайтах; «Вернуть по умолчанию» шлёт null", async () => {
  const saved = memory({ min_free_mb: 1536, custom: true });
  const { calls } = api({
    "PUT /api/engines/memory": async (req: Request) => json(((await req.json()) as { min_free_mb: number | null }).min_free_mb === null ? memory() : saved),
  });
  renderNode(<MemoryReserve />);
  const user = userEvent.setup();
  const field = await screen.findByLabelText("Запас, ГБ");
  expect((field as HTMLInputElement).value).toBe("2");
  await user.clear(field);
  await user.type(field, "1,5");
  await user.click(screen.getByRole("button", { name: "Сохранить запас" }));
  await vi.waitFor(() => expect(sent(calls, "PUT", "/api/engines/memory")).toHaveLength(1));
  expect(sent(calls, "PUT", "/api/engines/memory")[0]?.body).toEqual({ min_free_mb: 1536 });
  const section = screen.getByRole("region", { name: "Память машины" });
  expect(await within(section).findByText("свой; по умолчанию 2.0 ГБ")).toBeTruthy();
  await user.click(within(section).getByRole("button", { name: "Вернуть по умолчанию (2.0 ГБ)" }));
  await vi.waitFor(() => expect(sent(calls, "PUT", "/api/engines/memory")).toHaveLength(2));
  expect(sent(calls, "PUT", "/api/engines/memory")[1]?.body).toEqual({ min_free_mb: null });
  expect(await within(section).findByText("по умолчанию для этой машины")).toBeTruthy();
});

test("запас вне пределов или не число: подсказка, PUT не уходит", async () => {
  const { calls } = api();
  renderNode(<MemoryReserve />);
  const user = userEvent.setup();
  const field = await screen.findByLabelText("Запас, ГБ");
  for (const bad of ["0.2", "20", "много"]) {
    await user.clear(field);
    await user.type(field, bad);
    await user.click(screen.getByRole("button", { name: "Сохранить запас" }));
    expect(await screen.findByText("введите число от 0.5 до 16 ГБ")).toBeTruthy();
  }
  expect(sent(calls, "PUT", "/api/engines/memory")).toHaveLength(0);
});

test("сторож запуска: машина в норме, нагрузка и порог, давление памяти, подкачка, пределы сейчас", async () => {
  api();
  renderNode(<RunLimits />);
  const section = await screen.findByRole("region", { name: "Сторож запуска" });
  const box = within(section);
  expect(await box.findByText("в норме")).toBeTruthy();
  expect(box.getByText("3.6")).toBeTruthy();
  expect(box.getByText("перегрузка с 24 (ядер: 12)")).toBeTruthy();
  expect(box.getByText("нормальное")).toBeTruthy();
  expect(box.getByText("3.5 ГБ из 5.0 ГБ")).toBeTruthy();
  expect(box.getByText("Сейчас: тишина — 25 мин, запуск — 120 мин.")).toBeTruthy();
  expect(box.queryByText("Машина перегружена")).toBeNull();
  expect(box.queryByRole("button", { name: /Вернуть по умолчанию/ })).toBeNull();
});

test("сторож запуска: перегруженная машина — предупреждение с причиной; без давления и подкачки — «система не сообщает»", async () => {
  api({
    "GET /api/engines/run-limits": limits(
      { run_max_min: 0, custom_max: true },
      { load1: 31, pressure: null, swap_used_bytes: undefined, swap_total_bytes: undefined, overloaded: "нагрузка 31 на 12 ядер, порог 24" },
    ),
  });
  renderNode(<RunLimits />);
  const section = await screen.findByRole("region", { name: "Сторож запуска" });
  const box = within(section);
  expect(await box.findByText("Машина перегружена")).toBeTruthy();
  expect(box.getByText("нагрузка 31 на 12 ядер, порог 24. Новые исполнители ждут, запущенным пределы продлеваются.")).toBeTruthy();
  expect(box.getByText("перегружена")).toBeTruthy();
  expect(box.getByText("система не сообщает")).toBeTruthy();
  expect(box.queryByText("Подкачка")).toBeNull();
  expect(box.getByText("Сейчас: тишина — 25 мин, запуск — выключен.")).toBeTruthy();
  expect(box.getByRole("button", { name: "Вернуть по умолчанию (25 и 120 мин)" })).toBeTruthy();
});

test("сторож запуска: свои пределы уходят PUT целыми минутами; «Вернуть по умолчанию» шлёт null", async () => {
  const saved = limits({ run_silent_min: 45, run_max_min: 180, custom_silent: true, custom_max: true });
  const { calls } = api({
    "PUT /api/engines/run-limits": async (req: Request) =>
      json(((await req.json()) as { run_silent_min: number | null }).run_silent_min === null ? limits() : saved),
  });
  renderNode(<RunLimits />);
  const user = userEvent.setup();
  const silent = await screen.findByLabelText("Предел тишины, мин");
  const max = screen.getByLabelText("Предел запуска, мин");
  expect((silent as HTMLInputElement).value).toBe("25");
  await user.clear(silent);
  await user.type(silent, "45");
  await user.clear(max);
  await user.type(max, "180");
  await user.click(screen.getByRole("button", { name: "Сохранить пределы" }));
  await vi.waitFor(() => expect(sent(calls, "PUT", "/api/engines/run-limits")).toHaveLength(1));
  expect(sent(calls, "PUT", "/api/engines/run-limits")[0]?.body).toEqual({ run_silent_min: 45, run_max_min: 180 });
  const section = screen.getByRole("region", { name: "Сторож запуска" });
  expect(await within(section).findByText("Сейчас: тишина — 45 мин, запуск — 180 мин.")).toBeTruthy();
  await user.click(within(section).getByRole("button", { name: "Вернуть по умолчанию (25 и 120 мин)" }));
  await vi.waitFor(() => expect(sent(calls, "PUT", "/api/engines/run-limits")).toHaveLength(2));
  expect(sent(calls, "PUT", "/api/engines/run-limits")[1]?.body).toEqual({ run_silent_min: null, run_max_min: null });
  expect(await within(section).findByText("Сейчас: тишина — 25 мин, запуск — 120 мин.")).toBeTruthy();
});

test("сторож запуска: дробь, отрицательное и больше предела — подсказка у поля, PUT не уходит; правка убирает подсказку", async () => {
  const { calls } = api();
  renderNode(<RunLimits />);
  const user = userEvent.setup();
  const silent = await screen.findByLabelText("Предел тишины, мин");
  const max = screen.getByLabelText("Предел запуска, мин");
  for (const [s, m] of [["2.5", "120"], ["-1", "120"], ["241", "1441"], ["", "много"]] as const) {
    await user.clear(silent);
    if (s) await user.type(silent, s);
    await user.clear(max);
    await user.type(max, m);
    await user.click(screen.getByRole("button", { name: "Сохранить пределы" }));
  }
  expect(await screen.findByText("введите целое число минут от 0 до 240")).toBeTruthy();
  expect(screen.getByText("введите целое число минут от 0 до 1440")).toBeTruthy();
  expect(sent(calls, "PUT", "/api/engines/run-limits")).toHaveLength(0);
  await user.type(silent, "3");
  expect(screen.queryByText("введите целое число минут от 0 до 240")).toBeNull();
});
