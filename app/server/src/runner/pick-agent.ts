import type { DatabaseSync } from "node:sqlite";
import { COMPLEXITY_LABEL, DEFAULT_PLAN_THRESHOLD_PCT, engineProvider } from "@sheberhana/shared";
import type { Agent, Complexity, Model, ModelTier, Project } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { listActiveAgents, listModels } from "../db/agents.ts";
import { activeEngineFaults } from "../db/engine-faults.ts";
import { getReliabilitySettings } from "../db/fallback.ts";
import { engineLimitShare } from "../db/quota.ts";
import { listRoles } from "../db/roles.ts";
import { getEngineConcurrency } from "../db/settings.ts";
import { engineSessions } from "./capacity.ts";
import { engineReliability, isUnreliable } from "../routing/reliability.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { markFailRule, pickWithFailRule } from "./pick-fail-rule.ts";

// Выбор агента безымянным исполнителем перед задачей (настройка проекта agent_pick).
// pickAgent — чистая функция; загрузка кандидатов и истории из базы — ниже, отдельно.

/** Режим выбора: off — как раньше, role — агент роли на модели правил, rotate — модели по очереди. */
export type AgentPick = NonNullable<Project["agent_pick"]>;
/** Область задачи → ключ роли. */
export type AreaRoles = NonNullable<Project["area_roles"]>;

export const DEFAULT_AGENT_PICK: AgentPick = "off";
/** Роль для области, которой нет в таблице проекта. */
export const FALLBACK_AREA_ROLE = "backend";
/** Таблица «область → роль» по умолчанию; прочие области — FALLBACK_AREA_ROLE. */
export const DEFAULT_AREA_ROLES: Readonly<AreaRoles> = Object.freeze({
  WEB: "frontend",
  SERVER: "backend",
  CORE: "backend",
  BOARD: "backend",
  SHARED: "backend",
  ENGINES: "backend",
  DOCS: "writer",
});

/** Ключ роли для области задачи: из таблицы проекта (нет таблицы — по умолчанию), иначе FALLBACK_AREA_ROLE. */
export function areaRole(areaRoles: AreaRoles | undefined, area: string): string {
  const map = areaRoles ?? DEFAULT_AREA_ROLES;
  return Object.hasOwn(map, area) ? map[area]! : FALLBACK_AREA_ROLE;
}

/** За сколько дней считаются запуски агентов при чередовании. */
export const PICK_WINDOW_DAYS = 30;
/** Роль проверяющего по умолчанию. */
export const REVIEW_ROLE = "devlead";

const TIER_ORDER: ModelTier[] = ["cheap", "mid", "strong"];
/** Уровень модели, нужный по сложности: лёгкая — cheap, обычная — mid, сложная — strong. */
export const LEVEL_TIER: Record<Complexity, ModelTier> = { easy: "cheap", normal: "mid", hard: "strong" };

/** Агент-кандидат со сведениями, которых нет в самом агенте. */
export interface PickCandidate {
  agent: Agent;
  /** Ключ роли агента (roles.key); нет — агент без роли. */
  role_key?: string;
  /** Название роли — для строки журнала. */
  role_title?: string;
  /** Уровень модели агента по каталогу; нет — неизвестен и считается подходящим. */
  tier?: ModelTier | null;
  /** Название модели по каталогу — для строки журнала. */
  model_name?: string;
  /** Движок агента есть в сервисе и установлен (probe). */
  installed: boolean;
  /** У движка действующий лимит до этого момента («YYYY-MM-DD HH:MM:SS»); нет — лимита нет. */
  limit_until?: string;
  /** Пара движок+модель агента помечена «ненадёжный» (routing/reliability.ts); нет — надёжная. */
  unreliable?: boolean;
  /** Пара отключена правилом сбоев: строка failRuleNote (pick-fail-rule.ts); нет — не отключена. */
  rule_off?: string;
  /** Отключённой паре пора дать пробную лёгкую задачу (раз в сутки). */
  probe_due?: boolean;
  /**
   * Загрузка движка агента сейчас, 0..1 (engineLoadShare): доля занятых сессий или доля лимита — что больше.
   * Нет — 0. Выбор берёт сначала наименее загруженный движок.
   */
  load?: number;
  /**
   * Лимит подписки движка агента по данным провайдера, 0..100 (самое загруженное окно, quota/plan-usage.ts).
   * Нет — данных нет, агент выбирается как раньше.
   */
  plan_pct?: number;
  /**
   * Свободный аккаунт движка (account-select.ts), если это не default: запуск идёт на нём. Агент в рейтинге один —
   * по числу аккаунтов его не размножаем.
   */
  account_id?: string;
}

export interface PickInput {
  /** Для чего агент: работа над задачей или проверка. */
  kind: "worker" | "reviewer";
  task: { area: string; complexity?: Complexity | null; engine?: string; model?: string };
  project: { agent_pick?: AgentPick; area_roles?: AreaRoles };
  agents: PickCandidate[];
  /**
   * Модель по правилам сложности для безымянного исполнителя (chooseModel): движок, модель (нет — по умолчанию),
   * уровень после повышения и исходная сложность задачи.
   */
  ruled: { engine: string; model?: string; level: Complexity; base: Complexity };
  /** Запуски агентов за окно (той же роли запуска) в порядке начала: агент и сложность задачи. */
  history: { agent_id: number; complexity: Complexity }[];
  /** Порог лимита подписки, %: агентам с plan_pct ≥ порога новая задача не отдаётся. Нет — DEFAULT_PLAN_THRESHOLD_PCT. */
  plan_threshold?: number;
}

export interface PickResult {
  /** null — работать без агента, как раньше. */
  agent: PickCandidate | null;
  /** Причина одной строкой для журнала. */
  reason: string;
  /** Часть причины о правиле сбоев (пропуск, проба) — дописывается в runs.model_reason. */
  rule?: string;
}

const tierIndex = (t: ModelTier): number => TIER_ORDER.indexOf(t);

/** Подпись агента для журнала — как в рейтинге: «Бэкенд-разработчик · Sonnet»; без роли — имя агента. */
export function pickLabel(c: PickCandidate): string {
  const model = c.model_name ?? c.agent.model ?? c.agent.engine;
  return c.role_title ? `${c.role_title} · ${model}` : c.agent.name;
}

/** Строка журнала задачи о выборе. */
export function pickLine(r: PickResult): string {
  return r.agent ? `Агент: ${pickLabel(r.agent)} (${r.agent.agent.name}) — ${r.reason}` : `Агент: без агента — ${r.reason}`;
}

/** Агент для задачи по правилам режима; off — всегда без агента. Пары, отключённые правилом сбоев, — pick-fail-rule.ts. */
export function pickAgent(i: PickInput): PickResult {
  return pickWithFailRule(i, pickByMode);
}

function pickByMode(i: PickInput): PickResult {
  const mode = i.project.agent_pick ?? "off";
  if (mode === "off") return { agent: null, reason: "выбор агента выключен" };

  // кандидаты по роли
  let pool: PickCandidate[];
  let who: string;
  if (i.kind === "worker") {
    const key = areaRole(i.project.area_roles, i.task.area);
    pool = i.agents.filter((c) => c.role_key === key && c.agent.role === "worker");
    who = `по роли ${key}`;
    if (pool.length === 0) return { agent: null, reason: `у роли ${key} нет агентов-исполнителей` };
  } else {
    pool = i.agents.filter((c) => c.role_key === REVIEW_ROLE && c.agent.role === "reviewer");
    who = `по роли ${REVIEW_ROLE}`;
    if (pool.length === 0) {
      pool = i.agents.filter((c) => c.agent.role === "reviewer");
      who = `проверяющий (агентов роли ${REVIEW_ROLE} нет)`;
    }
    if (pool.length === 0) return { agent: null, reason: "нет агентов-проверяющих" };
  }
  const installedPool = pool.filter((c) => c.installed);
  const skipped = pool.filter((c) => !c.installed).map((c) => `${c.agent.name} (${c.agent.engine})`);
  const limitedPool = installedPool.filter((c) => c.limit_until);
  const threshold = i.plan_threshold ?? DEFAULT_PLAN_THRESHOLD_PCT;
  const overPlan = (c: PickCandidate): boolean => c.plan_pct !== undefined && c.plan_pct >= threshold;
  const unlimited = installedPool.filter((c) => !c.limit_until);
  const usable = unlimited.filter((c) => !overPlan(c));
  const limitedEngines = [...new Map(limitedPool.map((c) => [c.agent.engine, c.limit_until!])).entries()];
  const planEngines = [
    ...new Map(unlimited.filter(overPlan).map((c) => [c.agent.model ? `${c.agent.engine} (${c.agent.model})` : c.agent.engine, c.plan_pct!])).entries(),
  ];
  const skipNote =
    (skipped.length > 0 ? `; движок не установлен — пропущены: ${skipped.join(", ")}` : "") +
    limitedEngines.map(([e, until]) => `; ${e} — лимит до ${until.slice(0, 16)}, пропущен`).join("") +
    planEngines.map(([e, p]) => `; ${e} — подписка использована на ${Math.round(p)}% (порог ${threshold}%), пропущен`).join("");
  if (usable.length === 0) {
    const why =
      installedPool.length === 0
        ? "движок ни одного агента не установлен"
        : unlimited.length > 0
          ? `у движков всех агентов подписка использована на ${threshold}% и больше`
          : "у движков всех агентов действует лимит";
    return { agent: null, reason: `${who}: ${why}${skipNote}` };
  }

  const level = i.task.complexity ?? "normal";
  // последний запуск агента на задаче этой сложности — его номер в истории (она в порядке начала)
  const last = new Map<number, number>();
  i.history.forEach((h, n) => {
    if (h.complexity === level) last.set(h.agent_id, n);
  });
  const load = (c: PickCandidate): number => Math.round((c.load ?? 0) * 100);
  /**
   * Очередь: сначала наименее загруженный движок, затем агент, дольше всех не бравший задачу этой сложности
   * (не бравший ни разу — первым), при равенстве — меньший id.
   */
  const fewest = (list: PickCandidate[]): PickCandidate =>
    [...list].sort(
      (a, b) => load(a) - load(b) || (last.get(a.agent.id) ?? -1) - (last.get(b.agent.id) ?? -1) || a.agent.id - b.agent.id,
    )[0]!;
  /** Выбор из подходящих; сложная задача — ненадёжные пары пропускаются, пока среди подходящих есть надёжные. */
  const pick = (list: PickCandidate[], reason: string): PickResult => {
    const bad = level === "hard" ? list.filter((c) => c.unreliable) : [];
    if (bad.length === 0) return { agent: fewest(list), reason };
    const good = list.filter((c) => !c.unreliable);
    if (good.length === 0) return { agent: fewest(list), reason: `${reason}; надёжных нет — взят ненадёжный` };
    const names = bad.map((c) => `${c.agent.name} (${[c.agent.engine, c.agent.model].filter(Boolean).join(" ")})`);
    return { agent: fewest(good), reason: `${reason}; ненадёжные для сложной задачи пропущены: ${names.join(", ")}` };
  };

  const need = LEVEL_TIER[i.ruled.level];
  /**
   * Модели не дешевле нужного уровня. Без известного уровня — подходят для cheap и mid;
   * для strong — только если известных подходящих нет (с пометкой). Повышение — самый дешёвый известный уровень.
   */
  const byTier = (list: PickCandidate[]): { fit: PickCandidate[]; note: string; raised: string } => {
    const known = list.filter((c) => c.tier && tierIndex(c.tier) >= tierIndex(need));
    const unknown = list.filter((c) => !c.tier);
    let fit = known;
    let note = "";
    if (need !== "strong") fit = [...known, ...unknown];
    else if (known.length === 0 && unknown.length > 0) {
      fit = unknown;
      note = `; уровень модели неизвестен, других на уровне ${need} нет`;
    }
    // дорогая модель (strong) — только для сложных: для остальных уровней она в запасе, пока есть кандидаты ниже
    if (need !== "strong") {
      const cheaper = fit.filter((c) => c.tier !== "strong");
      if (cheaper.length > 0 && cheaper.length < fit.length) {
        fit = cheaper;
      }
    }
    let raised = "";
    if (i.ruled.level !== i.ruled.base) {
      if (known.length > 0) {
        const lowest = Math.min(...known.map((c) => tierIndex(c.tier!)));
        fit = known.filter((c) => tierIndex(c.tier!) === lowest);
      }
      raised = `, повышено до «${COMPLEXITY_LABEL[i.ruled.level]}»`;
    }
    return { fit, note, raised };
  };

  // явная модель или движок задачи главнее режима
  if (i.task.model || i.task.engine) {
    const fit = usable.filter(
      (c) => (!i.task.engine || c.agent.engine === i.task.engine) && (!i.task.model || c.agent.model === i.task.model),
    );
    if (i.task.model) {
      const what = `модель задачи ${i.task.model}`;
      if (fit.length === 0) return { agent: null, reason: `${what}: у агентов роли такой нет${skipNote}` };
      return pick(fit, `${who}, ${what}${skipNote}`);
    }
    const what = `движок задачи ${i.task.engine}`;
    if (fit.length === 0) return { agent: null, reason: `${what}: у агентов роли такой нет${skipNote}` };
    // движок без модели: уровень по сложности, как в rotate
    const sel = byTier(fit);
    if (sel.fit.length > 0) {
      return pick(sel.fit, `${who}, ${what}, уровень ${need}${sel.raised}${sel.note}${skipNote}`);
    }
    const top = Math.max(...fit.map((c) => (c.tier ? tierIndex(c.tier) : -1)));
    const best = fit.filter((c) => (c.tier ? tierIndex(c.tier) : -1) === top);
    return pick(best, `${who}, ${what}: на ${i.task.engine} нет модели уровня ${need}, взят ${TIER_ORDER[top]}${skipNote}`);
  }

  if (mode === "role") {
    if (!i.ruled.model) {
      return { agent: null, reason: `${who}: правила сложности не задали модель (${i.ruled.engine} по умолчанию)${skipNote}` };
    }
    const fit = usable.filter((c) => c.agent.engine === i.ruled.engine && c.agent.model === i.ruled.model);
    if (fit.length === 0) return { agent: null, reason: `${who}: агента на модели ${i.ruled.model} нет${skipNote}` };
    return pick(fit, `${who}, модель по правилам сложности${skipNote}`);
  }

  // rotate: модели не дешевле нужного уровня (без уровня — только для cheap и mid, для strong — если других нет)
  const { fit, note, raised } = byTier(usable);
  if (fit.length === 0) return { agent: null, reason: `${who}: нет агентов с моделью уровня ${need} и выше${skipNote}` };
  return pick(fit, `${who}, чередование моделей${raised}${note}${skipNote}`);
}

/**
 * Проверяющий для галочки «Проверка другим агентом»: агент роли проверяющего на другом движке или другой модели,
 * чем исполнитель `exec`, с установленным движком без лимита. Режим agent_pick не важен: галочка — решение владельца.
 * Сначала роль REVIEW_ROLE, затем наименее загруженный движок, надёжная пара, меньший id. Нет такого — null с причиной.
 */
export function pickVerifier(agents: PickCandidate[], exec: { engine: string; model?: string }, catalog: Model[] = []): PickResult {
  const reviewers = agents.filter((c) => c.agent.role === "reviewer");
  if (reviewers.length === 0) return { agent: null, reason: "нет агентов-проверяющих" };
  const other = reviewers.filter((c) => c.agent.engine !== exec.engine || (c.agent.model ?? "") !== (exec.model ?? ""));
  const execLabel = [exec.engine, exec.model].filter(Boolean).join(" ");
  const usable = other.filter((c) => c.installed && !c.limit_until);
  const tried = other.length === 0 ? `все проверяющие на том же движке и модели, что исполнитель (${execLabel})` : "у проверяющих на другом движке или модели движок не установлен, занят или под лимитом";
  if (usable.length === 0) {
    const fb = fallbackVerifier(reviewers, exec, catalog);
    if (fb) return { agent: fb, reason: `исполнитель на ${execLabel}; запасной: тот же движок, другая модель ${fb.agent.model}` };
    return { agent: null, reason: `${tried}; запасной (тот же движок, другая модель из каталога) не нашёлся` };
  }
  const key = (c: PickCandidate): string => [c.role_key === REVIEW_ROLE ? 0 : 1, Math.round((c.load ?? 0) * 100), c.unreliable ? 1 : 0, c.agent.id].map((n) => String(n).padStart(9, "0")).join();
  const best = [...usable].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))[0]!;
  return { agent: best, reason: `исполнитель на ${execLabel}` };
}

/** Запасной проверяющий: reviewer на движке исполнителя с моделью из каталога (cli, не модель исполнителя; strong — если иных нет). */
function fallbackVerifier(reviewers: PickCandidate[], exec: { engine: string; model?: string }, catalog: Model[]): PickCandidate | null {
  const base = reviewers
    .filter((c) => c.agent.engine === exec.engine && c.installed && !c.limit_until)
    .sort((a, b) => (a.role_key === REVIEW_ROLE ? 0 : 1) - (b.role_key === REVIEW_ROLE ? 0 : 1) || a.agent.id - b.agent.id)[0];
  if (!base) return null;
  const models = catalog.filter((m) => (m.engine === exec.engine || m.provider === engineProvider(exec.engine)) && m.connection === "cli" && m.model_id !== (exec.model ?? ""));
  const pick = models.find((m) => m.tier !== "strong") ?? models[0];
  if (!pick) return null;
  const { limit_until: _l, ...rest } = base;
  return { ...rest, agent: { ...base.agent, model: pick.model_id }, tier: pick.tier ?? null, ...(pick.name ? { model_name: pick.name } : {}) };
}

// --- загрузка из базы

/**
 * Кандидаты: все агенты с ролью и моделью по каталогу; установлен ли движок — через `installed`, загрузка движка —
 * через `load` (по разу на движок).
 */
export function pickCandidates(
  db: DatabaseSync,
  installed: (engine: string) => boolean,
  limitUntil: (engine: string, model?: string) => string | undefined = () => undefined,
  load: (engine: string) => number = () => 0,
  planPct: (engine: string, model?: string) => number | undefined = () => undefined,
  account: (engine: string, model?: string) => string | undefined = () => undefined,
): PickCandidate[] {
  const roles = new Map(listRoles(db).map((r) => [r.id, r]));
  const models = listModels(db);
  const reliability = engineReliability(db, getReliabilitySettings(db));
  const faults = activeEngineFaults(db);
  const loads = new Map<string, number>();
  const plans = new Map<string, number | undefined>();
  const loadOf = (engine: string): number => {
    if (!loads.has(engine)) loads.set(engine, load(engine));
    return loads.get(engine)!;
  };
  const cands = listActiveAgents(db).map((agent) => {
    const role = agent.role_id !== undefined ? roles.get(agent.role_id) : undefined;
    // модель каталога: того же движка (или поставщика), иначе любая с этим id — как подписи рейтинга
    const same = models.filter((m) => m.model_id === agent.model);
    const model = agent.model
      ? (same.find((m) => m.engine === agent.engine || m.provider === engineProvider(agent.engine)) ?? same[0])
      : undefined;
    const c: PickCandidate = { agent, installed: installed(agent.engine) };
    let until = limitUntil(agent.engine, agent.model ?? undefined);
    // сбойный движок или пара движок/модель: до конца пометки не берётся (позднейший из сроков)
    for (const f of faults) {
      if (f.engine === agent.engine && (f.model === undefined || f.model === (agent.model ?? undefined)) && (!until || f.until > until)) until = f.until;
    }
    // модель есть в каталоге, но не у движка агента: пропуск без записи в базу
    if (agent.model && same.length > 0 && !engineHasModel(models, agent.engine, agent.model)) {
      const far = nowSecond(new Date(Date.now() + 6 * 3600_000));
      if (!until || far > until) until = far;
    }
    if (until) c.limit_until = until;
    // только true: у надёжных поля нет, как у прочих необязательных сведений
    if (isUnreliable(reliability, agent.engine, agent.model)) c.unreliable = true;
    // у модели может быть свой лимит (Fable): ключ — движок и модель
    const planKey = `${agent.engine}/${agent.model ?? ""}`;
    const plan = plans.has(planKey) ? plans.get(planKey) : planPct(agent.engine, agent.model ?? undefined);
    plans.set(planKey, plan);
    if (plan !== undefined) c.plan_pct = plan;
    const acc = account(agent.engine, agent.model ?? undefined);
    if (acc) c.account_id = acc;
    const share = loadOf(agent.engine);
    if (share > 0) c.load = share;
    if (role) {
      c.role_key = role.key;
      c.role_title = role.title;
    }
    if (model) {
      c.tier = model.tier ?? null;
      if (model.name) c.model_name = model.name;
    }
    return c;
  });
  return markFailRule(db, cands);
}

/** Сколько выбор агента живёт в памяти процесса, пока его запуск не записан в runs. */
export const PICK_MEMORY_MS = 15 * 60_000;

/** Выбор агента, сделанный этим процессом: запуск (строка runs) пишется позже, после подготовки рабочей копии. */
export interface PickMemo {
  agent_id: number;
  /** Сложность задачи — как в истории: без сложности — normal. */
  complexity: Complexity;
  project_id: number;
  task_id: string;
  /** Время выбора в формате runs.started (nowSecond). */
  at: string;
  /** Время выбора, мс — для срока в памяти. */
  ms: number;
}

type PickRole = "worker" | "reviewer";
/** Память выборов — своя у каждой базы: тесты на разных базах не видят чужих выборов. */
const pickMemory = new WeakMap<DatabaseSync, Record<PickRole, PickMemo[]>>();

function memoOf(db: DatabaseSync): Record<PickRole, PickMemo[]> {
  let m = pickMemory.get(db);
  if (!m) {
    m = { worker: [], reviewer: [] };
    pickMemory.set(db, m);
  }
  return m;
}

/** Выборы роли запуска из памяти процесса (ещё без записи запуска или недавние). */
export function pickMemos(db: DatabaseSync, role: PickRole): readonly PickMemo[] {
  return memoOf(db)[role];
}

/**
 * Запомнить выбор агента сразу при выборе (синхронно, до любого await): соседний исполнитель, выбирающий в ту же
 * секунду, увидит его в pickHistory ещё до записи запуска.
 */
export function rememberPick(
  db: DatabaseSync,
  role: PickRole,
  pick: { agent_id: number; complexity?: Complexity | null; project_id: number; task_id: string },
  now = new Date(),
): void {
  memoOf(db)[role].push({
    agent_id: pick.agent_id,
    complexity: pick.complexity ?? "normal",
    project_id: pick.project_id,
    task_id: pick.task_id,
    at: nowSecond(now),
    ms: now.getTime(),
  });
}

/**
 * Запуски агентов роли запуска `role` за PICK_WINDOW_DAYS дней (по всем проектам), со сложностью задачи, в порядке
 * начала — по нему выбор видит, чья очередь. Вместе с ними — выборы из памяти (rememberPick), чей запуск ещё не
 * записан: на месте времени выбора, внутри секунды — после запусков и в порядке выбора. Выбор, чей запуск уже есть
 * (тот же агент, проект и задача, начат не раньше выбора), и выбор старше PICK_MEMORY_MS из памяти уходят.
 */
export function pickHistory(db: DatabaseSync, role: PickRole, now = new Date()): PickInput["history"] {
  const since = nowSecond(new Date(now.getTime() - PICK_WINDOW_DAYS * 86_400_000));
  const rows = db
    .prepare(
      `SELECT r.agent_id AS agent_id, COALESCE(t.complexity, 'normal') AS complexity,
              r.project_id AS project_id, r.task_id AS task_id, r.started AS started
         FROM runs r JOIN tasks t ON t.project_id = r.project_id AND t.id = r.task_id
        WHERE r.agent_id IS NOT NULL AND r.role = ? AND r.started >= ?
        ORDER BY r.started, r.id`,
    )
    .all(role, since) as { agent_id: number; complexity: Complexity; project_id: number; task_id: string; started: string }[];
  const mem = memoOf(db);
  const launched = (m: PickMemo): boolean =>
    rows.some((r) => r.agent_id === m.agent_id && r.project_id === m.project_id && r.task_id === m.task_id && r.started >= m.at);
  const live = mem[role].filter((m) => now.getTime() - m.ms <= PICK_MEMORY_MS && !launched(m));
  mem[role] = live;
  const merged = [
    ...rows.map((r, n) => ({ at: r.started, n, agent_id: r.agent_id, complexity: r.complexity })),
    ...live.map((m, n) => ({ at: m.at, n: rows.length + n, agent_id: m.agent_id, complexity: m.complexity })),
  ].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.n - b.n));
  return merged.map((h) => ({ agent_id: h.agent_id, complexity: h.complexity }));
}

/**
 * Загрузка движка для выбора агента, 0..1: занятые сессии из предела engine_concurrency (без `own` — сессий, уже
 * занятых под эту задачу) или самая загруженная доля окна лимита по последнему снимку (ещё не сброшенного окна) —
 * что больше. Нет предела и снимков — 0.
 */
export function engineLoadShare(db: DatabaseSync, engine: string, own = 0, now = nowSecond()): number {
  const max = getEngineConcurrency(db, engine);
  const sessions = max === undefined ? 0 : Math.max(0, engineSessions(engine) - own) / max;
  return Math.min(1, Math.max(sessions, engineLimitShare(db, engine, now)));
}

/**
 * Установлен ли движок: есть в сервисе и probe не сказал «нет» (без probe — установлен).
 * Ответ probe запоминается в `cache` — на время жизни исполнителя.
 */
export async function engineInstalled(
  engines: Record<string, EngineAdapter>,
  engine: string,
  cache: Map<string, boolean>,
): Promise<boolean> {
  const known = cache.get(engine);
  if (known !== undefined) return known;
  const adapter = Object.hasOwn(engines, engine) ? engines[engine] : undefined;
  let ok = adapter !== undefined;
  if (adapter?.probe) {
    try {
      ok = (await adapter.probe()).installed;
    } catch {
      ok = false;
    }
  }
  cache.set(engine, ok);
  return ok;
}

// --- повтор на другом движке

/** Заметка журнала о повторе: по её началу видно, что повтор уже был. */
export const RETRY_NOTE_PREFIX = "повтор на ";

/**
 * Движки-кандидаты для повтора: сначала движки агентов-исполнителей (в порядке id), затем остальные движки сервиса;
 * без повторов, без движка `current` и только те, что есть в сервисе.
 */
export function retryEngineOrder(current: string, engines: string[], candidates: PickCandidate[]): string[] {
  const fromAgents = candidates
    .filter((c) => c.agent.role === "worker")
    .sort((a, b) => a.agent.id - b.agent.id)
    .map((c) => c.agent.engine);
  return [...new Set([...fromAgents, ...engines])].filter((e) => e !== current && engines.includes(e));
}

/** Есть ли модель `modelId` у движка `engine` в каталоге моделей (по движку или по поставщику движка). */
export function engineHasModel(models: { model_id: string; engine?: string; provider: string }[], engine: string, modelId: string): boolean {
  return models.some((m) => m.model_id === modelId && (m.engine === engine || m.provider === engineProvider(engine)));
}

/** Первый движок из порядка, который `usable` признал годным (установлен, без лимита, отвечает на ping); нет — null. */
export async function firstUsableEngine(order: string[], usable: (engine: string) => Promise<boolean>): Promise<string | null> {
  for (const e of order) {
    if (await usable(e)) return e;
  }
  return null;
}
