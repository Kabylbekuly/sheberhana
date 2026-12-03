import { useEffect } from "react";
import { useSearchParams } from "react-router";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { Orchestra, OrchestraDetail } from "@sheberhana/shared";
import { getOrchestra, qk } from "../../../api.ts";
import { subscribeEvents } from "../../../events.ts";

/** Номер сборки из `?build=N`; нет или мусор — `undefined` (последняя). */
export function buildParam(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

/** Номер последней сборки оркестра. */
export function lastBuild(detail: OrchestraDetail): number {
  return detail.builds.reduce((m, b) => Math.max(m, b.number), detail.build.number);
}

/** Подменить `orchestra` во всех закэшированных сборках (ответ PATCH, паузы, остановки). */
export function putOrchestra(client: QueryClient, o: Orchestra): void {
  client.setQueriesData<OrchestraDetail>({ queryKey: ["orchestra", o.id] }, (old) =>
    old ? { ...old, orchestra: o } : old,
  );
}

/**
 * Деталь оркестра `id` по сборке из адреса (`?build=N`) и живое «кто пишет»:
 * событие `orchestra.typing` этого оркестра меняет `writing` в кэше той сборки, без перезапроса.
 */
export function useOrchestra(id: number) {
  const [params, setParams] = useSearchParams();
  const build = buildParam(params.get("build"));
  const client = useQueryClient();
  const query = useQuery({
    queryKey: qk.orchestra(id, build),
    queryFn: () => getOrchestra(id, build),
    enabled: id > 0,
  });

  useEffect(() => {
    if (!(id > 0)) return;
    return subscribeEvents((e) => {
      if (e.type !== "orchestra.typing" || e.orchestra_id !== id) return;
      client.setQueriesData<OrchestraDetail>({ queryKey: ["orchestra", id] }, (old) =>
        old && old.build.number === e.build ? { ...old, writing: e.writing } : old,
      );
    });
  }, [client, id]);

  /** Открыть сборку `n`; последняя — без `?build`. */
  const setBuild = (n: number | undefined) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (n === undefined) next.delete("build");
        else next.set("build", String(n));
        return next;
      },
      { replace: false },
    );
  };

  return { query, build, setBuild };
}
