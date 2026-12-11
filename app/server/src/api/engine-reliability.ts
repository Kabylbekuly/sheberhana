import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { EngineReliabilitySchema, ReliabilitySettingsSchema, failRuleOf, reliabilityKey } from "@sheberhana/shared";
import type { EngineReliability, ReliabilitySettings } from "@sheberhana/shared";
import { getReliabilitySettings, setReliabilitySettings } from "../db/fallback.ts";
import { emptyFailRuleStat, failRuleStats } from "../routing/fail-rule.ts";
import { engineReliability } from "../routing/reliability.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";

// Надёжность движков: доля сбоев по паре движок+модель и порог «ненадёжный».
// Путь под /api/engines закрыт для телефона (PHONE_READ_DENY в token.ts) — намеренно: настройки движков только с машины.

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerEngineReliability(app, { db: ctx.db });
}

export function registerEngineReliability(app: FastifyInstance, opts: { db: DatabaseSync }): void {
  const { db } = opts;

  function view(): { settings: ReliabilitySettings; items: EngineReliability[] } {
    const settings = getReliabilitySettings(db);
    const rule = failRuleOf(settings);
    const stats = failRuleStats(db, rule, undefined, settings.overrides);
    const ruleOf = (key: string) => {
      const s = stats.get(key);
      if (!s) return emptyFailRuleStat(rule);
      return { days: s.days, runs: s.runs, failures: s.failures, share: s.share, off: s.off, probe_due: s.probe_due };
    };
    const items: EngineReliability[] = engineReliability(db, settings).map((r) => ({ ...r, rule: ruleOf(reliabilityKey(r.engine, r.model)) }));
    // пара, у которой за окно правила есть запуски, но нет строки надёжности (например только запуски техлида)
    const seen = new Set(items.map((r) => reliabilityKey(r.engine, r.model)));
    for (const key of stats.keys()) {
      if (seen.has(key)) continue;
      const slash = key.indexOf("/");
      const row = EngineReliabilitySchema.safeParse({
        engine: key.slice(0, slash), model: key.slice(slash + 1),
        runs: 0, failures: 0, share: 0, streak: 0, kinds: {}, unreliable: false, source: "too_few", rule: ruleOf(key),
      });
      if (row.success) items.push(row.data);
    }
    items.sort((a, b) => a.engine.localeCompare(b.engine) || a.model.localeCompare(b.model));
    return { settings, items };
  }

  app.get("/api/engines/reliability", async () => view());

  app.put("/api/engines/reliability/settings", async (req) => {
    // проверка схемой до записи: неверное тело ничего не сохраняет
    const settings = parseBody(ReliabilitySettingsSchema, req.body);
    setReliabilitySettings(db, settings);
    return view();
  });
}
