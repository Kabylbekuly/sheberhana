import { PROCESS_MEMORY_PERIOD_MS, sumProcessMemory, unavailableProcessMemory } from "@sheberhana/shared";
import type { MemoryMetric, ProcessConsumer, ProcessKind, ProcessMemorySnapshot } from "@sheberhana/shared";
import { DEFAULT_MAX_BUFFER, DEFAULT_TIMEOUT_MS, execFileText, readDarwinFootprints, readPs } from "./darwin.ts";
import type { Exec, PsRow } from "./darwin.ts";
import { listRegistrations, publishSnapshot } from "./runtime.ts";
import type { ProcessRegistration } from "./runtime.ts";

/**
 * Единый сбор памяти процессов машины. Один сбор за раз на весь сервис, независимо от числа карточек.
 * Порядок владения PID: проверки → исполнители → внешние; PID достаётся первому. Footprint — основной показатель,
 * RSS — запасной с меткой. Процессов-чужаков в снимке — не больше EXTERNAL_LIMIT, без аргументов и путей.
 */

export const EXTERNAL_LIMIT = 10;

export interface CollectDeps {
  platform?: string;
  exec?: Exec;
  now?: () => Date;
  registrations?: () => ProcessRegistration[];
  ownPids?: number[];
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Время старта корня по поколению регистрации: защита от переиспользованного PID между сборами. */
  seen?: Map<number, string>;
}

const KIND_ORDER: Record<ProcessKind, number> = { check: 0, runner: 1, external: 2 };

function stamp(d: Date): string {
  return d.toISOString().replace("T", " ").slice(0, 19);
}

function metricOf(kinds: Set<"footprint" | "rss">): MemoryMetric {
  if (kinds.size === 0) return "mixed";
  if (kinds.size > 1) return "mixed";
  return kinds.has("footprint") ? "footprint" : "rss";
}

/** Один замер. Бросает при сбое ps; сбой top — деградация на RSS. */
export async function collectProcessMemory(deps: CollectDeps = {}): Promise<ProcessMemorySnapshot> {
  const platform = deps.platform ?? process.platform;
  const now = deps.now ?? (() => new Date());
  if (platform !== "darwin") return { ...unavailableProcessMemory(), state: "unsupported" };
  const exec = deps.exec ?? execFileText;
  const opts = { timeoutMs: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS, maxBuffer: DEFAULT_MAX_BUFFER, signal: deps.signal };
  const listRegs = deps.registrations ?? listRegistrations;
  const own = new Set(deps.ownPids ?? [process.pid]);
  const seen = deps.seen ?? new Map<number, string>();

  const regsBefore = listRegs();
  const ps1 = await readPs(exec, opts);
  let foot: Map<number, number> | null = null;
  try {
    foot = await readDarwinFootprints(exec, opts);
  } catch {
    if (deps.signal?.aborted) throw new Error("aborted");
    foot = null; // top недоступен или не уложился во время: считаем по RSS
  }
  const ps2 = await readPs(exec, opts);
  const sampledAt = stamp(now());

  // процесс принимается, только если за время замера pid не перешёл другому процессу
  const second = new Map(ps2.map((r) => [r.pid, r]));
  const stable = new Map<number, PsRow>();
  for (const r of ps1) {
    const r2 = second.get(r.pid);
    if (r2 && r2.start === r.start) stable.set(r.pid, r);
  }
  const children = new Map<number, number[]>();
  for (const r of stable.values()) {
    const list = children.get(r.ppid) ?? [];
    list.push(r.pid);
    children.set(r.ppid, list);
  }

  // регистрации, изменившиеся за время замера (заменены или сняты), в снимок не попадают
  const nowGen = new Map(listRegs().map((r) => [r.rootPid, r.generation]));
  const regs = regsBefore.filter((r) => nowGen.get(r.rootPid) === r.generation);
  const gens = new Set(regs.map((r) => r.generation));
  for (const g of [...seen.keys()]) if (!gens.has(g)) seen.delete(g);

  const claimed = new Set<number>();
  const consumers: ProcessConsumer[] = [];
  const sorted = [...regs].sort((a, b) => KIND_ORDER[a.owner.kind] - KIND_ORDER[b.owner.kind] || a.generation - b.generation);

  const measure = (pids: number[]) => {
    let sum = 0;
    let missing = false;
    const kinds = new Set<"footprint" | "rss">();
    for (const pid of pids) {
      const fp = foot?.get(pid);
      if (fp !== undefined) {
        sum += fp;
        kinds.add("footprint");
      } else if (stable.get(pid)) {
        sum += stable.get(pid)!.rssBytes;
        kinds.add("rss");
      } else missing = true;
    }
    return { sum, missing, kinds };
  };

  for (const reg of sorted) {
    const root = stable.get(reg.rootPid);
    const prev = seen.get(reg.generation);
    const reused = root !== undefined && prev !== undefined && prev !== root.start;
    const base = {
      kind: reg.owner.kind,
      key: reg.owner.key,
      project_id: reg.owner.project_id ?? null,
      runner: reg.owner.runner ?? null,
      run_id: reg.owner.run_id ?? null,
      task_id: reg.owner.task_id ?? null,
      name: reg.owner.name,
      pid: reg.rootPid,
      sampled_at: sampledAt,
    };
    if (!root || reused) {
      // корень исчез, отказал или его pid занят другим процессом — данных нет, а не ноль
      consumers.push({ ...base, bytes: null, metric: "mixed", partial: true });
      continue;
    }
    seen.set(reg.generation, root.start);
    const members = new Set<number>();
    const stack = [root.pid];
    while (stack.length) {
      const pid = stack.pop()!;
      if (members.has(pid)) continue;
      members.add(pid);
      for (const c of children.get(pid) ?? []) stack.push(c);
    }
    if (root.pgid === root.pid) for (const r of stable.values()) if (r.pgid === root.pgid) members.add(r.pid);
    const mine = [...members].filter((pid) => !claimed.has(pid) && !own.has(pid));
    for (const pid of mine) claimed.add(pid);
    const m = measure(mine);
    consumers.push({ ...base, bytes: m.kinds.size ? m.sum : null, metric: metricOf(m.kinds), partial: m.missing || m.kinds.size === 0 });
  }

  const ext: ProcessConsumer[] = [];
  for (const r of stable.values()) {
    if (claimed.has(r.pid) || own.has(r.pid)) continue;
    const m = measure([r.pid]);
    if (!m.kinds.size) continue;
    ext.push({
      kind: "external",
      key: `external:${r.pid}:${r.start}`,
      name: r.name,
      pid: r.pid,
      bytes: m.sum,
      metric: metricOf(m.kinds),
      sampled_at: sampledAt,
      partial: false,
    });
  }
  ext.sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0));
  consumers.push(...ext.slice(0, EXTERNAL_LIMIT));

  consumers.sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1));
  const kinds = new Set<"footprint" | "rss">();
  for (const c of consumers) if (c.bytes !== null && c.metric !== "mixed") kinds.add(c.metric);
  const anyMixed = consumers.some((c) => c.bytes !== null && c.metric === "mixed");
  return {
    state: "fresh",
    sampled_at: sampledAt,
    metric: anyMixed ? "mixed" : metricOf(kinds),
    partial: consumers.some((c) => c.partial) || foot === null,
    totals: sumProcessMemory(consumers),
    consumers,
  };
}

export interface CollectorOptions extends CollectDeps {
  periodMs?: number;
  publish?: (s: ProcessMemorySnapshot) => void;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
}

export interface Collector {
  /** Запустить сбор сейчас; если сбор идёт — вернуть его же. */
  runNow(): Promise<void>;
  stop(): void;
}

let active: Collector | null = null;

/**
 * Периодический сбор. Один на процесс сервиса: повторный запуск при живом сборщике возвращает прежний.
 * Сбой сбора оставляет прежний снимок (он со временем становится stale); следующий тик пробует снова.
 */
/** Только для тестов. */
export function resetCollector(): void {
  active?.stop();
  active = null;
}

export function startCollector(opts: CollectorOptions = {}): Collector {
  if (active) return active;
  const publish = opts.publish ?? publishSnapshot;
  const seen = opts.seen ?? new Map<number, string>();
  const ac = new AbortController();
  let inflight: Promise<void> | null = null;
  let stopped = false;

  const runNow = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (inflight) return inflight;
    inflight = collectProcessMemory({ ...opts, seen, signal: ac.signal })
      .then((snap) => {
        if (!stopped) publish(snap);
      })
      .catch(() => {
        // ps упал или остановка: снимок остаётся прежним (со временем станет stale), следующий тик пробует снова
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };

  const timer = (opts.setInterval ?? setInterval)(() => void runNow(), opts.periodMs ?? PROCESS_MEMORY_PERIOD_MS);
  (timer as { unref?: () => void }).unref?.();
  const self: Collector = {
    runNow,
    stop() {
      if (stopped) return;
      stopped = true;
      ac.abort();
      (opts.clearInterval ?? clearInterval)(timer);
      if (active === self) active = null;
    },
  };
  active = self;
  return self;
}
