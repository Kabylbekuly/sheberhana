import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PlanUsageSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { SESSION_COOKIE, readCookie } from "../src/token.ts";
import { PhonePairSchema } from "@sheberhana/shared";
import { nowSecond } from "../src/core/time.ts";
import { openDb } from "../src/db/index.ts";
import { buildQuota, saveLimitSnapshots } from "../src/db/quota.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { parseSecond } from "../src/quota/compute.ts";
import { parseClaudeUsage, parseResetText } from "../src/quota/plan-claude.ts";
import { codexWindows, lastCodexLimits, latestCodexLimits, parseCodexLine } from "../src/quota/plan-codex.ts";
import { configurePlanUsage, refreshPlanUsage } from "../src/quota/plan-cache.ts";
import { buildPlanUsage, getPlanThreshold, planPctFor } from "../src/quota/plan-usage.ts";

// Лимиты подписок провайдеров: разбор `claude -p /usage` и журналов codex на образцах, сводка, маршрут /api/plan-usage.
// Настоящие claude и codex не вызываются: источник Claude — функция с текстом образца, журналы — из test/fixtures.

const FIX = path.join(import.meta.dirname, "fixtures", "plan-usage");
const read = (name: string) => fs.readFileSync(path.join(FIX, name), "utf8");
/** Момент в UTC → ISO, чтобы сравнивать местное «YYYY-MM-DD HH:MM:SS» независимо от пояса машины. */
const iso = (local: string | null) => (local === null ? null : parseSecond(local).toISOString());
// 09.12.2026 08:00 UTC = 13:00 в Алматы (UTC+5)
const NOW = new Date("2026-12-09T08:00:00Z");

test("claude /usage: окна сессии и недели, модельная неделя, сброс по поясу из вывода", () => {
  const r = parseClaudeUsage(read("claude-usage.txt"), NOW);
  assert.equal(r.reason, undefined);
  assert.deepEqual(
    r.windows.map((w) => [w.id, w.minutes, w.model ?? null, w.used_pct, iso(w.resets_at), w.source]),
    [
      ["five_hour", 300, null, 34, "2026-12-09T14:00:00.000Z", "cli"],
      ["seven_day", 10080, null, 52, "2026-12-11T12:00:00.000Z", "cli"],
      ["seven_day:fable", 10080, "Fable", 20, "2026-12-11T12:00:00.000Z", "cli"],
    ],
  );
});

test("claude /usage: вывод --output-format json; только неделя", () => {
  const r = parseClaudeUsage(read("claude-usage-week-only.json"), NOW);
  assert.deepEqual(
    r.windows.map((w) => [w.id, w.used_pct]),
    [
      ["seven_day", 52],
      ["seven_day:fable", 20],
    ],
  );
});

test("claude /usage: вход по ключу API и непонятный вывод — окон нет, есть причина", () => {
  assert.match(parseClaudeUsage(read("claude-usage-apikey.txt"), NOW).reason ?? "", /ключу API/);
  assert.match(parseClaudeUsage("что-то другое", NOW).reason ?? "", /нет строк лимита/);
});

test("сброс: без даты прошедшее время — завтра; без года — ближайший; минуты и 12am", () => {
  assert.equal(iso(parseResetText("11am (Asia/Almaty)", NOW)), "2026-12-10T06:00:00.000Z");
  assert.equal(iso(parseResetText("Jan 2 at 12:30am (UTC)", NOW)), "2027-01-02T00:30:00.000Z");
  assert.equal(iso(parseResetText("Dec 11, 2026 at 17:05 (UTC)", NOW)), "2026-12-11T17:05:00.000Z");
  assert.equal(parseResetText("когда-нибудь", NOW), null);
  // неизвестный пояс — по местному времени, но не падает
  assert.ok(parseResetText("Dec 11 at 5pm (Nowhere/Land)", NOW));
});

test("codex: последнее событие token_count с лимитами; пустые лимиты (premium) пропускаются", () => {
  const l = lastCodexLimits(read("codex-a/sessions/2026/12/08/rollout-2026-12-08T11-00-49-a.jsonl"));
  assert.ok(l);
  assert.equal(l.plan, "plus");
  assert.deepEqual(l.windows, [
    { used_percent: 97, window_minutes: 300, resets_at: 1796726334 },
    { used_percent: 96, window_minutes: 10080, resets_at: 1796889675 },
  ]);
  assert.equal(parseCodexLine(read("codex-b/sessions/2026/12/09/rollout-2026-12-09T09-00-00-b.jsonl").trim()), null);
  assert.equal(parseCodexLine("не json rate_limits"), null);
});

test("codex: окно со сбросом в прошлом — 0% без времени сброса, неделя — как есть", () => {
  const l = lastCodexLimits(read("codex-a/sessions/2026/12/08/rollout-2026-12-08T11-00-49-a.jsonl"))!;
  const w = codexWindows(l, NOW);
  assert.deepEqual(
    w.map((x) => [x.id, x.used_pct, iso(x.resets_at)]),
    [
      ["five_hour", 0, null],
      ["seven_day", 96, "2026-12-10T08:01:15.000Z"],
    ],
  );
  const before = codexWindows(l, new Date("2026-12-08T07:00:00Z"));
  assert.equal(before[0]!.used_pct, 97);
});

test("codex: из нескольких CODEX_HOME — самое свежее событие", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "plan-codex-"));
  const day = path.join(tmp, "sessions", "2026", "12", "09");
  fs.mkdirSync(day, { recursive: true });
  const line = (ts: string, used: number) =>
    JSON.stringify({
      timestamp: ts,
      type: "event_msg",
      payload: { type: "token_count", rate_limits: { primary: { used_percent: used, window_minutes: 300, resets_at: 1797000000 }, secondary: null } },
    });
  fs.writeFileSync(path.join(day, "rollout-x.jsonl"), `${line("2026-12-09T07:00:00Z", 12)}\n`);
  const got = await latestCodexLimits([path.join(FIX, "codex-a"), path.join(FIX, "codex-b"), tmp]);
  assert.equal(got?.windows[0]!.used_percent, 12);
  assert.equal(await latestCodexLimits([path.join(tmp, "нет")]), null);
});

const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };

function mk(claude: () => Promise<string> = async () => read("claude-usage.txt")) {
  configurePlanUsage({ claude, codexHomes: [path.join(FIX, "codex-a"), path.join(FIX, "codex-b")] });
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "t", engines: { fake: createFakeAdapter() } });
  return { db, app };
}

test("сводка до первого обновления: нет данных с причиной; qwen — честно без источника, agy — до первого опроса", () => {
  const { db } = mk();
  const u = buildPlanUsage(db, NOW);
  assert.equal(u.fetched_at, null);
  assert.deepEqual(
    u.providers.map((p) => [p.engine, p.status, p.max_pct]),
    [
      ["claude", "none", null],
      ["codex", "none", null],
      ["qwen", "none", null],
      ["antigravity", "none", null],
    ],
  );
  assert.match(u.providers[2]!.reason ?? "", /qwen не сообщает/);
  assert.equal(u.threshold_pct, 90);
});

test("маршрут: обновление, сводка владельцу, порог; телефону — без причин и тарифа", async () => {
  // маршрут разбирает /usage по настоящим часам: образец со сбросом «Dec 11» после 11.12 уже сброшен —
  // берём тот же вывод со сбросом в далёком году, чтобы тест не зависел от даты прогона
  const { db, app } = mk(async () => read("claude-usage.txt").replace(/resets Dec 11 at/g, "resets Dec 11, 2099 at"));
  const res = await app.inject({ method: "POST", url: "/api/plan-usage/refresh", headers: AUTH });
  assert.equal(res.statusCode, 200);
  const u = PlanUsageSchema.parse(res.json());
  assert.ok(u.fetched_at);
  const claude = u.providers.find((p) => p.engine === "claude")!;
  assert.equal(claude.status, "ok");
  assert.ok(claude.windows.some((w) => w.id === "seven_day" && w.used_pct === 52));
  const codex = u.providers.find((p) => p.engine === "codex")!;
  assert.equal(codex.plan, "plus");
  assert.ok(codex.windows.some((w) => w.id === "seven_day"));

  const got = PlanUsageSchema.parse((await app.inject({ url: "/api/plan-usage", headers: AUTH })).json());
  assert.equal(got.providers.length, 4);

  const put = await app.inject({ method: "PUT", url: "/api/plan-usage/settings", headers: AUTH, payload: { threshold_pct: 75 } });
  assert.equal(put.statusCode, 200);
  assert.equal(getPlanThreshold(db), 75);
  const bad = await app.inject({ method: "PUT", url: "/api/plan-usage/settings", headers: AUTH, payload: { threshold_pct: 0 } });
  assert.equal(bad.statusCode, 400);

  // телефон: кука пары через *.ts.net
  const pair = PhonePairSchema.parse((await app.inject({ method: "POST", url: "/api/pair", headers: AUTH })).json());
  const host = "mac.tail1234.ts.net";
  const opened = await app.inject({ url: `/pair/${pair.code}`, headers: { host, "user-agent": "iPhone Safari" } });
  const raw = opened.headers["set-cookie"];
  const session = readCookie((Array.isArray(raw) ? raw[0] : raw)?.split(";")[0], SESSION_COOKIE);
  assert.ok(session);
  const phoneHeaders = { host, origin: `https://${host}`, cookie: `${SESSION_COOKIE}=${session}` };
  const phone = await app.inject({ url: "/api/plan-usage", headers: phoneHeaders });
  assert.equal(phone.statusCode, 200);
  const pu = PlanUsageSchema.parse(phone.json());
  assert.ok(pu.providers.every((p) => p.reason === undefined && p.plan === undefined && p.as_of === null));
  assert.ok(pu.providers.find((p) => p.engine === "claude")!.windows.length > 0, "проценты телефону видны");
  assert.ok(!phone.body.includes("не сообщает"));
  const phoneRefresh = await app.inject({ method: "POST", url: "/api/plan-usage/refresh", headers: phoneHeaders });
  assert.equal(phoneRefresh.statusCode, 403);
  await app.close();
});

test("claude /usage упал — цифры из потока запуска с причиной; запас движка берёт настоящий процент", async () => {
  const { db } = mk(async () => {
    throw new Error("claude не установлен");
  });
  const now = new Date();
  const later = (h: number) => nowSecond(new Date(now.getTime() + h * 3_600_000));
  saveLimitSnapshots(db, "claude", null, [{ window: "seven_day", utilization: 0.41, resets_at: later(30) }], nowSecond(now));
  await refreshPlanUsage();
  const claude = buildPlanUsage(db, now).providers.find((p) => p.engine === "claude")!;
  assert.equal(claude.status, "ok");
  assert.equal(claude.windows[0]!.source, "stream");
  assert.equal(claude.max_pct, 41);
  assert.match(claude.reason ?? "", /claude не установлен.*последнего запуска/);

  // /usage ответил — запас недели claude из него (source engine), а не из снимка потока
  configurePlanUsage({ claude: async () => "Current week (all models): 77% used · resets Dec 31, 2099 at 5pm (UTC)" });
  await refreshPlanUsage();
  const week = buildQuota(db, now).engines.find((e) => e.engine === "claude")!.week;
  assert.equal(week.used_pct, 77);
  assert.equal(week.source, "engine");
  assert.equal(planPctFor(db, "claude", undefined, now), 77);
  assert.equal(planPctFor(db, "qwen", undefined, now), undefined);
  configurePlanUsage({});
});
