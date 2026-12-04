import { describe, expect, it } from "vitest";
import { DEMO_WRITE_MESSAGE, demoResponse, latestTime, shiftDates } from "./install.ts";
import snapshot from "./snapshot.json";

const at = (path: string) => new URL(path, "https://example.github.io");

describe("живое демо: ответы из снимка", () => {
  it("GET из снимка отдаёт записанный ответ; запрос с другими параметрами — запись того же пути", async () => {
    expect(Object.keys(snapshot)).toContain("/api/health");
    const health = demoResponse("GET", at("/api/health"))!;
    expect(health.status).toBe(200);
    expect((await health.json()).service).toBe("sheberhana");

    const tasks = demoResponse("GET", at("/api/projects/1/tasks?status=done&нет=такого"))!;
    expect(tasks.status).toBe(200);
    expect(Array.isArray(await tasks.json())).toBe(true);
  });

  it("GET пути, которого нет в снимке, — 404 с понятным текстом", async () => {
    const r = demoResponse("GET", at("/api/projects/1/нет-такого"))!;
    expect(r.status).toBe(404);
    expect((await r.json()).message).toMatch(/В демо этих данных нет/);
  });

  it("запись не сохраняется: 403 с объяснением; отметки «прочитано» проходят молча", async () => {
    const r = demoResponse("POST", at("/api/projects/1/tasks"))!;
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: "demo", message: DEMO_WRITE_MESSAGE });
    expect(demoResponse("POST", at("/api/notifications/read-all"))!.status).toBe(204);
  });

  it("не API — мимо демо", () => {
    expect(demoResponse("GET", at("/sheberhana/demo/assets/index.js"))).toBeUndefined();
  });
});

describe("shiftDates", () => {
  const DAY = 24 * 3600_000;

  it("сдвигает даты трёх форматов и сохраняет формат", () => {
    const body = JSON.stringify({ a: "2026-12-04 04:25:36", b: "2026-12-04 23:50", c: "2026-12-04", d: "не дата 2026-12-04" });
    const out = JSON.parse(shiftDates(body, DAY));
    expect(out).toEqual({ a: "2026-12-05 04:25:36", b: "2026-12-05 23:50", c: "2026-12-05", d: "не дата 2026-12-04" });
  });

  it("момент записи — по прошедшим событиям: будущий сброс лимита не в счёт", () => {
    const body = JSON.stringify({ created: "2026-12-04 04:25", at: "2026-12-04 04:20:10", day: "2026-12-05", resets_at: "2026-12-07 00:00:00" });
    expect(latestTime([body])).toBe(new Date(2026, 11, 4, 4, 25).getTime());
  });

  it("самая свежая задача демо — несколько минут назад, сколько бы дней ни прошло с записи", async () => {
    const tasks: { created: string }[] = await demoResponse("GET", at("/api/projects/1/tasks"))!.json();
    const newest = Math.max(...tasks.map((t) => new Date(t.created.replace(" ", "T")).getTime()));
    expect(Date.now() - newest).toBeGreaterThanOrEqual(0);
    expect(Date.now() - newest).toBeLessThan(15 * 60_000);
  });

  it("сдвиг через границу месяца и нулевой сдвиг", () => {
    expect(shiftDates(`"2026-12-31 23:59:59"`, 1000)).toBe(`"2027-01-01 00:00:00"`);
    const same = `{"x":"2026-12-04 04:25"}`;
    expect(shiftDates(same, 0)).toBe(same);
  });
});
