import { useState } from "react";
import type { FormEvent } from "react";
import { Link, useParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { decisionLabel } from "@sheberhana/shared";
import type { Decision, DecisionStatus } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { EmptyState, ErrorState, LoadingState, Page, PageHeader, errorText, notifyError, notifyOk } from "@/components/app";
import { t, tNodes } from "@/i18n";
import { acceptDecision, listDecisions, qk, rejectDecision, updateDecision } from "../../api.ts";
import { ago } from "../../format.ts";
import { DecisionLink, DecisionSource, DecisionStatusBadge, ScopeText, decisionNewUrl } from "./labels.tsx";

const SETTLED: DecisionStatus[] = ["accepted", "rejected", "superseded"];
type StatusFilter = "all" | DecisionStatus;
const STATUS_OPTIONS: { value: StatusFilter; label: string }[] = [
  { value: "all", get label() { return t("Все"); } },
  { value: "proposed", get label() { return t("Предложено"); } },
  { value: "accepted", get label() { return t("Принято"); } },
  { value: "rejected", get label() { return t("Отклонено"); } },
  { value: "superseded", get label() { return t("Заменено"); } },
];

/** Одно предложение: прочитать, поправить заголовок и решение, принять или отклонить. */
function Proposal({ pid, d }: { pid: number; d: Decision }) {
  const qc = useQueryClient();
  const [title, setTitle] = useState(d.title);
  const [text, setText] = useState(d.decision);
  const changed = title.trim() !== d.title || text !== d.decision;
  const done = async (msg: string) => {
    await qc.invalidateQueries({ queryKey: qk.decisions(pid) });
    notifyOk(msg);
  };
  const accept = useMutation({
    mutationFn: async () => {
      if (changed) await updateDecision(pid, d.num, { title: title.trim() || d.title, decision: text });
      return acceptDecision(pid, d.num);
    },
    onSuccess: () => done(t("{label} принято", { label: decisionLabel(d) })),
    onError: (e) => notifyError(t("Не удалось принять"), errorText(e) ?? undefined),
  });
  const reject = useMutation({
    mutationFn: () => rejectDecision(pid, d.num),
    onSuccess: () => done(t("{label} отклонено", { label: decisionLabel(d) })),
    onError: (e) => notifyError(t("Не удалось отклонить"), errorText(e) ?? undefined),
  });
  const busy = accept.isPending || reject.isPending;
  const n = decisionLabel(d);
  return (
    <li data-decision={d.num} className="flex flex-col gap-2 rounded-md border border-border p-4">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <DecisionLink pid={pid} num={d.num} />
        <span>
          <DecisionSource pid={pid} d={d} />
        </span>
        <span>
          {tNodes("область: {scope}", { scope: <ScopeText key="scope" scope={d.scope} /> })}
        </span>
      </div>
      {d.context ? <p className="m-0 whitespace-pre-wrap text-sm text-muted-foreground">{d.context}</p> : null}
      <Input aria-label={t("Заголовок {label}", { label: n })} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} />
      <Textarea aria-label={t("Решение {label}", { label: n })} value={text} onChange={(e) => setText(e.target.value)} rows={3} />
      <div className="flex gap-2">
        <Button type="button" size="sm" disabled={busy || !title.trim()} onClick={() => accept.mutate()}>
          {t("Принять {label}", { label: n })}
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => reject.mutate()}>
          {t("Отклонить {label}", { label: n })}
        </Button>
      </div>
    </li>
  );
}

function Proposals({ pid }: { pid: number }) {
  const res = useQuery({
    queryKey: qk.decisionList(pid, { status: ["proposed"] }),
    queryFn: () => listDecisions(pid, { status: ["proposed"] }),
  });
  if (res.isError) return <ErrorState error={res.error} title={t("Предложения не загрузились")} onRetry={() => void res.refetch()} />;
  if (!res.data) return <LoadingState rows={1} text={t("предложения…")} />;
  if (res.data.length === 0) return null;
  return (
    <section aria-label={t("Предложенные решения")} className="mb-6 flex flex-col gap-3">
      <h2 className="m-0 text-base font-semibold">{t("Предложено: {n}", { n: res.data.length })}</h2>
      <ul className="m-0 flex list-none flex-col gap-3 p-0">
        {res.data.map((d) => (
          <Proposal key={d.id} pid={pid} d={d} />
        ))}
      </ul>
    </section>
  );
}

export function DecisionsPage() {
  const pid = Number(useParams().pid);
  const [status, setStatus] = useState<StatusFilter>("all");
  const [pathDraft, setPathDraft] = useState("");
  const [path, setPath] = useState("");
  const filters = { status: status === "all" ? SETTLED : [status], path };
  const res = useQuery({ queryKey: qk.decisionList(pid, filters), queryFn: () => listDecisions(pid, filters) });
  const apply = (e: FormEvent) => {
    e.preventDefault();
    setPath(pathDraft.trim());
  };

  return (
    <Page
      header={
        <PageHeader
          actions={
            <Button asChild size="sm">
              <Link to={decisionNewUrl(pid)}>{t("Записать решение")}</Link>
            </Button>
          }
        />
      }
    >
      <Proposals pid={pid} />
      <form onSubmit={apply} aria-label={t("Фильтры решений")} className="mb-4 flex flex-wrap items-center gap-2">
        <Select<StatusFilter> aria-label={t("Статус")} value={status} onValueChange={setStatus} options={STATUS_OPTIONS} />
        <Input
          aria-label={t("Путь")}
          value={pathDraft}
          onChange={(e) => setPathDraft(e.target.value)}
          placeholder={t("Путь, например app/web/")}
          className="max-w-xs font-mono"
        />
        <Button type="submit" size="sm" variant="outline">
          {t("Применить")}
        </Button>
      </form>
      {res.isError ? (
        <ErrorState error={res.error} onRetry={() => void res.refetch()} />
      ) : !res.data ? (
        <LoadingState />
      ) : res.data.length === 0 ? (
        <EmptyState title={t("Решений нет")} description={t("Под выбранные фильтры ничего не подходит.")} />
      ) : (
        <ul aria-label={t("Решения")} className="m-0 flex list-none flex-col gap-3 p-0">
          {res.data.map((d) => (
            <li key={d.id} data-decision={d.num} data-status={d.status} className="flex flex-col gap-1 rounded-md border border-border p-4">
              <div className="flex flex-wrap items-center gap-2">
                <DecisionLink pid={pid} num={d.num} />
                <span className="font-medium [overflow-wrap:anywhere]">{d.title}</span>
                <DecisionStatusBadge status={d.status} />
                {d.superseded_by !== null ? (
                  <span className="text-xs text-muted-foreground">
                    {tNodes("заменено {link}", { link: <DecisionLink key="link" pid={pid} num={d.superseded_by} /> })}
                  </span>
                ) : null}
              </div>
              <p className="m-0 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                <time title={d.created}>{ago(d.decided ?? d.created)}</time>
                <DecisionSource pid={pid} d={d} />
                <span>
                  {tNodes("область: {scope}", { scope: <ScopeText key="scope" scope={d.scope} /> })}
                </span>
              </p>
            </li>
          ))}
        </ul>
      )}
    </Page>
  );
}
