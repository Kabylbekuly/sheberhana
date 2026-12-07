import { useQuery } from "@tanstack/react-query";
import { CheckSlotStatsSchema } from "@sheberhana/shared";
import { ErrorState, LoadingState } from "@/components/app";
import { t } from "@/i18n";
import { request } from "../../api.ts";

export function Checks() {
  const checks = useQuery({
    queryKey: ["checks"],
    queryFn: () => request(CheckSlotStatsSchema, "GET", "/api/checks"),
    refetchInterval: 3000,
  });
  return (
    <section aria-label={t("Очередь проверок")} className="flex flex-col gap-2 text-sm">
      <h3 className="m-0 font-semibold">{t("Проверки на машине")}</h3>
      {checks.isPending ? <LoadingState rows={1} /> : null}
      {checks.error ? <ErrorState error={checks.error} title={t("Не удалось загрузить проверки")} onRetry={() => void checks.refetch()} /> : null}
      {checks.data ? <>
        <p className="m-0">{t("Идёт: {running} · ждёт: {waiting}", { running: checks.data.running, waiting: checks.data.waiting })}</p>
        {checks.data.running === 0 && checks.data.waiting === 0 ? <p className="m-0 text-muted-foreground">{t("Очередь пуста")}</p> : null}
        <p className="m-0 text-muted-foreground">
          {t("Полные: {fr} из {fl}, ждёт {fw} · быстрые: {qr} из {ql}, ждёт {qw}", {
            fr: checks.data.full.running,
            fl: checks.data.full.limit,
            fw: checks.data.full.waiting,
            qr: checks.data.fast.running,
            ql: checks.data.fast.limit,
            qw: checks.data.fast.waiting,
          })}
        </p>
      </> : null}
    </section>
  );
}
