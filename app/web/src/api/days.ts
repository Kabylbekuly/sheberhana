import { AllDayListSchema, AllDayReportSchema, DayListSchema, DayReportSchema } from "@sheberhana/shared";
import type { AllDayList, AllDayReport, DayList, DayReport } from "@sheberhana/shared";
import { P, request } from "./client.ts";

// --- день

export const listDays = (pid: number, limit?: number): Promise<DayList> =>
  request(DayListSchema, "GET", `${P(pid)}/days${limit === undefined ? "" : `?limit=${limit}`}`);
export const getDay = (pid: number, date: string): Promise<DayReport> =>
  request(DayReportSchema, "GET", `${P(pid)}/days/${date}`);
export const listAllDays = (limit?: number): Promise<AllDayList> =>
  request(AllDayListSchema, "GET", `/api/days${limit === undefined ? "" : `?limit=${limit}`}`);
export const getAllDay = (date: string): Promise<AllDayReport> =>
  request(AllDayReportSchema, "GET", `/api/days/${date}`);

export const daysKeys = {
  days: (pid: number) => ["days", pid] as const,
  day: (pid: number, date: string) => ["days", pid, date] as const,
  allDays: () => ["all-days"] as const,
  allDay: (date: string) => ["all-days", date] as const,
};
