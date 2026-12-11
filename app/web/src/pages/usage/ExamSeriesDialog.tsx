import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { EXAM_DEFAULT_BUDGET_USD, EXAM_SIZE_MAX, EXAM_SIZE_MIN, engineProvider } from "@sheberhana/shared";
import type { ExamSeries, ExamSeriesStatus } from "@sheberhana/shared";
import { listEngines } from "../../api/engines.ts";
import { listModels } from "../../api/models.ts";
import { t } from "@/i18n";
import { ErrorState, InlineError, LoadingState } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { listExamSeries, startExamSeries, stopExamSeries } from "./exam-series-api.ts";

const MAX_MODELS = 6;
const usd = (v: number) => `$${v.toFixed(2)}`;

const STATUS_LABEL: Record<ExamSeriesStatus, string> = {
  running: t("идёт"),
  finished: t("закончена"),
  stopped: t("остановлена"),
  failed: t("сбой"),
};

const pairKey = (engine: string, model: string) => JSON.stringify([engine, model]);

/** Последняя серия проекта: статус, причина остановки, расход и «Остановить»; пока running — опрос раз в 3 с. */
export function ExamSeriesProgress({ project }: { project: number }) {
  const client = useQueryClient();
  const series = useQuery({
    queryKey: ["exam-series", project],
    queryFn: () => listExamSeries(project),
    refetchInterval: (q) => (q.state.data?.some((s) => s.status === "running") ? 3000 : false),
  });
  const stop = useMutation({
    mutationFn: async (id: number) => stopExamSeries(id),
    onSettled: () => client.invalidateQueries({ queryKey: ["exam-series", project] }),
  });
  if (series.isPending) return <LoadingState rows={1} />;
  if (series.error) {
    return <ErrorState error={series.error} title={t("Не удалось загрузить серии экзаменов")} onRetry={() => void series.refetch()} />;
  }
  const last: ExamSeries | undefined = [...series.data].sort((a, b) => b.id - a.id)[0];
  if (!last) return <p className="m-0 text-sm text-muted-foreground">{t("Серий экзаменов пока не было.")}</p>;
  return (
    <div role="status" aria-label={t("Последняя серия")} className="flex flex-col gap-1 rounded-md border border-border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-medium">
          {t("Серия")} #{last.id}: {STATUS_LABEL[last.status]}
        </span>
        <span className="tabular-nums text-muted-foreground">
          {t("Расход")} {usd(last.cost_usd)} {t("из")} {usd(last.budget_usd)}
        </span>
        {last.status === "running" ? (
          <Button type="button" size="sm" variant="outline" disabled={stop.isPending} onClick={() => stop.mutate(last.id)}>
            {t("Остановить")}
          </Button>
        ) : null}
      </div>
      {last.reason ? <span className="text-muted-foreground">{last.reason}</span> : null}
      {stop.error ? <InlineError error={stop.error} title={t("Не удалось остановить серию")} /> : null}
    </div>
  );
}

/** Диалог «Серия экзаменов»: модели (1–6), виды работы, число задач, общий бюджет; ниже — ход последней серии. */
export function ExamSeriesDialog({
  project,
  areas,
  open,
  onOpenChange,
}: {
  project: number;
  areas: readonly string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const client = useQueryClient();
  const engines = useQuery({ queryKey: ["engines"], queryFn: listEngines, enabled: open });
  const models = useQuery({ queryKey: ["models"], queryFn: listModels, enabled: open });
  const [picked, setPicked] = useState<string[]>([]);
  const [pickedAreas, setPickedAreas] = useState<string[]>([]);
  const [size, setSize] = useState(String(EXAM_SIZE_MIN));
  const [budget, setBudget] = useState(String(EXAM_DEFAULT_BUDGET_USD));
  const [formError, setFormError] = useState<string | null>(null);

  const start = useMutation({
    mutationFn: async () => {
      const chosen = picked.map((k) => JSON.parse(k) as [string, string]);
      return startExamSeries(project, {
        models: chosen.map(([engine, model]) => ({ engine, model })),
        ...(pickedAreas.length > 0 ? { areas: pickedAreas } : {}),
        size: Number(size.trim()),
        budget_usd: Number(budget.trim().replace(",", ".")),
      });
    },
    onSettled: () => client.invalidateQueries({ queryKey: ["exam-series", project] }),
  });

  const options = (engines.data ?? [])
    .filter((e) => e.installed)
    .flatMap((e) =>
      (models.data ?? [])
        .filter((m) => m.provider === engineProvider(e.name))
        .map((m) => ({ key: pairKey(e.name, m.model_id), label: `${e.name} · ${m.name ?? m.model_id}` })),
    );

  const toggle = (list: string[], set: (v: string[]) => void, v: string) =>
    set(list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  function submit(e: FormEvent) {
    e.preventDefault();
    const sizeNum = Number(size.trim());
    const budgetNum = Number(budget.trim().replace(",", "."));
    if (picked.length < 1 || picked.length > MAX_MODELS) return setFormError(t("Выберите от 1 до 6 моделей"));
    if (size.trim() === "" || !Number.isInteger(sizeNum) || sizeNum < EXAM_SIZE_MIN || sizeNum > EXAM_SIZE_MAX) {
      return setFormError(t("Задач на экзамен: целое число от {min} до {max}", { min: EXAM_SIZE_MIN, max: EXAM_SIZE_MAX }));
    }
    if (budget.trim() === "" || !Number.isFinite(budgetNum) || budgetNum <= 0 || budgetNum > 1000) {
      return setFormError(t("Сумма больше 0 и не больше 1000"));
    }
    setFormError(null);
    start.mutate();
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("Серия экзаменов")}</DialogTitle>
          <DialogDescription>{t("Каждая выбранная модель сдаёт экзамен по каждому виду работы в пределах общего бюджета.")}</DialogDescription>
        </DialogHeader>
        {engines.error || models.error ? (
          <ErrorState error={engines.error ?? models.error} title={t("Не удалось загрузить движки и модели:")} />
        ) : !engines.data || !models.data ? (
          <LoadingState rows={3} />
        ) : (
          <form aria-label={t("Серия экзаменов")} noValidate className="m-0 flex flex-col gap-3" onSubmit={submit}>
            <fieldset className="m-0 flex flex-col gap-1 border-0 p-0">
              <legend className="mb-1 text-sm font-medium">{t("Модели (1–6)")}</legend>
              {options.length === 0 ? <p className="m-0 text-sm text-muted-foreground">{t("Нет установленных движков с моделями")}</p> : null}
              {options.map((o) => (
                <label key={o.key} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={picked.includes(o.key)} onChange={() => toggle(picked, setPicked, o.key)} />
                  {o.label}
                </label>
              ))}
            </fieldset>
            {areas.length > 0 ? (
              <fieldset className="m-0 flex flex-wrap gap-3 border-0 p-0">
                <legend className="mb-1 text-sm font-medium">{t("Виды работы (пусто — все подходящие)")}</legend>
                {areas.map((a) => (
                  <label key={a} className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={pickedAreas.includes(a)} onChange={() => toggle(pickedAreas, setPickedAreas, a)} />
                    {a}
                  </label>
                ))}
              </fieldset>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-sm">
                {t("Задач на экзамен")}
                <Input inputMode="numeric" value={size} onChange={(e) => setSize(e.target.value)} />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                {t("Общий бюджет, $")}
                <Input inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} />
              </label>
            </div>
            {formError ? <p role="alert" className="m-0 text-sm text-destructive">{formError}</p> : null}
            {start.error ? <InlineError error={start.error} title={t("Не удалось запустить серию")} /> : null}
            <div>
              <Button type="submit" disabled={start.isPending}>
                {t("Запустить серию")}
              </Button>
            </div>
          </form>
        )}
        <ExamSeriesProgress project={project} />
      </DialogContent>
    </Dialog>
  );
}
