import { useQuery } from "@tanstack/react-query";
import {
  PROCESS_MEMORY_UI_POLL_MS,
  effectiveSnapshotState,
  type ProcessConsumer,
  type ProcessMemorySnapshot,
  type SnapshotState,
} from "@sheberhana/shared";
import { getProcessMemory, processMemoryKeys } from "../../api/process-memory.ts";
import { t } from "@/i18n";

// Память процессов на карточках исполнителей и в сводке машины. Запрос один на всех (общий ключ), опрос идёт,
// пока экран открыт: пока смонтирован хоть один потребитель и вкладка видима. Ошибка запроса ничего не ломает.

/** Общий снимок памяти. Опрос — только пока потребитель на экране; в фоновой вкладке он стоит. */
export function useProcessMemory() {
  return useQuery({
    queryKey: processMemoryKeys.snapshot(),
    queryFn: getProcessMemory,
    refetchInterval: PROCESS_MEMORY_UI_POLL_MS,
    refetchIntervalInBackground: false,
    retry: false,
  });
}

const MB = 2 ** 20;
const GB = 2 ** 30;

/** МБ до гигабайта, дальше ГБ; null — «нет данных», не ноль. */
export function formatBytes(bytes: number | null): string {
  if (bytes === null) return t("нет данных");
  if (bytes < GB) return t("{n} МБ", { n: Math.max(1, Math.round(bytes / MB)) });
  return t("{n} ГБ", { n: (bytes / GB).toFixed(1) });
}

const STATE_TEXT: Record<Exclude<SnapshotState, "fresh">, string> = {
  stale: "замер устарел",
  unavailable: "память недоступна",
  unsupported: "память на этой системе не измеряется",
};

type Notes = { metric: ProcessConsumer["metric"]; partial: boolean; state: SnapshotState };

function notes({ metric, partial, state }: Notes): string[] {
  const out: string[] = [];
  if (state !== "fresh" && Object.hasOwn(STATE_TEXT, state)) out.push(t(STATE_TEXT[state as keyof typeof STATE_TEXT]));
  if (metric === "rss") out.push(t("RSS, не footprint"));
  if (metric === "mixed") out.push(t("смешанный замер"));
  if (partial) out.push(t("измерено частично"));
  return out;
}

/** Состояние снимка в данный момент; нет данных и ошибка запроса — unavailable. */
export function snapshotState(data: ProcessMemorySnapshot | undefined): SnapshotState {
  return data ? effectiveSnapshotState(data, Date.now()) : "unavailable";
}

/** Значение памяти с пометками: не ноль без данных, RSS/смешанный/частичный замер, давность. */
export function MemoryValue({
  label,
  bytes,
  metric,
  partial,
  state,
  testId,
}: {
  label: string;
  bytes: number | null;
  metric: ProcessConsumer["metric"];
  partial: boolean;
  state: SnapshotState;
  testId?: string | undefined;
}) {
  const shown = state === "unavailable" || state === "unsupported" ? null : bytes;
  const extra = notes({ metric, partial, state });
  return (
    <div className="flex gap-1" data-testid={testId}>
      <dt>{label}</dt>
      <dd className="m-0">
        {formatBytes(shown)}
        {extra.length > 0 ? <span className="text-muted-foreground"> ({extra.join(", ")})</span> : null}
      </dd>
    </div>
  );
}

/** Строки памяти карточки исполнителя: группа текущего запуска и, отдельно, связанная проверка. */
export function matchRunnerRows(
  rows: readonly ProcessConsumer[],
  kind: "runner" | "check",
  projectId: number,
  runnerName: string,
  taskId: string | null,
  runId: number | undefined,
): ProcessConsumer[] {
  return rows.filter((r) => {
    if (r.kind !== kind || r.project_id !== projectId || r.runner !== runnerName) return false;
    // задача другая — это не текущий запуск
    if (r.task_id != null && taskId !== null && r.task_id !== taskId) return false;
    if (r.task_id != null && taskId === null) return false;
    // запуск другой или неизвестен — память прошлого запуска не показываем
    if (r.run_id != null && r.run_id !== runId) return false;
    return true;
  });
}

function sumRows(rows: readonly ProcessConsumer[]): { bytes: number | null; partial: boolean; metric: ProcessConsumer["metric"] } {
  let bytes: number | null = null;
  let partial = false;
  const metrics = new Set<ProcessConsumer["metric"]>();
  for (const r of rows) {
    metrics.add(r.metric);
    if (r.partial) partial = true;
    if (r.bytes === null) partial = true;
    else bytes = (bytes ?? 0) + r.bytes;
  }
  return { bytes, partial, metric: metrics.size === 1 ? [...metrics][0]! : "mixed" };
}

/** Память исполнителя и его проверки на карточке; нет снимка или строк — ничего (ошибка не ломает карточку). */
export function RunnerMemory({
  projectId,
  runnerName,
  taskId,
  runId,
}: {
  projectId: number;
  runnerName: string;
  taskId: string | null;
  runId: number | undefined;
}) {
  const q = useProcessMemory();
  const data = q.data;
  if (!data) return null;
  const state = snapshotState(data);
  const own = matchRunnerRows(data.consumers, "runner", projectId, runnerName, taskId, runId);
  const check = matchRunnerRows(data.consumers, "check", projectId, runnerName, taskId, runId);
  if (own.length === 0 && check.length === 0) return null;
  const a = sumRows(own);
  const c = sumRows(check);
  return (
    <>
      {own.length > 0 ? <MemoryValue label={t("Память:")} {...a} state={state} testId="runner-memory" /> : null}
      {check.length > 0 ? <MemoryValue label={t("Память проверки:")} {...c} state={state} testId="check-memory" /> : null}
    </>
  );
}

const EXTERNAL_LIMIT = 5;
const byBytes = (a: ProcessConsumer, b: ProcessConsumer) => (b.bytes ?? -1) - (a.bytes ?? -1);

function Row({ r, state }: { r: ProcessConsumer; state: SnapshotState }) {
  const where = r.kind === "external" ? "" : [r.project_id != null ? `#${r.project_id}` : "", r.runner ?? "", r.task_id ?? ""].filter(Boolean).join(" · ");
  const extra = notes({ metric: r.metric, partial: r.partial, state: "fresh" });
  return (
    <li className="flex min-w-0 flex-wrap gap-x-2 text-xs" data-testid="memory-row">
      <span className="min-w-0 break-all">{r.name}</span>
      {r.pid !== null ? <span className="text-muted-foreground">PID {r.pid}</span> : null}
      {where ? <span className="min-w-0 break-all text-muted-foreground">{where}</span> : null}
      <span className="font-medium">{formatBytes(state === "unavailable" || state === "unsupported" ? null : r.bytes)}</span>
      {extra.length > 0 ? <span className="text-muted-foreground">({extra.join(", ")})</span> : null}
    </li>
  );
}

/** Память в сводке машины: суммы исполнителей и проверок, их группы и крупнейшие чужие процессы. */
export function MachineMemory() {
  const q = useProcessMemory();
  const data = q.data;
  const state = snapshotState(data);
  if (!data) {
    return (
      <p className="m-0 text-sm text-muted-foreground" data-testid="machine-memory">
        {q.isPending ? t("Память процессов: замер идёт") : t("Память процессов недоступна")}
      </p>
    );
  }
  const own = data.consumers.filter((r) => r.kind !== "external").sort(byBytes);
  const external = data.consumers.filter((r) => r.kind === "external").sort(byBytes).slice(0, EXTERNAL_LIMIT);
  const flags = { metric: data.metric, partial: data.partial, state };
  return (
    <div className="flex flex-col gap-2" data-testid="machine-memory">
      <h3 className="m-0 text-sm font-semibold">{t("Память процессов")}</h3>
      <dl className="m-0 flex flex-wrap gap-x-4 gap-y-0.5 text-sm">
        <MemoryValue label={t("Исполнители:")} bytes={data.totals.runners} {...flags} testId="memory-total-runners" />
        <MemoryValue label={t("Проверки:")} bytes={data.totals.checks} {...flags} testId="memory-total-checks" />
      </dl>
      <p className="m-0 text-xs text-muted-foreground">{t("Это сумма по процессам, а не вся занятая память машины.")}</p>
      {own.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0" aria-label={t("Группы Шеберханы")}>
          {own.map((r) => (
            <Row key={`${r.kind}:${r.key}`} r={r} state={state} />
          ))}
        </ul>
      ) : null}
      {external.length > 0 ? (
        <>
          <h4 className="m-0 text-xs font-semibold text-muted-foreground">{t("Крупнейшие чужие процессы")}</h4>
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0" aria-label={t("Чужие процессы")}>
            {external.map((r) => (
              <Row key={`${r.kind}:${r.key}`} r={r} state={state} />
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}
