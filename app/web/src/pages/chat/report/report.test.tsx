import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, configure, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockApi, sent } from "../../../test/helpers.tsx";
import { renderLegacyAt as renderAt } from "../../../test/legacy-pages.tsx";
import { project } from "../../../test/fixtures.ts";
import { roomMetrics, roomMetricsNoCost, roomTopic } from "./fixtures.ts";
import { compare, cronOf, rangeOf, scheduleOf, scheduleText, span } from "./labels.ts";

configure({ asyncUtilTimeout: 5000 });

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const R = "/api/projects/1/room";
const me = (kind: "owner" | "user") => ({
  actor: kind === "owner" ? { kind, user_id: 1, name: "Владелец" } : { kind, user_id: 2, name: "Аня" },
  user: null,
  projects: [],
});
const DIGEST = {
  settings: { owner_cron: "0 9 * * 1,2,3,4,5", group_cron: "30 9 * * 1" },
  defaults: { owner_cron: "0 9 * * 1,2,3,4,5", group_cron: "30 9 * * 1" },
  runs: [],
};

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function api(extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1": project({ id: 1, name: "alpha" }),
    "GET /api/me": me("owner"),
    [`GET ${R}/metrics`]: roomMetrics(),
    [`GET ${R}/topics`]: [
      roomTopic({ num: 7 }),
      roomTopic({ num: 9, kind: "discussion", status: "accepted", title: "Онбординг", conclusion: "Делаем мастер", decision_num: 3 }),
    ],
    [`GET ${R}/digest`]: DIGEST,
    ...extra,
  });
}

const stat = (slot: string) => document.querySelector(`[data-stat=${slot}]`) as HTMLElement | null;

test("числа и сравнение с прошлым периодом — из ответа сервиса; запрос за последние 7 дней", async () => {
  const { calls } = api();
  renderAt("/p/1/chat/report");
  await waitFor(() => expect(stat("opened")).not.toBeNull());
  expect(stat("opened")!.querySelector("[data-slot=value]")!.textContent).toBe("14");
  expect(stat("opened")!.querySelector("[data-slot=delta]")!.textContent).toContain("↑ +4");
  expect(stat("median")!.querySelector("[data-slot=value]")!.textContent).toBe("4 ч");
  // медиана уменьшилась — хорошо
  const median = stat("median")!.querySelector("[data-slot=delta]")!;
  expect(median.textContent).toContain("↓ −1 ч");
  expect(median.className).toContain("text-success");
  // возвраты выросли — плохо; рядом доля
  expect(stat("returns")!.textContent).toContain("13%");
  expect(stat("returns")!.querySelector("[data-slot=delta]")!.className).toContain("text-destructive");
  expect(stat("escalations")!.querySelector("[data-slot=delta]")!.textContent).toContain("как раньше");
  expect(stat("cost")!.querySelector("[data-slot=value]")!.textContent).toBe("$3.10");

  const first = sent(calls, "GET", `${R}/metrics`)[0]!.url;
  expect(first).toMatch(/from=\d{4}-\d{2}-\d{2}&to=\d{4}-\d{2}-\d{2}/);

  // цена тем, люди и агенты раздельно, выгрузка CSV с тем же периодом
  const cost = document.querySelector("[data-section=cost]") as HTMLElement;
  expect(cost.textContent).toContain("$2.40");
  expect(within(cost).getByRole("link", { name: "Падает вход" }).getAttribute("href")).toBe("/p/1/room/7");
  expect(document.querySelector("[data-part=people-humans]")!.textContent).toContain("Владелец");
  expect(document.querySelector("[data-part=people-agents]")!.textContent).toContain("ann");
  expect(document.querySelector("[data-part=people-agents]")!.textContent).toContain("$1.25");
  // на телефоне таблицы прокручиваются внутри себя, а не всю страницу
  for (const t of document.querySelectorAll("table")) expect(t.parentElement!.className).toContain("overflow-x-auto");
  const csv = screen.getByRole("link", { name: "Выгрузить CSV" }).getAttribute("href")!;
  expect(csv.startsWith(`${R}/metrics.csv?from=`)).toBe(true);
  // последний вывод — со ссылкой на решение в базе знаний
  const disc = document.querySelector("[data-section=discussions]") as HTMLElement;
  expect(within(disc).getByRole("link", { name: "Решение №3" }).getAttribute("href")).toBe("/p/1/kb/decisions/3");

  // месяц — другой запрос
  const user = userEvent.setup();
  await user.click(screen.getByRole("radio", { name: "Месяц" }));
  await waitFor(() => expect(sent(calls, "GET", `${R}/metrics`).length).toBe(2));
  expect(sent(calls, "GET", `${R}/metrics`)[1]!.url).not.toBe(first);
});

test("участник не видит цену и настройки сводок", async () => {
  const { calls } = api({ "GET /api/me": me("user"), [`GET ${R}/metrics`]: roomMetricsNoCost() });
  renderAt("/p/1/chat/report");
  await waitFor(() => expect(stat("opened")).not.toBeNull());
  expect(stat("cost")).toBeNull();
  expect(document.querySelector("[data-section=cost]")).toBeNull();
  expect(document.querySelector("[data-part=people-agents]")!.textContent).not.toContain("Расход");
  expect(document.querySelector("[data-section=digests]")).toBeNull();
  expect(sent(calls, "GET", `${R}/digest`)).toHaveLength(0);
});

test("клик по застрявшей теме ведёт в тему", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/chat/report");
  const list = await waitFor(() => {
    const el = document.querySelector("[data-part=waiting]") as HTMLElement;
    expect(el).not.toBeNull();
    return el;
  });
  expect(list.textContent).toContain("ждут: тестировщик");
  expect(list.textContent).toContain("2 дн 2 ч");
  await user.click(within(list).getByRole("link", { name: /Падает вход/ }));
  expect(router.state.location.pathname).toBe("/p/1/room/7");
});

test("сводки: «Показать пример» выводит текст, расписание сохраняется как cron", async () => {
  const { calls } = api({
    [`POST ${R}/digest/preview`]: { kind: "group", text: "Неделя в чате: 14 обращений" },
    [`PUT ${R}/digest`]: { ...DIGEST, settings: { ...DIGEST.settings, group_cron: "30 9 * * 1,5" } },
  });
  const user = userEvent.setup();
  renderAt("/p/1/chat/report");
  const group = await waitFor(() => {
    const el = document.querySelector("[data-digest=group]") as HTMLElement;
    expect(el).not.toBeNull();
    return el;
  });
  expect(group.textContent).toContain("пн в 09:30");
  await user.click(within(group).getByRole("button", { name: "Показать пример" }));
  await waitFor(() => expect(group.querySelector("[data-part=preview]")?.textContent).toBe("Неделя в чате: 14 обращений"));
  expect(sent(calls, "POST", `${R}/digest/preview`)[0]!.body).toEqual({ kind: "group" });

  await user.click(within(group).getByRole("button", { name: "пт" }));
  await user.click(within(group).getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(sent(calls, "PUT", `${R}/digest`)).toHaveLength(1));
  expect(sent(calls, "PUT", `${R}/digest`)[0]!.body).toEqual({ group_cron: "30 9 * * 1,5" });
});

test("со страницы чата есть ссылка на отчёт", async () => {
  api({ [`GET ${R}`]: { room: { id: 1, project_id: 1, title: "alpha", spend_cap_day: 10, spend_cap_topic: 1, created: "2026-12-01 10:00:00" }, members: [], counts: [] }, [`GET ${R}/messages`]: { messages: [], next_before: null }, "GET /api/agents": [] });
  renderAt("/p/1/chat");
  expect((await screen.findByRole("link", { name: "Отчёт" })).getAttribute("href")).toBe("/p/1/chat/report");
});

test("подписи: длительность, сравнение, период и расписание", () => {
  expect(span(null)).toBe("—");
  expect(span(30)).toBe("<1 мин");
  expect(span(45 * 60)).toBe("45 мин");
  expect(span(6 * 3600)).toBe("6 ч");
  expect(span(2.5 * 3600)).toBe("2,5 ч");
  expect(span(86400 * 3 + 4 * 3600)).toBe("3 дн 4 ч");
  expect(compare({ was: null, now: 3 }, String, "up")).toBeNull();
  expect(compare({ was: 5, now: 3 }, String, "up")).toEqual({ arrow: "↓", text: "−2", tone: "bad" });

  const today = new Date(2026, 11, 1);
  expect(rangeOf("week", today, { from: "", to: "" })).toEqual({ from: "2026-11-25", to: "2026-12-01" });
  expect(rangeOf("month", today, { from: "", to: "" })).toEqual({ from: "2026-11-02", to: "2026-12-01" });
  expect(rangeOf("custom", today, { from: "2026-10-01", to: "" })).toEqual({ from: "2026-10-01" });

  const s = scheduleOf("0 9 * * 1,2,3,4,5", "");
  expect(s).toEqual({ enabled: true, days: [1, 2, 3, 4, 5], time: "09:00", custom: null });
  expect(scheduleText(s)).toBe("пн, вт, ср, чт, пт в 09:00");
  expect(cronOf(s)).toBe("0 9 * * 1,2,3,4,5");
  expect(cronOf({ ...s, days: [0, 1, 2, 3, 4, 5, 6] })).toBe("0 9 * * *");
  expect(cronOf({ ...s, enabled: false })).toBe("");
  expect(scheduleOf("", "30 9 * * 1")).toMatchObject({ enabled: false, days: [1], time: "09:30" });
  expect(scheduleOf("*/15 * * * *", "")).toMatchObject({ enabled: true, custom: "*/15 * * * *" });
});
