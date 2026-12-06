import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SparklesIcon } from "lucide-react";
import { KB_FILL_SECTIONS, PLAN_STATUS_LABEL } from "@sheberhana/shared";
import type { KbFillSectionKey, KbFillSectionStatus, Plan } from "@sheberhana/shared";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { ErrorState, InlineError, LoadingState, notifyError, notifyOk } from "@/components/app";
import { t, tNodes } from "@/i18n";
import {
  acceptAllKbProposals,
  acceptKbProposal,
  estimateKbFill,
  fillKb,
  getPlan,
  listModels,
  listPlanKbProposals,
  qk,
  rejectKbProposal,
} from "../../../api.ts";
import { money } from "../../../format.ts";
import { planUrl } from "../../plans/labels.tsx";
import { KbRoleBadge } from "../labels.tsx";

const STATUS_LABEL: Record<KbFillSectionStatus, string> = {
  pending: t("ждёт очереди"),
  running: t("пишется"),
  done: t("готово"),
  failed: t("сбой"),
  skipped: t("пропущен"),
  stopped: t("остановлен"),
};

/** Раздел заполнения, который обновляет страницу: по названию, иначе по роли. */
export function fillSectionFor(page: { title: string; role?: string | null | undefined }): KbFillSectionKey | null {
  const byTitle = KB_FILL_SECTIONS.find((s) => s.title === page.title);
  if (byTitle) return byTitle.key;
  const byRole = page.role ? KB_FILL_SECTIONS.find((s) => s.role === page.role) : undefined;
  return byRole?.key ?? null;
}

/** Призыв «Наполнить базу»: что напишут роли. */
export function KbFillCall({ onOpen }: { onOpen: () => void }) {
  return (
    <section aria-label={t("Наполнить базу")} className="flex flex-col gap-2 rounded-lg border border-border p-4">
      <h2 className="m-0 text-sm font-medium">{t("Наполнить базу по репозиторию")}</h2>
      <p className="m-0 text-xs text-muted-foreground">
        {t(
          "Одним нажатием роли напишут разделы базы знаний по коду проекта: архитектор — «Архитектуру» и «Данные», бэкенд — «API», фронтенд — «Сайт и экраны», девопс — «Сборку и проверки», техлид — «Решения», писатель — «Глоссарий». Вы увидите оценку цены до запуска и примете страницы по одной или все сразу.",
        )}
      </p>
      <div>
        <Button size="sm" onClick={onOpen}>
          <SparklesIcon aria-hidden="true" />
          {t("Наполнить базу")}
        </Button>
      </div>
    </section>
  );
}

function parseBudget(text: string): number | undefined | "bad" {
  const raw = text.trim().replace(",", ".");
  if (raw === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 && n <= 1000 ? n : "bad";
}

function Setup({ pid, initial, onStarted }: { pid: number; initial: readonly KbFillSectionKey[]; onStarted: (p: Plan) => void }) {
  const qc = useQueryClient();
  const [picked, setPicked] = useState<ReadonlySet<KbFillSectionKey>>(new Set(initial));
  const [budget, setBudget] = useState("");
  const [modelKey, setModelKey] = useState("");
  const models = useQuery({ queryKey: qk.models(), queryFn: listModels });
  const model = (models.data ?? []).find((m) => String(m.id) === modelKey);
  const keys = KB_FILL_SECTIONS.filter((s) => picked.has(s.key)).map((s) => s.key);
  const bud = parseBudget(budget);

  const estimate = useQuery({
    queryKey: ["kb", pid, "fill-estimate", keys.join(","), model?.engine ?? "", model?.model_id ?? ""],
    queryFn: () =>
      estimateKbFill(pid, {
        sections: keys,
        ...(model?.engine ? { engine: model.engine } : {}),
        ...(model ? { model: model.model_id } : {}),
      }),
    enabled: keys.length > 0,
  });

  const start = useMutation({
    mutationFn: () =>
      fillKb(pid, {
        sections: keys,
        ...(typeof bud === "number" ? { budget_usd: bud } : {}),
        ...(model?.engine ? { engine: model.engine } : {}),
        ...(model ? { model: model.model_id } : {}),
      }),
    onSuccess: (plan) => {
      notifyOk(t("Роли пишут разделы базы знаний"));
      void qc.invalidateQueries({ queryKey: qk.plans(pid) });
      onStarted(plan);
    },
    onError: (e) => notifyError(e, t("Не удалось запустить")),
  });

  const toggle = (k: KbFillSectionKey, on: boolean) => {
    const next = new Set(picked);
    if (on) next.add(k);
    else next.delete(k);
    setPicked(next);
  };

  const e = estimate.data;
  return (
    <form
      aria-label={t("Запуск «Наполнить базу»")}
      className="flex flex-col gap-3"
      onSubmit={(ev) => {
        ev.preventDefault();
        if (keys.length > 0 && bud !== "bad" && !start.isPending) start.mutate();
      }}
    >
      <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
        <legend className="mb-1 text-sm font-medium">{t("Разделы и роли")}</legend>
        {KB_FILL_SECTIONS.map((s) => {
          const id = `kb-fill-${s.key}`;
          return (
            <div key={s.key} className="flex items-start gap-2">
              <Checkbox id={id} checked={picked.has(s.key)} onCheckedChange={(v) => toggle(s.key, v === true)} />
              <label htmlFor={id} className="flex min-w-0 flex-col text-sm">
                <span className="flex flex-wrap items-center gap-2">
                  {s.title}
                  <KbRoleBadge role={s.role} />
                </span>
                <span className="text-xs text-muted-foreground">{t(s.about)}</span>
              </label>
            </div>
          );
        })}
      </fieldset>
      <div className="flex flex-wrap gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor="kb-fill-model" className="text-xs font-medium">
            {t("Модель")}
          </label>
          <Select
            id="kb-fill-model"
            className="w-full"
            value={modelKey}
            onValueChange={setModelKey}
            options={[
              { value: "", label: t("по умолчанию") },
              ...(models.data ?? []).map((m) => ({ value: String(m.id), label: m.name ?? m.model_id })),
            ]}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="kb-fill-budget" className="text-xs font-medium">
            {t("Потолок расхода, $")}
          </label>
          <Input
            id="kb-fill-budget"
            inputMode="decimal"
            className="w-32"
            placeholder={e?.default_budget_usd != null ? t("по умолчанию {n}", { n: e.default_budget_usd }) : t("без потолка")}
            value={budget}
            aria-invalid={bud === "bad"}
            onChange={(ev) => setBudget(ev.target.value)}
          />
        </div>
      </div>
      {bud === "bad" ? <p className="m-0 text-xs text-destructive">{t("Потолок — число больше 0 и не больше 1000.")}</p> : null}
      <div aria-live="polite" data-part="estimate" className="text-sm">
        {keys.length === 0 ? (
          <span className="text-muted-foreground">{t("Выберите хотя бы один раздел.")}</span>
        ) : estimate.isPending ? (
          <span className="text-muted-foreground">{t("считаем цену…")}</span>
        ) : estimate.isError ? (
          <span className="text-muted-foreground">{t("Оценку цены получить не удалось — запуск всё равно возможен.")}</span>
        ) : e && e.total_usd !== null ? (
          <span>
            {e.per_section_usd !== null
              ? t("Оценка цены: ≈ {total} ({each} за раздел)", { total: money(e.total_usd), each: money(e.per_section_usd) })
              : t("Оценка цены: ≈ {total}", { total: money(e.total_usd) })}
            {e.source === "history" ? t(" — по прошлым запускам") : t(" — по ценам каталога")}
          </span>
        ) : (
          <span className="text-muted-foreground">{t("У модели нет цен в каталоге — оценки цены нет.")}</span>
        )}
      </div>
      {start.isError ? <InlineError error={start.error} title={t("Не удалось запустить")} /> : null}
      <DialogFooter>
        <Button type="submit" disabled={keys.length === 0 || bud === "bad" || start.isPending}>
          <SparklesIcon aria-hidden="true" />
          {t("Запустить")}
        </Button>
      </DialogFooter>
    </form>
  );
}

function Progress({ pid, planId }: { pid: number; planId: number }) {
  const qc = useQueryClient();
  const plan = useQuery({
    queryKey: qk.plan(pid, planId),
    queryFn: () => getPlan(pid, planId),
    refetchInterval: (q) => (q.state.data?.status === "running" || q.state.data === undefined ? 3000 : false),
  });
  const running = plan.data?.status === "running";
  const proposals = useQuery({
    queryKey: qk.planKb(pid, planId),
    queryFn: () => listPlanKbProposals(pid, planId),
    refetchInterval: running ? 5000 : false,
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: qk.planKb(pid, planId) });
    void qc.invalidateQueries({ queryKey: qk.kb(pid) });
  };
  const acceptAll = useMutation({
    mutationFn: () => acceptAllKbProposals(pid, planId),
    onSuccess: (r) => {
      if (r.failed.length > 0) {
        notifyError(new Error(r.failed.map((f) => `№${f.id}: ${f.error}`).join("; ")), t("Принято {accepted}, не удалось {failed}", { accepted: r.accepted.length, failed: r.failed.length }));
      } else {
        notifyOk(t("Принято страниц: {n}", { n: r.accepted.length }));
      }
      refresh();
    },
    onError: (e) => notifyError(e, t("Не удалось принять")),
  });
  const decide = useMutation({
    mutationFn: ({ id, accept }: { id: number; accept: boolean }) =>
      accept ? acceptKbProposal(pid, id) : rejectKbProposal(pid, id),
    onSuccess: refresh,
    onError: (e) => notifyError(e, t("Не удалось применить решение")),
  });

  if (plan.isPending) return <LoadingState rows={2} />;
  if (plan.isError) return <ErrorState error={plan.error} onRetry={() => void plan.refetch()} />;
  const p = plan.data;
  const pending = (proposals.data ?? []).filter((x) => x.status === "pending");
  const spent = (p.fill ?? []).reduce((a, s) => a + s.cost_usd, 0);

  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-sm">
        {tNodes(
          p.budget_usd
            ? "План №{id}: {status} · потолок {budget} · потрачено {spent} {link}"
            : "План №{id}: {status} · потрачено {spent} {link}",
          {
            id: p.id,
            status: <b key="status" className="font-medium">{t(PLAN_STATUS_LABEL[p.status])}</b>,
            budget: p.budget_usd ? money(p.budget_usd) : "",
            spent: money(spent),
            link: (
              <Link key="link" to={planUrl(pid, p.id)} className="text-foreground! underline-offset-2 hover:underline">
                {t("страница плана")}
              </Link>
            ),
          },
        )}
      </p>
      {p.error ? <p className="m-0 text-sm text-destructive">{p.error}</p> : null}
      <ul aria-label={t("Ход плана")} className="m-0 flex list-none flex-col gap-1 p-0">
        {(p.fill ?? []).map((s) => {
          const sec = KB_FILL_SECTIONS.find((x) => x.key === s.key);
          return (
            <li key={s.key} data-section={s.key} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-medium">{sec?.title ?? s.key}</span>
              <KbRoleBadge role={s.role} />
              <Badge variant={s.status === "failed" ? "destructive" : "secondary"}>{STATUS_LABEL[s.status]}</Badge>
              {s.proposals > 0 ? <span className="text-xs text-muted-foreground">{t("страниц: {n}", { n: s.proposals })}</span> : null}
              <span className="text-xs text-muted-foreground">{money(s.cost_usd)}</span>
              {s.error ? <span className="text-xs text-destructive">{s.error}</span> : null}
            </li>
          );
        })}
      </ul>
      <section aria-label={t("Предложенные страницы")} className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="m-0 text-sm font-medium">{t("Предложенные страницы")}</h3>
          <Button
            size="sm"
            disabled={pending.length === 0 || acceptAll.isPending}
            onClick={() => acceptAll.mutate()}
          >
            {pending.length > 0 ? t("Принять всё ({n})", { n: pending.length }) : t("Принять всё")}
          </Button>
        </div>
        {proposals.isPending ? (
          <LoadingState rows={1} />
        ) : proposals.isError ? (
          <ErrorState error={proposals.error} onRetry={() => void proposals.refetch()} />
        ) : proposals.data.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground">
            {running ? t("Пока ничего не предложено — роли ещё пишут.") : t("Роли ничего не предложили.")}
          </p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {proposals.data.map((x) => (
              <li key={x.id} data-proposal={x.id} className="flex flex-wrap items-center gap-2 text-sm">
                <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{x.title}</span>
                {x.role ? <KbRoleBadge role={x.role} /> : null}
                {x.stale ? <Badge variant="outline">{t("страница изменилась")}</Badge> : null}
                {x.status === "pending" ? (
                  <>
                    <Button
                      size="sm"
                      variant="outline"
                      aria-label={t("Принять «{title}»", { title: x.title })}
                      disabled={decide.isPending}
                      onClick={() => decide.mutate({ id: x.id, accept: true })}
                    >
                      {t("Принять")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t("Отклонить «{title}»", { title: x.title })}
                      disabled={decide.isPending}
                      onClick={() => decide.mutate({ id: x.id, accept: false })}
                    >
                      {t("Отклонить")}
                    </Button>
                  </>
                ) : (
                  <span className="text-xs text-muted-foreground">{x.status === "accepted" ? t("принято") : t("отклонено")}</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

/** Окно «Наполнить базу»: выбор разделов, бюджет и модель с оценкой цены, затем ход плана и приёмка. */
export function KbFillDialog({
  pid,
  open,
  onClose,
  initial,
}: {
  pid: number;
  open: boolean;
  onClose: () => void;
  /** Какие разделы отмечены при открытии. */
  initial?: readonly KbFillSectionKey[];
}) {
  const [planId, setPlanId] = useState<number | null>(null);
  const start = useMemo(() => initial ?? KB_FILL_SECTIONS.map((s) => s.key), [initial]);
  useEffect(() => {
    if (!open) setPlanId(null);
  }, [open]);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("Наполнить базу")}</DialogTitle>
          <DialogDescription>
            {t("Роли напишут выбранные разделы по репозиторию проекта; страницы придут предложениями на ваше решение.")}
          </DialogDescription>
        </DialogHeader>
        {planId === null ? (
          <Setup pid={pid} initial={start} onStarted={(p) => setPlanId(p.id)} />
        ) : (
          <Progress pid={pid} planId={planId} />
        )}
      </DialogContent>
    </Dialog>
  );
}
