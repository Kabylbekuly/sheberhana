import { t } from "@/i18n";
import { useMemo, useState } from "react";
import { Link, useParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { DownloadIcon, MessagesSquareIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { EmptyState, ErrorState, LoadingState, Page, PageHeader, TextField } from "@/components/app";
import { listRoomTopics, roomsKeys } from "../../../api/rooms.ts";
import { getRoomMetrics, roomMetricsCsvUrl, roomMetricsKeys } from "../../../api/room-metrics.ts";
import { useIsOwner } from "../../people/owner.ts";
import { chatPageUrl } from "../labels.ts";
import { Digests } from "./Digests.tsx";
import { Costs, Discussions, Headline, People, Stuck } from "./Sections.tsx";
import { rangeOf, type PeriodKind } from "./labels.ts";

const PERIODS: { id: PeriodKind; label: string }[] = [
  { id: "week", label: t("Неделя") },
  { id: "month", label: t("Месяц") },
  { id: "custom", label: t("Свой") },
];

/** Период как в ответе сервиса: `2026-11-24 00:00:00` → `24.11`; конец не включительно — день раньше. */
function periodText(from: string, to: string): string {
  const d = (s: string) => `${s.slice(8, 10)}.${s.slice(5, 7)}`;
  const end = new Date(`${to.slice(0, 10)}T00:00:00`);
  if (to.slice(11) === "00:00:00") end.setDate(end.getDate() - 1);
  const e = `${String(end.getDate()).padStart(2, "0")}.${String(end.getMonth() + 1).padStart(2, "0")}`;
  return `${d(from)} — ${e}`;
}

/**
 * Вкладка «Отчёт» чата (`/p/:pid/chat/report`, docs/TEAM-CHAT.md, этап 5): числа периода со сравнением,
 * где застревает, цена тем (владельцу), обсуждения, люди и агенты, CSV и настройки сводок (владельцу).
 */
export function ReportPage() {
  const params = useParams();
  const pid = Number(params.pid);
  const owner = useIsOwner();
  const [kind, setKind] = useState<PeriodKind>("week");
  const [custom, setCustom] = useState({ from: "", to: "" });
  const range = useMemo(() => rangeOf(kind, new Date(), custom), [kind, custom]);
  const ok = pid > 0;
  const metrics = useQuery({ queryKey: roomMetricsKeys.roomMetrics(pid, range), queryFn: () => getRoomMetrics(pid, range), enabled: ok });
  const topics = useQuery({ queryKey: roomsKeys.roomTopics(pid, false), queryFn: () => listRoomTopics(pid), enabled: ok });

  const header = (
    <PageHeader
      actions={
        ok ? (
          <>
            <Button asChild variant="outline" size="sm">
              <Link to={chatPageUrl(pid)}>
                <MessagesSquareIcon aria-hidden="true" />
                {t("Темы")}
              </Link>
            </Button>
            <Button asChild variant="outline" size="sm">
              <a href={roomMetricsCsvUrl(pid, range)} download>
                <DownloadIcon aria-hidden="true" />
                {t("Выгрузить CSV")}
              </a>
            </Button>
          </>
        ) : null
      }
    />
  );
  if (!ok) {
    return (
      <Page header={header}>
        <EmptyState title={t("Проект не найден")} />
      </Page>
    );
  }

  const m = metrics.data;
  return (
    <Page header={header}>
      <div className="flex min-w-0 flex-col gap-4">
        <div data-part="period" className="flex min-w-0 flex-wrap items-end gap-3">
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            aria-label={t("Период")}
            value={kind}
            onValueChange={(v) => {
              if (v) setKind(v as PeriodKind);
            }}
          >
            {PERIODS.map((p) => (
              <ToggleGroupItem key={p.id} value={p.id}>
                {p.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          {kind === "custom" ? (
            <>
              <div className="w-40">
                <TextField label={t("С")} type="date" value={custom.from} onChange={(e) => setCustom((c) => ({ ...c, from: e.target.value }))} />
              </div>
              <div className="w-40">
                <TextField label={t("По")} type="date" value={custom.to} onChange={(e) => setCustom((c) => ({ ...c, to: e.target.value }))} />
              </div>
            </>
          ) : null}
          {m ? (
            <span data-slot="period-text" className="text-xs text-muted-foreground">
              {t("{period}, сравнение с {previous}", { period: periodText(m.period.from, m.period.to), previous: periodText(m.period.prev_from, m.period.prev_to) })}
            </span>
          ) : null}
        </div>
        {metrics.isError ? (
          <ErrorState error={metrics.error} title={t("Отчёт не загрузился")} onRetry={() => void metrics.refetch()} />
        ) : !m ? (
          <LoadingState />
        ) : (
          <>
            <Headline m={m} />
            <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
              <Stuck m={m} pid={pid} />
              <Discussions m={m} pid={pid} topics={topics.data} />
              {m.cost ? <Costs m={m} pid={pid} /> : null}
              <People m={m} />
            </div>
          </>
        )}
        {owner ? <Digests pid={pid} /> : null}
      </div>
    </Page>
  );
}
