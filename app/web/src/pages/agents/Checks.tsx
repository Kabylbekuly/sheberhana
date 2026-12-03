import { useQuery } from "@tanstack/react-query";
import { CheckSlotStatsSchema } from "@sheberhana/shared";
import { ErrorState, LoadingState } from "@/components/app";
import { request } from "../../api.ts";

export function Checks() {
  const checks = useQuery({
    queryKey: ["checks"],
    queryFn: () => request(CheckSlotStatsSchema, "GET", "/api/checks"),
    refetchInterval: 3000,
  });
  return (
    <section aria-label="Очередь проверок" className="flex flex-col gap-2 text-sm">
      <h3 className="m-0 font-semibold">Проверки на машине</h3>
      {checks.isPending ? <LoadingState rows={1} /> : null}
      {checks.error ? <ErrorState error={checks.error} title="Не удалось загрузить проверки" onRetry={() => void checks.refetch()} /> : null}
      {checks.data ? <>
        <p className="m-0">Идёт: {checks.data.running} · ждёт: {checks.data.waiting}</p>
        {checks.data.running === 0 && checks.data.waiting === 0 ? <p className="m-0 text-muted-foreground">Очередь пуста</p> : null}
        <p className="m-0 text-muted-foreground">Полные: {checks.data.full.running} из {checks.data.full.limit}, ждёт {checks.data.full.waiting} · быстрые: {checks.data.fast.running} из {checks.data.fast.limit}, ждёт {checks.data.fast.waiting}</p>
      </> : null}
    </section>
  );
}
