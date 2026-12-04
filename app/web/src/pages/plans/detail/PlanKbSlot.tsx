import { useState } from "react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { KbDiffLine, KbProposalView, PlanDetail } from "@sheberhana/shared";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { InlineError, notifyOk } from "@/components/app";
import { t } from "@/i18n";
import { acceptKbProposal, listPlanKbProposals, qk, rejectKbProposal } from "../../../api.ts";
import { KbKindBadge, kbPageUrl } from "../../kb/labels.tsx";

/** Сколько строк без правок оставлять вокруг изменений. */
const CONTEXT = 3;

type Item = { type: "line"; line: KbDiffLine } | { type: "fold"; lines: KbDiffLine[] };

/** Сворачивает длинные участки `same`: вокруг правок остаётся по CONTEXT строк. */
function fold(diff: KbDiffLine[]): Item[] {
  const keep = diff.map((l) => l.op !== "same");
  const near = diff.map((_, i) => {
    for (let k = Math.max(0, i - CONTEXT); k <= Math.min(diff.length - 1, i + CONTEXT); k++) if (keep[k]) return true;
    return false;
  });
  const out: Item[] = [];
  let i = 0;
  while (i < diff.length) {
    if (diff[i]!.op !== "same" || near[i]) {
      out.push({ type: "line", line: diff[i]! });
      i++;
      continue;
    }
    const hidden: KbDiffLine[] = [];
    while (i < diff.length && diff[i]!.op === "same" && !near[i]) hidden.push(diff[i++]!);
    out.push({ type: "fold", lines: hidden });
  }
  return out;
}

const SIGN = { add: "+", del: "−", same: " " } as const;
const ROW = {
  add: "bg-success/10",
  del: "bg-destructive/10",
  same: "",
} as const;

function Line({ line }: { line: KbDiffLine }) {
  return (
    <div data-op={line.op} className={`flex gap-2 px-2 ${ROW[line.op]}`}>
      <span aria-hidden="true" className="w-3 shrink-0 select-none">
        {SIGN[line.op]}
      </span>
      <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{line.text}</span>
    </div>
  );
}

function Diff({ diff }: { diff: KbDiffLine[] }) {
  const [open, setOpen] = useState<Set<number>>(new Set());
  const items = fold(diff);
  if (diff.length === 0) return <p className="m-0 text-sm text-muted-foreground">{t("Текст не отличается")}</p>;
  return (
    <div data-part="diff" className="overflow-x-auto rounded-md border font-mono text-xs">
      {items.map((it, i) => {
        if (it.type === "line") return <Line key={i} line={it.line} />;
        if (open.has(i)) return it.lines.map((l, j) => <Line key={`${i}-${j}`} line={l} />);
        return (
          <button
            key={i}
            type="button"
            className="w-full cursor-pointer bg-muted px-2 py-1 text-left text-muted-foreground hover:underline"
            onClick={() => setOpen(new Set(open).add(i))}
          >
            {t("показать {n} строк", { n: it.lines.length })}
          </button>
        );
      })}
    </div>
  );
}

function Proposal({ pid, p }: { pid: number; p: KbProposalView }) {
  const qc = useQueryClient();
  const done = () => {
    void qc.invalidateQueries({ queryKey: qk.planKb(pid, p.plan_id) });
    void qc.invalidateQueries({ queryKey: qk.kbTree(pid) });
    if (p.page_id !== null) void qc.invalidateQueries({ queryKey: qk.kbPage(pid, p.page_id) });
  };
  const accept = useMutation({
    mutationFn: () => acceptKbProposal(pid, p.id),
    onSuccess: () => {
      notifyOk(t("Правка принята"));
      done();
    },
  });
  const reject = useMutation({
    mutationFn: () => rejectKbProposal(pid, p.id),
    onSuccess: () => {
      notifyOk(t("Правка отклонена"));
      done();
    },
  });
  const busy = accept.isPending || reject.isPending;

  return (
    <li data-proposal={p.id} data-status={p.status} className="flex flex-col gap-2 rounded-md border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="m-0 text-sm font-semibold [overflow-wrap:anywhere]">{p.title}</h3>
        <KbKindBadge kind={p.kind} />
        {p.page_id === null ? (
          <Badge variant="outline">{t("новая страница")}</Badge>
        ) : (
          <Link to={kbPageUrl(pid, p.page_id)} className="text-sm underline-offset-4 hover:underline">
            {t("Открыть страницу")}
          </Link>
        )}
        {p.status === "accepted" ? <Badge variant="secondary">{t("принята")}</Badge> : null}
        {p.status === "rejected" ? <Badge variant="secondary">{t("отклонена")}</Badge> : null}
        {p.status === "pending" ? (
          <div className="ml-auto flex gap-2">
            <Button variant="outline" disabled={busy} onClick={() => reject.mutate()}>
              {t("Отклонить")}
            </Button>
            <Button disabled={busy} onClick={() => accept.mutate()}>
              {t("Принять")}
            </Button>
          </div>
        ) : null}
      </div>
      {p.stale ? (
        <Alert data-part="stale">
          <AlertDescription>{t("Страница изменилась после того, как lead её прочитал — проверьте разницу")}</AlertDescription>
        </Alert>
      ) : null}
      <Diff diff={p.diff} />
      <InlineError error={accept.error ?? reject.error} />
    </li>
  );
}

/** Предложенные lead правки базы знаний: разница с текущей версией, принять или отклонить. */
export function PlanKbSlot({ pid, detail }: { pid: number; detail: PlanDetail }) {
  const q = useQuery({
    queryKey: qk.planKb(pid, detail.id),
    queryFn: () => listPlanKbProposals(pid, detail.id),
    enabled: detail.status !== "running",
  });
  if (detail.status === "running") return null;
  if (q.isError) {
    return (
      <Card data-part="kb">
        <CardHeader>
          <CardTitle>{t("Предложенные правки базы знаний")}</CardTitle>
        </CardHeader>
        <CardContent>
          <InlineError error={q.error} title={t("Правки не загрузились")} />
        </CardContent>
      </Card>
    );
  }
  if (!q.data || q.data.length === 0) return null;
  return (
    <Card data-part="kb">
      <CardHeader>
        <CardTitle>{t("Предложенные правки базы знаний")}</CardTitle>
      </CardHeader>
      <CardContent>
        <ul className="m-0 flex list-none flex-col gap-3 p-0">
          {q.data.map((p) => (
            <Proposal key={p.id} pid={pid} p={p} />
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
