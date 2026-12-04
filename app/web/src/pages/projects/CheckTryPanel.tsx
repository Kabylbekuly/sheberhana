import { useEffect } from "react";
import { useMutation } from "@tanstack/react-query";
import { tryCheck } from "../../api.ts";
import { InlineError } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { t } from "@/i18n";

export function CheckTryPanel(props: { path: string; check: string }) {
  const { path, check } = props;
  const run = useMutation({ mutationFn: () => tryCheck({ path, check: check.trim() }) });
  const { reset } = run;

  // результат относится к прежней команде/папке — прячем
  useEffect(() => {
    reset();
  }, [path, check, reset]);

  const why = !check.trim() ? t("Сначала впишите команду check") : !path.startsWith("/") ? t("Нужен абсолютный путь к папке") : "";
  const r = run.data;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2.5">
        <Button type="button" variant="outline" disabled={why !== "" || run.isPending} title={why || undefined} onClick={() => run.mutate()}>
          {run.isPending ? <Spinner /> : null}
          {run.isPending ? t("идёт проверка…") : t("Проверить команду check сейчас")}
        </Button>
        <span className="text-xs text-muted-foreground">{t("ничего не меняет в проекте и базе")}</span>
      </div>
      {why ? <p className="m-0 text-xs text-muted-foreground">{why}</p> : null}
      <InlineError error={run.isError ? run.error : null} />
      {r ? (
        <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3">
          <div>
            <Badge variant={r.ok ? "secondary" : "destructive"}>
              {t("{status} · код {code} · {seconds} с", {
                status: r.timed_out ? t("прервана по времени") : r.ok ? t("прошла") : t("упала"),
                code: r.code ?? "—",
                seconds: r.seconds,
              })}
            </Badge>
          </div>
          <pre className="m-0 max-h-64 overflow-auto rounded-md bg-muted p-2 font-mono text-xs break-all whitespace-pre-wrap">{r.output}</pre>
        </div>
      ) : null}
    </div>
  );
}
