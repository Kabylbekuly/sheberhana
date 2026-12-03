import type { Usage } from "@sheberhana/shared";

export type ModelPrices = { price_input: number; price_output: number; price_cache_read: number; price_cache_write: number };
export type TokenCounts = { input: number; output: number; cache_read: number; cache_write: number };

/** Есть ли у модели хоть одна ненулевая цена каталога. */
export function hasPrices(m: ModelPrices | undefined): m is ModelPrices {
  return !!m && (m.price_input !== 0 || m.price_output !== 0 || m.price_cache_read !== 0 || m.price_cache_write !== 0);
}

/** Цена токенов по каталогу, USD (цены — за 1 млн токенов), без округления. */
export function catalogCost(tokens: TokenCounts, m: ModelPrices): number {
  return (
    (tokens.input * m.price_input + tokens.output * m.price_output + tokens.cache_read * m.price_cache_read + tokens.cache_write * m.price_cache_write) /
    1_000_000
  );
}

/**
 * Цена запуска для usage: цену движка оставляем; нулевую при ненулевых токенах считаем по каталогу
 * (округление до 4 знаков). cost_source: engine — от движка, catalog — по каталогу, none — цены нет.
 */
export function priceUsage(
  u: TokenCounts & { cost_usd: number },
  m: ModelPrices | undefined,
): { cost_usd: number; cost_source: "engine" | "catalog" | "none" } {
  if (u.cost_usd > 0) return { cost_usd: u.cost_usd, cost_source: "engine" };
  const total = u.input + u.output + u.cache_read + u.cache_write;
  if (total > 0 && hasPrices(m)) {
    const c = Math.round(catalogCost(u, m) * 10000) / 10000;
    if (c > 0) return { cost_usd: c, cost_source: "catalog" };
  }
  return { cost_usd: u.cost_usd, cost_source: "none" };
}

function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

export function fmtTok(n: number): string {
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)} млн`;
  if (n >= 1000) return `${roundHalfEven(n / 1000)} тыс.`;
  return String(Math.trunc(n));
}

// Сумма в долларах для причин потолка: меньше $0.10 — 4 знака, иначе центы (иначе $0.004 видно как $0.00).
export function fmtUsd(x: number): string {
  return Math.abs(x) < 0.1 ? x.toFixed(4) : x.toFixed(2);
}

// Расход с момента старта: сначала доллары, затем токены. Не превышен — null.
export function budgetOver(
  spent: { cost_usd: number; tokens: number },
  limits: { usd?: number; tokens?: number },
  since: string,
): string | null {
  if (limits.usd !== undefined && spent.cost_usd > limits.usd) {
    return `потрачено $${fmtUsd(spent.cost_usd)} из $${fmtUsd(limits.usd)} с ${since}`;
  }
  if (limits.tokens !== undefined && spent.tokens > limits.tokens) {
    return `потрачено ${fmtTok(spent.tokens)} токенов из ${fmtTok(limits.tokens)} с ${since}`;
  }
  return null;
}

export function usageLine(engine: string, usage: Usage, seconds: number): string {
  const cache = usage.cache_read + usage.cache_write;
  const total = usage.input + usage.output + cache;
  const head = usage.model ? `${engine} ${usage.model}` : engine;
  return (
    `${head} · ${fmtTok(total)} токенов (вход ${fmtTok(usage.input)}, выход ${fmtTok(usage.output)}, ` +
    `кэш ${fmtTok(cache)}) · $${usage.cost_usd}${usage.cost_source === "catalog" ? " по каталогу" : ""} · ${usage.turns} шагов · ` +
    `${Math.floor(seconds / 60)} мин ${seconds % 60} с`
  );
}
