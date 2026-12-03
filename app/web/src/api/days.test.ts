import { afterEach, expect, test, vi } from "vitest";
import { AllDayListSchema, AllDayReportSchema, DayListSchema, DayReportSchema } from "@sheberhana/shared";
import * as api from "./days.ts";
import { qk } from "./index.ts";
import { P, checkCases } from "./test-cases.ts";
import { mockApi } from "../test/helpers.tsx";
import { allDayList, allDayReport, dayList, dayReport, dayReportToday } from "../test/fixtures.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

checkCases([
  ["listDays", () => api.listDays(1), "GET", `${P}/days`, undefined, dayList()],
  ["listDays с числом дней", () => api.listDays(1, 30), "GET", `${P}/days?limit=30`, undefined, dayList()],
  ["getDay", () => api.getDay(1, "2026-11-24"), "GET", `${P}/days/2026-11-24`, undefined, dayReport()],
  ["listAllDays", () => api.listAllDays(), "GET", "/api/days", undefined, allDayList()],
  ["listAllDays с числом дней", () => api.listAllDays(30), "GET", "/api/days?limit=30", undefined, allDayList()],
  ["getAllDay", () => api.getAllDay("2026-11-24"), "GET", "/api/days/2026-11-24", undefined, allDayReport("2026-11-24")],
]);

test("ключи запросов дня: сводка начинается с ключа списка", () => {
  expect(qk.days(1)).toEqual(["days", 1]);
  expect(qk.day(1, "2026-11-24")).toEqual(["days", 1, "2026-11-24"]);
  expect(qk.day(1, "2026-11-24").slice(0, 2)).toEqual(qk.days(1));
});

test("общий день: ключи кэша и образцы проходят схемы", async () => {
  expect(qk.allDays()).toEqual(["all-days"]);
  expect(qk.allDay("2026-11-24")).toEqual(["all-days", "2026-11-24"]);
  expect(qk.allDay("2026-11-24").slice(0, 1)).toEqual(qk.allDays());
  expect(() => AllDayReportSchema.parse(allDayReport("2026-11-24"))).not.toThrow();
  expect(() => AllDayReportSchema.parse(allDayReport("2026-11-25", true))).not.toThrow();
  expect(() => AllDayListSchema.parse(allDayList())).not.toThrow();
  mockApi({ "GET /api/days/2026-11-24": { date: "2026-11-24" } });
  await expect(api.getAllDay("2026-11-24")).rejects.toThrow();
});

test("образцы дня проходят схемы; ответ не по схеме — ошибка", async () => {
  expect(() => DayReportSchema.parse(dayReport())).not.toThrow();
  expect(() => DayReportSchema.parse(dayReportToday("2026-11-25"))).not.toThrow();
  expect(() => DayListSchema.parse(dayList())).not.toThrow();
  mockApi({ "GET /api/projects/1/days/2026-11-24": { date: "2026-11-24" } });
  await expect(api.getDay(1, "2026-11-24")).rejects.toThrow();
  mockApi({ "GET /api/projects/1/days": [{ date: "вчера" }] });
  await expect(api.listDays(1)).rejects.toThrow();
});
