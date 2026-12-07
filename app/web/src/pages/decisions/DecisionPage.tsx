import { Link, useParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { decisionLabel } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import { ErrorState, LoadingState, Page, PageHeader } from "@/components/app";
import { t, tNodes } from "@/i18n";
import { getDecision, qk } from "../../api.ts";
import { ago } from "../../format.ts";
import { DecisionLink, DecisionSource, DecisionStatusBadge, ScopeText, decisionNewUrl, decisionsUrl } from "./labels.tsx";

function Section({ title, text }: { title: string; text: string }) {
  return (
    <section aria-label={title} className="flex flex-col gap-1">
      <h3 className="m-0 text-sm font-semibold">{title}</h3>
      {text.trim() ? (
        <p className="m-0 whitespace-pre-wrap text-sm">{text}</p>
      ) : (
        <p className="m-0 text-sm text-muted-foreground">{t("не заполнено")}</p>
      )}
    </section>
  );
}

/** Страница решения: контекст, решение, отброшенные варианты, последствия, область. */
export function DecisionPage() {
  const params = useParams();
  const pid = Number(params.pid);
  const num = Number(params.num);
  const res = useQuery({ queryKey: qk.decision(pid, num), queryFn: () => getDecision(pid, num) });
  if (res.isError) return <Page header={<PageHeader />}><ErrorState error={res.error} onRetry={() => void res.refetch()} /></Page>;
  if (!res.data) return <Page header={<PageHeader />}><LoadingState /></Page>;
  const d = res.data;
  return (
    <Page
      header={
        <PageHeader
          actions={
            d.status === "accepted" ? (
              <Button asChild size="sm" variant="outline">
                <Link to={`${decisionNewUrl(pid)}?replace=${d.num}`}>{t("Заменить новым")}</Link>
              </Button>
            ) : null
          }
        />
      }
    >
      <article data-decision={d.num} className="flex max-w-3xl flex-col gap-4">
        <header className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="m-0 text-lg font-semibold [overflow-wrap:anywhere]">
              {decisionLabel(d)}: {d.title}
            </h2>
            <DecisionStatusBadge status={d.status} />
          </div>
          {d.superseded_by !== null ? (
            <p role="status" className="m-0 text-sm">
              {tNodes("заменено {link}", { link: <DecisionLink key="link" pid={pid} num={d.superseded_by} /> })}
            </p>
          ) : null}
          <p className="m-0 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
            <span>
              {tNodes("записано {time}, {author}", {
                time: <time key="time" title={d.created}>{ago(d.created)}</time>,
                author: d.author === "owner" ? t("владелец") : d.author,
              })}
            </span>
            {d.decided ? (
              <span>
                {tNodes("решено {time}", { time: <time key="time" title={d.decided}>{ago(d.decided)}</time> })}
              </span>
            ) : null}
            <DecisionSource pid={pid} d={d} />
          </p>
        </header>
        <Section title={t("Контекст")} text={d.context} />
        <Section title={t("Решение")} text={d.decision} />
        <Section title={t("Отброшенные варианты")} text={d.alternatives} />
        <Section title={t("Последствия")} text={d.consequences} />
        <section aria-label={t("Область", "decision")} className="flex flex-col gap-1">
          <h3 className="m-0 text-sm font-semibold">{t("Область", "decision")}</h3>
          <p className="m-0 text-sm">
            <ScopeText scope={d.scope} />
          </p>
        </section>
        <p className="m-0 text-sm">
          <Link to={decisionsUrl(pid)} className="underline">
            {t("Все решения")}
          </Link>
        </p>
      </article>
    </Page>
  );
}
