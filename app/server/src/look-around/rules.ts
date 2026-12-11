import { LOOK_AROUND_MAX } from "@sheberhana/shared";
import type { LookAction, LookRule, LookSuggestion, StallCase } from "@sheberhana/shared";
import { autopilotOff } from "./facts.ts";
import type { LookFacts } from "./facts.ts";

// Правила «Осмотра»: факты → предложения. Чистые функции без базы — каждое правило проверяется на подставных фактах.
// Пороги — здесь: «закрыта, не влита» дольше часа, пауза старше суток, очередь стоит дольше 30 минут,
// служба стояла дольше 5 секунд за последний час.

export const UNMERGED_AFTER_MS = 3600_000;
export const HOLD_AFTER_MS = 24 * 3600_000;
export const IDLE_AFTER_MS = 30 * 60_000;
export const STALL_WINDOW_MS = 3600_000;
export const STALL_MIN_MS = 5000;
/** Вечер для «до вечера»: столько часов местного времени. */
export const EVENING_HOUR = 21;

/** Кандидат: предложение без состояния (status/created ставит служба). */
export type Candidate = Omit<LookSuggestion, "status" | "created" | "result">;

/** «YYYY-MM-DD HH:MM[:SS]» местного времени → мс; не разобралось — NaN. */
export function localMs(time: string): number {
  return new Date(time.replace(" ", "T")).getTime();
}

/** Возраст словами: «40 мин», «11 ч», «3 сут». */
export function ageText(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  if (min < 60) return `${min} мин`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} ч`;
  return `${Math.floor(h / 24)} сут`;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** До какого времени «до вечера»: сегодня EVENING_HOUR:00; уже вечер — ещё два часа. */
export function eveningUntil(now: Date): Date {
  const d = new Date(now);
  d.setHours(EVENING_HOUR, 0, 0, 0);
  if (d.getTime() - now.getTime() < 3600_000) return new Date(now.getTime() + 2 * 3600_000);
  return d;
}

export function hhmm(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Русское склонение по числу: plural(3, "задача", "задачи", "задач"). */
export function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

const tasksWord = (n: number) => plural(n, "задача", "задачи", "задач");

function clip(s: string, n = 140): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

function cand(
  rule: LookRule,
  key: string,
  base: { project_id: number; project_name: string; task_id?: string | null },
  s: { title: string; why: string; ask: string; action: LookAction; score: number; fingerprint: string; detail?: string[] },
): Candidate {
  return {
    id: `${rule}:${key}`,
    rule,
    project_id: base.project_id,
    project_name: base.project_name,
    task_id: base.task_id ?? null,
    ...s,
  };
}

// ── правила ──

export function fuseRule(f: LookFacts): Candidate[] {
  return f.attention
    .filter((i) => i.kind === "fuse")
    .map((i) =>
      cand("fuse", String(i.project_id), i, {
        title: `Сработал предохранитель очереди «${i.project_name}»`,
        why: `${clip(i.text, 200)}. Пока он стоит, исполнители проекта не берут задач.`,
        ask: "Продолжить очередь?",
        action: { kind: "fuse_reset", project_id: i.project_id },
        score: 100,
        fingerprint: i.text,
      }),
    );
}

/** Закрытые невлитые задачи дольше часа — одно предложение на проект: влить все. Конфликтные — в своём правиле. */
export function unmergedRule(f: LookFacts): Candidate[] {
  const now = f.now.getTime();
  const conflicted = new Set(f.conflicts.map((c) => `${c.project_id}:${c.task_id}`));
  const byProject = new Map<number, LookFacts["unmerged"]>();
  for (const u of f.unmerged) {
    if (u.pr || conflicted.has(`${u.project_id}:${u.task_id}`)) continue;
    const age = now - localMs(u.closed);
    if (!(age >= UNMERGED_AFTER_MS)) continue;
    byProject.set(u.project_id, [...(byProject.get(u.project_id) ?? []), u]);
  }
  const out: Candidate[] = [];
  for (const [pid, list] of byProject) {
    const oldest = Math.max(...list.map((u) => now - localMs(u.closed)));
    const n = list.length;
    const one = n === 1 ? list[0]! : null;
    const p = { project_id: pid, project_name: list[0]!.project_name, task_id: one ? one.task_id : null };
    out.push(
      cand("unmerged_stale", String(pid), p, {
        title: one ? `${one.task_id} закрыта, но не влита` : `${n} ${tasksWord(n)} «${p.project_name}» закрыты, но не влиты`,
        why:
          `${one ? "Ждёт слияния" : "Самая старая ждёт слияния"} ${ageText(oldest)}. ` +
          "Пока закрытые задачи не влиты, служба не перезапускается без --force, а зависимые задачи не стартуют.",
        ask: one ? `Влить ${one.task_id}?` : `Влить все ${n}?`,
        action: one ? { kind: "merge", project_id: pid, task_id: one.task_id } : { kind: "merge", project_id: pid },
        score: 80 + Math.min(oldest / 3600_000, 15) + Math.min(n, 5),
        fingerprint: list.map((u) => u.task_id).sort().join(","),
      }),
    );
  }
  return out;
}

export function conflictRule(f: LookFacts): Candidate[] {
  return f.conflicts.map((c) => {
    const files = c.files.slice(0, 3).join(", ") + (c.files.length > 3 ? ` и ещё ${c.files.length - 3}` : "");
    const bounced = c.status !== "done";
    return cand("branch_conflict", `${c.project_id}:${c.task_id}`, c, {
      title: `Ветка ${c.task_id} конфликтует с основной`,
      why: `Основная ушла вперёд на ${c.behind} ${plural(c.behind, "коммит", "коммита", "коммитов")}; конфликт в ${c.files.length} ${plural(c.files.length, "файле", "файлах", "файлах")}: ${files}.`,
      ask: bounced ? `Запустить агента на ${c.task_id}, чтобы он снял конфликт?` : "Перезапустить слияние? При конфликте задача вернётся агенту",
      action: bounced ? { kind: "start_next", project_id: c.project_id, task_id: c.task_id } : { kind: "retry_merge", project_id: c.project_id, task_id: c.task_id },
      score: 76,
      fingerprint: `${c.behind > 0 ? "behind" : ""}:${[...c.files].sort().join(",")}`,
    });
  });
}

/** Очередь стоит: есть запускаемые задачи, живых исполнителей нет, предохранителя и лимита нет. */
export function queueRule(f: LookFacts): Candidate[] {
  const now = f.now.getTime();
  const out: Candidate[] = [];
  for (const p of f.projects) {
    if (p.live > 0 || p.fused || p.limited || p.max_runners <= 0 || p.startable.length === 0) continue;
    const since = p.last_activity ?? p.startable.map((t) => t.updated).sort()[0]!;
    const idle = now - localMs(since);
    if (!(idle >= IDLE_AFTER_MS)) continue;
    const n = p.startable.length;
    const next = p.startable[0]!;
    const base = { project_id: p.id, project_name: p.name };
    const fp = p.startable.map((t) => t.id).join(",");
    if (p.auto_start) {
      out.push(
        cand("queue_idle", String(p.id), { ...base, task_id: next.id }, {
          title: `Очередь «${p.name}» простаивает ${ageText(idle)}`,
          why: `Исполнителей 0 из ${p.max_runners}, а ${n} ${plural(n, "задача готова", "задачи готовы", "задач готовы")} к работе; автоплей включён, но никого не запустил.`,
          ask: `Взять следующую незаблокированную ${next.id}?`,
          action: { kind: "start_next", project_id: p.id, task_id: next.id },
          score: 70 + Math.min(idle / 3600_000, 20),
          fingerprint: fp,
        }),
      );
    } else {
      const until = eveningUntil(f.now);
      out.push(
        cand("autoplay_off", String(p.id), base, {
          title: `Автоплей «${p.name}» выключен, а задачи ждут`,
          why: `${n} ${plural(n, "задача готова", "задачи готовы", "задач готовы")} к работе, никто не работает ${ageText(idle)}. Следующая — ${next.id}.`,
          ask: `Включить автоплей до ${hhmm(until)}?`,
          action: { kind: "autoplay_until_evening", project_id: p.id },
          score: 45 + Math.min(n, 10) + Math.min(idle / 3600_000, 10),
          fingerprint: fp,
        }),
      );
    }
  }
  return out;
}

export function autopilotRule(f: LookFacts): Candidate[] {
  const waiting = new Map<number, number>();
  for (const i of f.attention) waiting.set(i.project_id, (waiting.get(i.project_id) ?? 0) + 1);
  const until = eveningUntil(f.now);
  return autopilotOff(f.attention).map((i) => {
    const n = (waiting.get(i.project_id) ?? 1) - 1;
    return cand("autopilot_off", String(i.project_id), i, {
      title: `Автопилот «${i.project_name}» выключен сервисом`,
      why: `${clip(i.text.replace(/^автопилот выключен: /, "Причина: "), 160)}. В «Ждёт меня» по проекту ещё ${n} ${plural(n, "пункт", "пункта", "пунктов")}.`,
      ask: `Включить автопилот до ${hhmm(until)}?`,
      action: { kind: "autopilot_until_evening", project_id: i.project_id },
      score: 50 + Math.min(n, 10),
      fingerprint: i.text,
    });
  });
}

/** Ответ на вопрос: первый вариант, помеченный как рекомендуемый, иначе первый. */
export function suggestedOption(options: string[]): number {
  const i = options.findIndex((o) => /рекоменд|recommend|по умолчанию/i.test(o));
  return i >= 0 ? i + 1 : 1;
}

export function holdRule(f: LookFacts): Candidate[] {
  const now = f.now.getTime();
  const out: Candidate[] = [];
  for (const i of f.attention) {
    if ((i.kind !== "question" && i.kind !== "hold") || i.task_id === null) continue;
    const age = now - localMs(i.time);
    if (!(age >= HOLD_AFTER_MS)) continue;
    const blocks = i.blocks ?? 0;
    const options = i.options ?? [];
    const opt = options.length > 0 ? suggestedOption(options) : 0;
    const from = i.kind === "question" ? "От ответа" : "От этой задачи";
    const waits = blocks > 0 ? ` ${from} ${plural(blocks, "зависит", "зависят", "зависят")} ещё ${blocks} ${tasksWord(blocks)}.` : "";
    const action: LookAction =
      opt > 0
        ? { kind: "answer", project_id: i.project_id, task_id: i.task_id, option: opt }
        : { kind: "resume", project_id: i.project_id, task_id: i.task_id };
    out.push(
      cand("hold_stale", `${i.project_id}:${i.task_id}`, i, {
        title: `${i.task_id} на паузе ${ageText(age)}`,
        why: `${i.kind === "question" ? "Вопрос агента" : "Причина паузы"}: «${clip(i.question ?? i.text)}».${waits}`,
        ask: opt > 0 ? `Ответить «${clip(options[opt - 1]!, 60)}»?` : "Снять паузу?",
        action,
        score: 55 + Math.min(blocks * 5, 20) + Math.min(age / 86_400_000, 10),
        fingerprint: `${i.kind}:${i.question ?? i.text}`,
      }),
    );
  }
  return out;
}

/** Задача стоит на лимите движка, а в запасной цепочке есть звено другого движка. */
export function engineLimitRule(f: LookFacts): Candidate[] {
  const out: Candidate[] = [];
  for (const i of f.attention) {
    if (i.kind !== "engine_limit" || i.task_id === null || !i.engine) continue;
    const alt = f.altLink(i.project_id, i.engine);
    if (!alt) continue;
    const name = alt.model ? `${alt.engine} (${alt.model})` : alt.engine;
    out.push(
      cand("engine_limit", `${i.project_id}:${i.task_id}`, i, {
        title: `${i.task_id} ждёт лимита ${i.engine}`,
        why: `${clip(i.text)}. В запасной цепочке проекта есть ${name} без лимита.`,
        ask: `Отдать ${i.task_id} движку ${name}?`,
        action: { kind: "switch_engine", project_id: i.project_id, task_id: i.task_id, engine: alt.engine, ...(alt.model ? { model: alt.model } : {}) },
        score: 60,
        fingerprint: `${i.engine}:${i.text}`,
      }),
    );
  }
  return out;
}

/** Подписка движка выше порога: задачи с этим движком отдать другому звену; некуда — только ссылка на лимиты. */
export function planLimitRule(f: LookFacts): Candidate[] {
  const out: Candidate[] = [];
  for (const p of f.plans) {
    const pct = p.max_pct ?? 0;
    if (p.status !== "ok" || pct < f.threshold) continue;
    const w = [...p.windows].sort((a, b) => b.used_pct - a.used_pct)[0];
    const reset = w?.resets_at ? `, сброс ${w.resets_at.slice(5, 16)}` : "";
    const pinned = f.pinned.filter((t) => t.engine === p.engine);
    const first = pinned.map((t) => ({ t, alt: f.altLink(t.project_id, p.engine) })).find((x) => x.alt !== null);
    const why =
      `Окно ${w?.id ?? "подписки"} загружено на ${Math.round(pct)}% при пороге ${f.threshold}%${reset}. ` +
      `Новые задачи агентам на ${p.engine} не отдаются` +
      (pinned.length > 0 ? `; закреплённых за ${p.engine} задач в очереди: ${pinned.length}.` : ".");
    const base = first ? { project_id: first.t.project_id, project_name: first.t.project_name, task_id: first.t.task_id } : { project_id: 0, project_name: "" };
    const name = first?.alt ? (first.alt.model ? `${first.alt.engine} (${first.alt.model})` : first.alt.engine) : "";
    out.push(
      cand("plan_limit", p.engine, base, {
        title: `Подписка ${p.engine} загружена на ${Math.round(pct)}%`,
        why,
        ask: first ? `Отдать ${first.t.task_id} движку ${name}?` : "Открыть лимиты подписок",
        action: first?.alt
          ? { kind: "switch_engine", project_id: first.t.project_id, task_id: first.t.task_id, engine: first.alt.engine, ...(first.alt.model ? { model: first.alt.model } : {}) }
          : { kind: "open", project_id: 0, href: "/usage" },
        score: 35 + Math.min(pct - f.threshold, 10) + (first ? 10 : 0),
        fingerprint: `${w?.id ?? ""}:${w?.resets_at ?? ""}:${first?.t.task_id ?? ""}`,
      }),
    );
  }
  return out;
}

/** До 5 строк о случае остановки: запрос, запрос к БД, слоты проверок, исполнители. */
function stallDetail(c: StallCase): string[] {
  const sn = c.snapshot;
  const sec = (ms: number) => `${(ms / 1000).toFixed(1)} с`;
  const out: string[] = [];
  const req = [...sn.active_requests.map((r) => ({ ...r, ms: r.running_ms })), ...sn.recent_handlers].sort((a, b) => b.ms - a.ms)[0];
  if (req) out.push(`Маршрут: ${req.method} ${req.route} — ${sec(req.ms)}`);
  const q = [...sn.queries].sort((a, b) => b.ms - a.ms)[0];
  if (q) out.push(`Запрос к БД: ${q.sql} — ${Math.round(q.ms)} мс`);
  const { full, fast } = sn.checks;
  out.push(`Проверки: полные ${full.running}/${full.limit} (ждут ${full.waiting}), быстрые ${fast.running}/${fast.limit} (ждут ${fast.waiting})`);
  const working = sn.runners.filter((r) => !r.idle).length;
  out.push(`Исполнители: работают ${working} из ${sn.runners.length}`);
  return out.slice(0, 5);
}

export function slowRule(f: LookFacts): Candidate[] {
  const now = f.now.getTime();
  const recent = f.stalls.filter((s) => s.at >= now - STALL_WINDOW_MS && s.ms >= STALL_MIN_MS);
  if (recent.length === 0) return [];
  const worst = Math.max(...recent.map((s) => s.ms));
  const last = Math.max(...recent.map((s) => s.at));
  const n = recent.length;
  const cases = f.stallCases.filter((c) => c.at >= now - STALL_WINDOW_MS);
  const top = cases.reduce<(typeof cases)[number] | null>((m, c) => (m === null || c.ms > m.ms ? c : m), null);
  const cause = top?.cause.trim() ?? "";
  const detail = top ? stallDetail(top) : [];
  return [
    cand("slow_service", "service", { project_id: 0, project_name: "" }, {
      title: "Служба долго отвечает",
      why: `За последний час сервис ${n} ${plural(n, "раз", "раза", "раз")} стоял дольше ${STALL_MIN_MS / 1000} с, дольше всего — ${(worst / 1000).toFixed(1)} с: в это время не отвечали ни сайт, ни исполнители.${cause ? ` Причина: ${cause}` : ""}`,
      ...(detail.length > 0 ? { detail } : {}),
      ask: "Перезапустить службу, когда очередь освободится?",
      action: { kind: "restart_when_free", project_id: 0 },
      score: 40 + Math.min(n * 2, 20),
      // новый час с остановками — новый факт
      fingerprint: new Date(last).toISOString().slice(0, 13),
    }),
  ];
}

export const RULES: ((f: LookFacts) => Candidate[])[] = [
  fuseRule,
  unmergedRule,
  conflictRule,
  queueRule,
  autopilotRule,
  holdRule,
  engineLimitRule,
  planLimitRule,
  slowRule,
];

/** Все кандидаты всех правил, по важности (убывание), при равной — по ключу. */
export function candidates(f: LookFacts): Candidate[] {
  const all = RULES.flatMap((r) => r(f));
  // одна задача — одно предложение: важнейшее
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const c of all.sort(byScore)) {
    const k = c.task_id ? `${c.project_id}:${c.task_id}` : c.id;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out;
}

export function byScore(a: { score: number; id: string }, b: { score: number; id: string }): number {
  return b.score - a.score || a.id.localeCompare(b.id);
}

/** Скрытые «Не сейчас»: ключ → отпечаток фактов на момент отказа. */
export type Dismissals = Record<string, { fp: string; at: string; why: "dismissed" | "done" }>;

/** Топ предложений без скрытых при тех же фактах. */
export function pickTop(all: Candidate[], dismissed: Dismissals, max = LOOK_AROUND_MAX): { top: Candidate[]; hidden: number } {
  const open = all.filter((c) => dismissed[c.id]?.fp !== c.fingerprint);
  const hidden = all.filter((c) => dismissed[c.id]?.fp === c.fingerprint && dismissed[c.id]?.why === "dismissed").length;
  return { top: [...open].sort(byScore).slice(0, max), hidden };
}

/** Отказы, чьих предложений больше нет среди кандидатов, забываются: факт ушёл — вернётся уже новым. */
export function pruneDismissals(all: Candidate[], dismissed: Dismissals): Dismissals {
  const ids = new Set(all.map((c) => c.id));
  return Object.fromEntries(Object.entries(dismissed).filter(([id]) => ids.has(id)));
}

