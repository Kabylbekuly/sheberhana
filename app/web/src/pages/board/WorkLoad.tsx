import type { CheckSlotStats, EngineLoad, MemoryLoad, ProjectLoad } from "@sheberhana/shared";
import { t } from "@/i18n";

/** Как часто перечитывать причины ожидания и загрузку машины, мс. */
export const LOAD_POLL_MS = 15_000;

/** «исполнителей 4 из 10»: живые исполнители проекта и предел проекта (`max_runners`) — числа сервиса. */
export function runnersText(r: ProjectLoad["runners"]): string {
  return t("исполнителей {live} из {max}", { live: r.live, max: r.max });
}

/** «память свободно 6.2 ГБ»: доступная память машины сейчас. */
export function memoryText(m: MemoryLoad): string {
  return t("память свободно {gb} ГБ", { gb: (m.available_bytes / 1024 ** 3).toFixed(1) });
}

/** «проверок 2 из 2 (ждут 1)»: полные проверки на машине — они и держат слоты. */
export function checksText(c: CheckSlotStats): string {
  const base = t("проверок {running} из {limit}", { running: c.full.running, limit: c.full.limit });
  return c.full.waiting > 0 ? `${base} ${t("(ждут {n})", { n: c.full.waiting })}` : base;
}

/** «claude 6 из 6»: занятость сессий движков с пределом; движки без предела не показываются. */
export function enginesText(engines: EngineLoad[]): string[] {
  return engines.filter((e) => e.limit !== undefined).map((e) => t("{engine} {busy} из {limit}", { engine: e.engine, busy: e.busy, limit: e.limit! }));
}

/** Части строки загрузки по порядку: исполнители, память, проверки, движки. */
export function loadParts(load: ProjectLoad): string[] {
  return [runnersText(load.runners), ...(load.memory ? [memoryText(load.memory)] : []), checksText(load.checks), ...enginesText(load.engines)];
}

const LINE = "m-0 px-3 pb-1.5 text-[11px] text-muted-foreground";

/**
 * Строка загрузки над колонкой «В работе»: исполнители из предела проекта, свободная память, проверки и очередь,
 * занятость движков, и — если сервис сейчас не пускает нового исполнителя — причина его словами (память, процессор).
 * Всё — из `GET /api/projects/:pid/waiting`; сайт ничего не вычисляет.
 */
export function WorkLoad({ load, pending, error }: { load: ProjectLoad | undefined; pending: boolean; error: boolean }) {
  if (!load) {
    if (pending) return <p data-part="work-load" className={LINE}>{t("загрузка машины…")}</p>;
    if (error) return <p data-part="work-load" className={LINE}>{t("загрузка машины недоступна")}</p>;
    return null;
  }
  const why = load.admit?.text;
  return (
    <div data-part="work-load" className="flex min-w-0 flex-col gap-0.5 px-3 pb-1.5 text-[11px] text-muted-foreground tabular-nums">
      <p className="m-0 [overflow-wrap:anywhere]">{loadParts(load).join(" · ")}</p>
      {why ? (
        <p data-part="work-load-why" title={why} className="m-0 text-warning [overflow-wrap:anywhere]">
          {t("новый исполнитель не стартует: {why}", { why })}
        </p>
      ) : null}
    </div>
  );
}
