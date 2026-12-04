import { useState } from "react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MergeResult, TaskDetail } from "@sheberhana/shared";
import { getTaskRating, listRuns, merge, qk, rateTask } from "../../api.ts";
import { ConfirmDialog, InlineError, notifyError, notifyOk } from "@/components/app";
import { Button } from "@/components/ui/button";
import { t, tNodes } from "@/i18n";
import { RatingFields, StarsValue } from "../ratings/Stars.tsx";

/** Блок «Оцените работу» на влитой задаче: звёзды владельца, «почему», кто делал, звёзды проверяющего. */
export function TaskRating({ pid, task }: { pid: number; task: TaskDetail }) {
  const client = useQueryClient();
  const ratings = useQuery({ queryKey: qk.taskRating(pid, task.id), queryFn: () => getTaskRating(pid, task.id) });
  const runs = useQuery({ queryKey: qk.runs(pid, task.id), queryFn: () => listRuns(pid, task.id) });
  const [why, setWhy] = useState<string | null>(null);
  /** Раскрыт ли блок по воле пользователя; `null` — как по умолчанию: раскрыт, пока оценки нет. */
  const [opened, setOpened] = useState<boolean | null>(null);

  const owner = ratings.data?.find((r) => r.by_kind === "owner");
  const reviewer = ratings.data?.find((r) => r.by_kind === "reviewer");
  const text = why ?? owner?.text ?? "";

  const rate = useMutation({
    mutationFn: (stars: number) => rateTask(pid, task.id, stars, text.trim() || undefined),
    onSuccess: async (r) => {
      setWhy(null);
      setOpened(true); // только что оценили — блок не схлопывается под рукой
      notifyOk(t("Оценка {stars} из 5 сохранена", { stars: r.stars }));
      await client.invalidateQueries({ queryKey: ["ratings"] });
    },
  });

  const worker = [...(runs.data ?? [])].reverse().find((x) => x.run.role === "worker")?.run;
  const doneBy = worker ? (
    worker.agent_id !== undefined ? (
      <Link key="who" to={`/agents/${worker.agent_id}`}>{worker.agent}</Link>
    ) : (
      <span key="who">{t("{name} (без агента)", { name: worker.model || worker.engine })}</span>
    )
  ) : null;

  // оценка уже стоит — блок свёрнут в одну строку; пока оценки нет (или она не загрузилась с ошибкой) — раскрыт
  const open = opened ?? (ratings.isPending ? false : !owner);

  return (
    <details
      aria-label={t("Оценка работы")}
      data-part="rating"
      className="rounded-lg border border-border"
      open={open}
      onToggle={(e) => setOpened(e.currentTarget.open)}
    >
      <summary className="flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
        <h3 className="m-0 text-sm font-semibold">{owner ? t("Оценка работы") : t("Оцените работу")}</h3>
        {owner ? <StarsValue value={owner.stars} label={t("Ваша оценка")} /> : null}
        {ratings.isPending ? <span className="text-xs text-muted-foreground">{t("загрузка…")}</span> : null}
        <span className="ml-auto text-xs text-muted-foreground">{open ? t("свернуть") : owner ? t("изменить") : t("раскрыть")}</span>
      </summary>
      <div className="flex flex-col gap-3 border-t border-border px-4 py-3">
        {doneBy ? <p className="m-0 text-ui text-muted-foreground">{tNodes("Делал: {who}", { who: doneBy })}</p> : null}
        <RatingFields
          stars={owner?.stars ?? null}
          onStars={(n) => rate.mutate(n)}
          why={text}
          onWhy={setWhy}
          disabled={rate.isPending}
          starsLabel={t("Оценка владельца")}
        />
        {owner ? (
          <div className="flex items-center gap-2">
            <p className="m-0 text-xs text-muted-foreground">
              {t("Ваша оценка: {stars} из 5. Новая заменит её.", { stars: owner.stars })}
            </p>
            {why !== null && why !== owner.text ? (
              <Button size="sm" variant="outline" disabled={rate.isPending} onClick={() => rate.mutate(owner.stars)}>
                {t("Сохранить пояснение")}
              </Button>
            ) : null}
          </div>
        ) : null}
        {rate.isError ? <InlineError error={rate.error} /> : null}
        {ratings.isError ? <InlineError error={ratings.error} /> : null}
        {reviewer ? (
          <div className="flex flex-col gap-0.5 border-t pt-2">
            <span className="flex items-center gap-2 text-ui">
              {t("Проверяющий {name}:", { name: reviewer.by_name })} <StarsValue value={reviewer.stars} label={t("Звёзды проверяющего")} />
            </span>
            {reviewer.text ? <span className="text-ui text-muted-foreground">{reviewer.text}</span> : null}
          </div>
        ) : null}
      </div>
    </details>
  );
}

export interface MergeRating {
  stars: number | null;
  why: string;
}

/**
 * Слить задачу и сразу записать оценку владельца (оценить можно только влитую). Оценка уходит лишь после ответа `merged`;
 * если её не удалось записать, слияние остаётся в силе — об этом отдельное уведомление.
 */
export async function mergeAndRate(pid: number, id: string, rating: MergeRating): Promise<MergeResult> {
  const rs = await merge(pid, id);
  const r = rs.find((x) => x.id === id) ?? rs[0];
  if (!r) throw new Error(t("Сервис не вернул итог слияния"));
  if (r.result !== "merged") {
    notifyError(r.message);
    return r;
  }
  if (rating.stars === null) {
    notifyOk(t("Влита"), r.message);
    return r;
  }
  try {
    await rateTask(pid, id, rating.stars, rating.why.trim() || undefined);
    notifyOk(t("Влита · оценка {stars} из 5", { stars: rating.stars }), r.message);
  } catch (e) {
    notifyOk(t("Влита"), r.message);
    notifyError(t("Оценку не сохранить: {err}", { err: e instanceof Error ? e.message : String(e) }));
  }
  return r;
}

/**
 * Окно «Влить» со звёздами владельца (необязательно). `onConfirm` отвечает, удалось ли слияние:
 * при неудаче звёзды и «почему» остаются в окне, при удаче — сбрасываются.
 */
export function MergeDialog({
  open,
  text,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  open: boolean;
  text: string;
  busy: boolean;
  error: unknown;
  onConfirm: (rating: MergeRating) => Promise<boolean>;
  onClose: () => void;
}) {
  const [stars, setStars] = useState<number | null>(null);
  const [why, setWhy] = useState("");
  return (
    <ConfirmDialog
      open={open}
      title={t("Влить")}
      text={text}
      confirmLabel={t("Влить")}
      busy={busy}
      error={error}
      onConfirm={() =>
        void onConfirm({ stars, why }).then((ok) => {
          if (ok) {
            setStars(null);
            setWhy("");
          }
        })
      }
      onClose={onClose}
    >
      <div className="flex flex-col gap-2">
        <RatingFields stars={stars} onStars={(n) => setStars((cur) => (cur === n ? null : n))} why={why} onWhy={setWhy} disabled={busy} />
      </div>
    </ConfirmDialog>
  );
}
