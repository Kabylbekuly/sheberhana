import type { DatabaseSync } from "node:sqlite";
import { connectionAllowed } from "@sheberhana/shared";
import type { FallbackLink, Model, Task } from "@sheberhana/shared";
import { listModels } from "../db/agents.ts";
import { engineFaulty } from "../db/engine-faults.ts";
import { effectiveFallback, getFallback, getProjectFallback, getReliabilitySettings } from "../db/fallback.ts";
import { getTask, getTaskDetail, updateTask } from "../db/tasks.ts";
import { pingEngine } from "../engines/ping.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { git } from "../git/exec.ts";
import { engineReliability, isUnreliable } from "../routing/reliability.ts";
import { RETRY_NOTE_PREFIX, engineHasModel, engineInstalled, pickCandidates, retryEngineOrder } from "./pick-agent.ts";
import { dropFailingLinks } from "./pick-fail-rule.ts";
import { deferForLimit } from "./worker-claim.ts";
import type { EngineRun } from "./worker-claim.ts";
import type { WorkerCtx } from "./worker-context.ts";

// Запасная цепочка движков: после сбоя старта или выхода без закрытия задача идёт по звеньям цепочки —
// на каждом звене `retries` попыток, потом следующее годное звено; цепочка исчерпана — пауза.
// Позиция и попытка читаются из журнала задачи: последняя заметка «повтор на …» после последнего «снята с hold».

/** Действующая цепочка проекта: звенья (только движки сервиса) и число попыток на звене. */
export interface FallbackLinks {
  links: FallbackLink[];
  retries: number;
}

function resolveFallback(
  db: DatabaseSync,
  pid: number,
  engines: Record<string, Pick<EngineAdapter, "paid">>,
  current: string,
): FallbackLinks & { configured: boolean } {
  const isPaid = (name: string) => Object.hasOwn(engines, name) && engines[name]?.paid === true;
  const freeNames = Object.keys(engines).filter((e) => !isPaid(e));
  const { chain } = effectiveFallback(getFallback(db), getProjectFallback(db, pid));
  const configured = chain.links.length > 0;
  const base: FallbackLink[] = configured
    ? chain.links
    : [current, ...retryEngineOrder(current, freeNames, pickCandidates(db, () => true))]
        .filter((e) => !isPaid(e))
        .map((engine) => ({ engine }));
  // пара, отключённая правилом сбоев, в цепочку не входит, пока есть другие звенья
  const links = dropFailingLinks(db, base.filter((l) => Object.hasOwn(engines, l.engine)));
  if (links.length > 0) {
    const rel = engineReliability(db, getReliabilitySettings(db));
    if (isUnreliable(rel, links[0]!.engine, links[0]!.model)) {
      const i = links.findIndex((l) => !isUnreliable(rel, l.engine, l.model));
      if (i > 0) links.unshift(...links.splice(i, 1));
    }
  }
  return { links, retries: chain.retries, configured };
}

/**
 * Звенья действующей цепочки проекта pid. Цепочка не настроена — `[current] + retryEngineOrder(...)` без моделей,
 * пропуская платные движки (`paid: true`); в явно настроенной цепочке платные звенья остаются.
 * Звенья с движком, которого нет в сервисе, пропускаются; ненадёжное звено не стоит первым — первым ставится
 * первое надёжное, порядок остальных сохраняется. Звенья пар, отключённых правилом сбоев (pick-fail-rule.ts),
 * пропускаются, пока в цепочке есть другие.
 */
export function fallbackLinks(
  db: DatabaseSync,
  pid: number,
  engines: Record<string, Pick<EngineAdapter, "paid">>,
  current: string,
): FallbackLinks {
  const { links, retries } = resolveFallback(db, pid, engines, current);
  return { links, retries };
}

/** Индекс звена запуска: движок совпал и модель совпала (если в звене она задана); нет — -1. */
export function linkIndex(links: FallbackLink[], engine: string, model?: string | null): number {
  const exact = links.findIndex((l) => l.engine === engine && l.model !== undefined && l.model === model);
  if (exact >= 0) return exact;
  return links.findIndex((l) => l.engine === engine && l.model === undefined);
}

const CHAIN_NOTE_RE = /^повтор на (\S+?)(?: (\S+))? \(запасная цепочка: звено \d+ из \d+, попытка (\d+) из \d+\)/;
const OLD_NOTE_RE = /^повтор на (\S+?):/;

/** Заметки повтора после последнего «снята с hold» (снятие паузы владельцем начинает цепочку заново). */
function chainNotes(texts: string[]): string[] {
  const unhold = texts.findLastIndex((t) => t.startsWith("снята с hold"));
  return texts.slice(unhold + 1).filter((t) => t.startsWith(RETRY_NOTE_PREFIX));
}

const ORIGIN_RE =
  /\): (?:прошлый запуск (\S+) вышел|движок (\S+) не запустился|лимит движка (\S+) исчерпан|(\S+) — лимит до)|^повтор на \S+?: (?:прошлый запуск (\S+) вышел|движок (\S+) не запустился)/;

/**
 * Движок, с которого началась цепочка: из причины первой заметки после снятия паузы («прошлый запуск X вышел…»,
 * «движок X не запустился…», «лимит движка X исчерпан…» или «X — лимит до…»); заметок нет — current. Нужен, чтобы
 * цепочка по умолчанию не перестраивалась от движка повтора.
 */
export function chainOrigin(texts: string[], current: string): string {
  const first = chainNotes(texts)[0];
  const m = first === undefined ? null : ORIGIN_RE.exec(first);
  return m ? (m.slice(1).find((x) => x !== undefined) ?? current) : current;
}

/** Настроена ли запасная цепочка проекта (общая или своя): действующие звенья не пусты. */
export function fallbackConfigured(db: DatabaseSync, pid: number): boolean {
  return effectiveFallback(getFallback(db), getProjectFallback(db, pid)).chain.links.length > 0;
}

function parseChainNote(note: string): { engine: string; model?: string; attempt: number } | null {
  const m = CHAIN_NOTE_RE.exec(note);
  if (m) return { engine: m[1]!, ...(m[2] ? { model: m[2] } : {}), attempt: Number(m[3]) };
  // заметка до запасной цепочки («повтор на X: …») — одна попытка на звене X
  const old = OLD_NOTE_RE.exec(note);
  return old ? { engine: old[1]!, attempt: 1 } : null;
}

/** Последняя заметка повтора после последнего «снята с hold»: движок, модель звена и номер попытки. */
export function lastChainStep(texts: string[]): { engine: string; model?: string; attempt: number } | null {
  const note = chainNotes(texts).at(-1);
  return note === undefined ? null : parseChainNote(note);
}

/** Движки, уже пройденные после последнего снятия паузы: стартовый, текущий и цели заметок «повтор на …». */
function triedEngines(texts: string[], origin: string, current: string): Set<string> {
  const out = new Set<string>([origin, current]);
  for (const note of chainNotes(texts)) {
    const step = parseChainNote(note);
    if (step) out.add(step.engine);
  }
  return out;
}

/** Текст заметки перехода по цепочке (префикс «повтор на » — по нему считают повторы). */
export function fallbackNote(link: FallbackLink, k: number, n: number, r: number, retries: number, reason: string): string {
  const model = link.model ? ` ${link.model}` : "";
  return `${RETRY_NOTE_PREFIX}${link.engine}${model} (запасная цепочка: звено ${k} из ${n}, попытка ${r} из ${retries}): ${reason}`;
}

/** Потолок запусков по запасной цепочке (повторов после последнего «снята с hold») — дальше нужна проверка владельца. */
export const MAX_CHAIN_RUNS = 3;

export type FallbackFailure = { kind: "quit" } | { kind: "start"; text: string };

/**
 * Итог шага по цепочке. `moved` — задача отпущена в new на звено из заметки `text`; иначе `text` — почему
 * повтора нет, а `retried` — были ли переходы по цепочке с последнего снятия паузы.
 */
export interface FallbackStep {
  moved: boolean;
  text: string;
  retried: boolean;
}

/** Задача всё ещё у этого исполнителя в ожидаемом статусе (work для исполнителя, review для проверяющего). */
function stillMine(ctx: WorkerCtx, id: string, review = false): Task | undefined {
  const t = getTask(ctx.db, ctx.pid, id);
  if (!t) return undefined;
  return (review ? t.status === "review" && t.reviewer === ctx.name : t.status === "work" && t.owner === ctx.name) ? t : undefined;
}

/**
 * Шаг по запасной цепочке после сбоя запуска te задачи id (вызывать, пока задача у нас в work):
 * попыток на звене меньше `retries` — повтор на том же звене, иначе первое годное следующее звено.
 * Годность — не сбойный (engine_fault.), без активного лимита, движок установлен и отвечает на ping.
 * Если задача уже не наша в work (до или после проверок звеньев) — не трогаем её и возвращаем `moved: false`.
 */
export async function moveAlongFallback(
  ctx: WorkerCtx,
  id: string,
  te: EngineRun,
  wt: string,
  failure: FallbackFailure,
): Promise<FallbackStep> {
  const { db, pid, name, opts } = ctx;
  const task = stillMine(ctx, id);
  if (!task) return { moved: false, text: "задача уже не в работе у этого исполнителя", retried: false };
  const curModel = te.model ?? task.model ?? null;
  const texts = (getTaskDetail(db, pid, id)?.events ?? []).map((e) => e.text);
  const origin = chainOrigin(texts, te.engine);
  const { links, retries, configured } = resolveFallback(db, pid, opts.engines, origin);
  if (chainNotes(texts).length >= MAX_CHAIN_RUNS) {
    return { moved: false, text: `потолок: ${MAX_CHAIN_RUNS} запуска по запасной цепочке — нужна проверка владельца`, retried: true };
  }
  const step = lastChainStep(texts);
  const pos = linkIndex(links, te.engine, curModel);
  const cur = pos >= 0 ? links[pos]! : undefined;
  // попытка, которая только что кончилась: из заметки, если она про это же звено, иначе первая
  const attempt = cur && step && step.engine === cur.engine && step.model === cur.model ? step.attempt : 1;
  // модель звена для проверки сбоя: без модели у звена того же движка задача сохранит текущую модель
  const usable = (l: FallbackLink) => usableEngine(ctx, l.engine, l.model ?? (l.engine === te.engine ? curModel : undefined));
  let next = -1;
  let r = 1;
  // после «не запустился» (нет usage) тот же движок не перезапускаем — сразу следующее звено
  if (failure.kind !== "start" && pos >= 0 && attempt < retries && (await usable(links[pos]!))) {
    next = pos;
    r = attempt + 1;
  } else {
    // в цепочке по умолчанию ненадёжный старт мог сдвинуть надёжные звенья перед текущим — ищем с начала, пропуская пройденные
    const tried = configured ? null : triedEngines(texts, origin, te.engine);
    for (let i = configured ? pos + 1 : 0; i < links.length; i++) {
      const link = links[i]!;
      if (!tried?.has(link.engine) && (await usable(link))) {
        next = i;
        break;
      }
    }
  }
  if (next < 0) return { moved: false, text: "других движков нет (запасная цепочка исчерпана)", retried: step !== null };
  const link = links[next]!;
  let reason: string;
  if (failure.kind === "start") {
    reason = failure.text;
  } else {
    let changed = 0;
    try {
      const g = await git(wt, ["status", "--porcelain"]);
      if (g.code === 0) changed = g.stdout.split("\n").filter((l) => l.trim() !== "").length;
    } catch {
      /* число файлов — справка: без него повтор не отменяем */
    }
    reason = `прошлый запуск ${te.engine} вышел, не закрыв задачу; в рабочей копии ${changed} изменённых файлов — проверь их, доделай и закрой`;
  }
  const why = failure.kind === "start" ? failure.text : `${name} завершился, не закрыв задачу`;
  const text = moveToLink(ctx, id, link, fallbackNote(link, next + 1, links.length, r, retries, reason), why);
  if (text === null) return { moved: false, text: "задача уже не в работе у этого исполнителя", retried: step !== null };
  return { moved: true, text, retried: step !== null };
}

/** Звено годно: движок (или пара с моделью звена) не сбойный, без активного лимита, установлен и отвечает на ping. */
async function usableEngine(ctx: WorkerCtx, e: string, model?: string | null): Promise<boolean> {
  const { opts } = ctx;
  if (ctx.activeHit(e)) return false;
  if (engineFaulty(ctx.db, e, model)) return false;
  if (!(await engineInstalled(opts.engines, e, ctx.probes))) return false;
  try {
    return (await pingEngine(opts.engines[e]!, { timeoutMs: 60_000 })).ok;
  } catch {
    return false;
  }
}

/**
 * Модель modelId годится для движка engine: она этого движка или провайдера, и способ подключения допускает
 * движок в обе стороны (`connectionAllowed`): подписочная — не на claude-api, по ключу API — только на нём.
 */
function modelFitsEngine(models: Model[], engine: string, modelId: string): boolean {
  return models.some(
    (m) =>
      engineHasModel([m], engine, modelId) && connectionAllowed(m.connection, engine, modelId) === null,
  );
}

/**
 * Перевод своей задачи на звено link: перечитывает задачу перед записью (ушла от нас — null без изменений),
 * ставит движок и модель звена, пишет заметку note и делает release (для review — снятие проверяющего) с причиной why.
 * Модель чужого движка или с недопустимым для движка способом подключения (подписочная на claude-api) сбрасывается.
 * Возвращает текст заметки или null, если задача уже не наша.
 */
function moveToLink(ctx: WorkerCtx, id: string, link: FallbackLink, note: string, why: string, review = false): string | null {
  const fresh = stillMine(ctx, id, review);
  if (!fresh) return null;
  const { db, board, pid } = ctx;
  const taskModel = fresh.model;
  const dropModel = !link.model && taskModel && !modelFitsEngine(listModels(db), link.engine, taskModel) ? taskModel : null;
  const text = dropModel ? `${note}; модель ${dropModel} не для ${link.engine} — сброшена` : note;
  // движок и модель меняем, пока задача ещё у нас: после release другой исполнитель не возьмёт её со старыми
  board.update(pid, id, link.model ? { engine: link.engine, model: link.model } : { engine: link.engine });
  if (dropModel) updateTask(db, pid, id, { model: null as unknown as string });
  board.note(pid, id, "sheber", text);
  const reason = `${why} — повтор на ${link.engine}`;
  if (review) {
    board.reap(pid, (agent, t) => t.id === id && t.status === "review" && agent === ctx.name ? reason : null);
  } else {
    board.release(pid, id, reason);
  }
  return text;
}

/**
 * Лимит движка te.engine у задачи id (до запуска или по его итогам): задача сразу уходит в new на первое годное звено
 * запасной цепочки после текущего (движок звена — не te.engine и без лимита). Лимит — не сбой: попытку звена не
 * тратит, на новом звене — попытка 1. Если задача уже не наша (стала done/review/hold или ушла другому исполнителю —
 * до или во время проверки звеньев) — ничего не меняем и возвращаем false. Если задача наша, а годного звена нет —
 * `deferForLimit`: задача ждёт конца лимита. Для review вызывается только при настроенной цепочке: сохраняет review,
 * снимает проверяющего; при исчерпании пишет причину, освобождение и остановку выполняет afterReview.
 * Возвращает, ушла ли задача по цепочке.
 */
export async function moveOnLimit(ctx: WorkerCtx, id: string, te: EngineRun, why: string, review = false): Promise<boolean> {
  const { db, pid, opts } = ctx;
  const task = stillMine(ctx, id, review);
  if (!task) return false;
  const texts = (getTaskDetail(db, pid, id)?.events ?? []).map((e) => e.text);
  const origin = chainOrigin(texts, te.engine);
  const { links, retries, configured } = resolveFallback(db, pid, opts.engines, origin);
  const pos = linkIndex(links, te.engine, te.model ?? task.model ?? null);
  const tried = configured ? null : triedEngines(texts, origin, te.engine);
  for (let i = configured ? pos + 1 : 0; i < links.length; i++) {
    const link = links[i]!;
    if (link.engine === te.engine || tried?.has(link.engine) || !(await usableEngine(ctx, link.engine, link.model))) continue;
    const text = moveToLink(ctx, id, link, fallbackNote(link, i + 1, links.length, 1, retries, why), why, review);
    if (text === null) return false;
    opts.log(`${id} → ${review ? "review" : "new"} (${text})`);
    return true;
  }
  if (!stillMine(ctx, id, review)) return false;
  if (review) {
    ctx.board.note(pid, id, "sheber", "повтор проверки невозможен: запасная цепочка исчерпана — нет доступного следующего звена");
  } else {
    deferForLimit(ctx, id, te.engine, why);
  }
  return false;
}
