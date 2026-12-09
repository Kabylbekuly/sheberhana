// Отказ движка из-за исчерпанного лимита подписки: распознаём по тексту ошибки запуска.
// Временные «rate limit»/429/overloaded сюда НЕ относятся.

/** Образцы по движку (без учёта регистра). Дополнять здесь, когда увидим живой текст. */
const PATTERNS: Record<string, RegExp[]> = {
  claude: [
    /usage limit reached/i,
    /hit your limit/i,
    /\b(?:5-hour|session|weekly|opus weekly|sonnet weekly) limit reached/i,
    /limit reached[\s\S]*resets/i,
    /credit balance is too low/i,
    /spend cap/i,
  ],
  "claude-api": [
    /credit balance is too low/i,
    /spend cap/i,
    /usage limit/i,
  ],
  codex: [
    /spend cap/i,
    /usage limit/i,
    /quota exceeded|exceeded your (?:current )?quota/i,
    /insufficient[_ ]quota/i,
    /hit your (?:usage )?limit/i,
  ],
  antigravity: [
    /usage limit/i,
    /spend cap/i,
    /quota exceeded|exceeded your (?:current )?quota/i,
    /resource[_ ]exhausted[\s\S]*quota/i,
  ],
  // qwen 1.0.0-preview.2 (09.12.2026): ответ 402 insufficient_quota превращается в «You've used up your weekly
  // credits. Your credits are expected to reset in 3 days and 4 hours.»; часы округлены вверх
  qwen: [
    /used up your (?:weekly )?credits/i,
    /usage limit/i,
    /quota exceeded|exceeded your (?:current )?quota/i,
    /insufficient[_ ]quota/i,
    /free allocated quota exceeded/i,
  ],
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const TIME = String.raw`(\d{1,2})(?::(\d{2}))?\s*(am|pm)`;

function clock(h: string, m: string | undefined, ap: string): [number, number] | null {
  const hh = Number(h);
  const mm = m === undefined ? 0 : Number(m);
  if (hh < 1 || hh > 12 || mm > 59) return null;
  return [(hh % 12) + (ap.toLowerCase() === "pm" ? 12 : 0), mm];
}

/** Время сброса из текста; не разобрали — null. Время в тексте считаем местным. */
function parseUntil(text: string, now: Date): Date | null {
  const unix = /\|\s*(\d{9,11})\b/.exec(text) ?? /"reset_at"\s*:\s*(\d{9,11})\b/.exec(text);
  if (unix) return new Date(Number(unix[1]) * 1000);

  // «reset in 3 days and 4 hours», «reset in 1 hour» (qwen) — от текущего момента
  const rel = /reset\s+in\s+(?:(\d+)\s+days?)?(?:\s*(?:and|,)\s*)?(?:(\d+)\s+hours?)?/i.exec(text);
  if (rel && (rel[1] !== undefined || rel[2] !== undefined)) {
    const hours = Number(rel[1] ?? 0) * 24 + Number(rel[2] ?? 0);
    return new Date(now.getTime() + hours * 3_600_000);
  }

  const tail = /resets?\s+(?:at\s+)?([^()\n]*)/i.exec(text)?.[1]?.trim();
  if (!tail) return null;

  // «Oct 7, 1am»
  const dm = new RegExp(String.raw`^([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?${TIME}`, "i").exec(tail);
  if (dm) {
    const mon = MONTHS.indexOf(dm[1]!.toLowerCase());
    const t = clock(dm[3]!, dm[4], dm[5]!);
    if (mon < 0 || !t) return null;
    let d = new Date(now.getFullYear(), mon, Number(dm[2]), t[0], t[1], 0, 0);
    if (d.getMonth() !== mon) return null;
    if (d.getTime() <= now.getTime()) d = new Date(now.getFullYear() + 1, mon, Number(dm[2]), t[0], t[1], 0, 0);
    return d;
  }

  // «Mon 9am»
  const wm = new RegExp(String.raw`^([a-z]{3})[a-z]*\.?,?\s+(?:at\s+)?${TIME}`, "i").exec(tail);
  if (wm) {
    const wd = DAYS.indexOf(wm[1]!.toLowerCase());
    const t = clock(wm[2]!, wm[3], wm[4]!);
    if (wd < 0 || !t) return null;
    for (let add = 0; add <= 7; add++) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + add, t[0], t[1], 0, 0);
      if (d.getDay() === wd && d.getTime() > now.getTime()) return d;
    }
    return null;
  }

  // «3pm», «3:30pm»
  const tm = new RegExp(`^(?:at\\s+)?${TIME}`, "i").exec(tail);
  if (tm) {
    const t = clock(tm[1]!, tm[2], tm[3]!);
    if (!t) return null;
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), t[0], t[1], 0, 0);
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
    return d;
  }
  return null;
}

/** Текст ошибки запуска → отказ по лимиту подписки (и время сброса, если удалось разобрать) или null. */
export function detectEngineLimit(
  engine: string,
  text: string,
  now: Date = new Date(),
): { text: string; until: Date | null } | null {
  const patterns = PATTERNS[engine];
  if (!patterns || !patterns.some((p) => p.test(text))) return null;
  return { text: text.slice(0, 500), until: parseUntil(text, now) };
}

/**
 * Запуск отказал, потому что слетел вход в подписку: повтор и «сбой окружения» тут не помогут, нужен вход владельца.
 * qwen 1.0.0-preview.2 (09–10.12.2026): «session_changed: Your login credentials are no longer valid. Run /auth to
 * sign in again.», а без входа — «Unknown model "qwen4-max". Run --list-models to see available models.»
 */
const AUTH_PATTERNS: Record<string, RegExp[]> = {
  claude: [/please run \/login/i, /oauth token has expired/i, /invalid api key/i, /not logged in/i],
  qwen: [/login credentials are no longer valid/i, /run \/auth to sign in/i, /unknown model "[^"]*"\.\s*run --list-models/i],
};

/** Текст отказа из-за слетевшего входа (до 500 знаков); не он — null. */
export function detectAuthLost(engine: string, text: string): string | null {
  const patterns = AUTH_PATTERNS[engine];
  if (!patterns || !patterns.some((p) => p.test(text))) return null;
  // цвет терминала из текста убрать: он попадает в сводку и паузы
  return text.replace(/\u001b\[[0-9;]*m/g, "").slice(0, 500);
}
