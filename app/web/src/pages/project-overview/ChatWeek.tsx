import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { getRoomMetrics, roomMetricsKeys } from "../../api/room-metrics.ts";
import { listRoomTopics, roomsKeys } from "../../api/rooms.ts";
import { money } from "../../format.ts";
import { chatReportUrl, span } from "../chat/report/labels.ts";
import { plural, t } from "@/i18n";

/**
 * Строка «Чат за неделю: 14 обращений · среднее 6 ч · 2 возврата · $3.10» со ссылкой на отчёт чата
 * (docs/TEAM-CHAT.md, этап 5). Цена — только когда сервис её отдал (владельцу). Нет тем или ошибка — ничего.
 */
export function ChatWeek({ pid }: { pid: number }) {
  const topics = useQuery({ queryKey: roomsKeys.roomTopics(pid, false), queryFn: () => listRoomTopics(pid) });
  const has = (topics.data?.length ?? 0) > 0;
  const metrics = useQuery({ queryKey: roomMetricsKeys.roomMetrics(pid), queryFn: () => getRoomMetrics(pid), enabled: has });
  const m = metrics.data;
  if (!has || !m) return null;
  const h = m.headline;
  const n = h.cases_opened.now ?? 0;
  const r = h.returns.now ?? 0;
  const parts = [
    `${n} ${plural(n, "обращение", "обращения", "обращений")}`,
    t("среднее {time}", { time: span(h.close_mean_s.now) }),
    `${r} ${plural(r, "возврат", "возврата", "возвратов")}`,
  ];
  if (h.cost && h.cost.now !== null) parts.push(money(h.cost.now));
  return (
    <p data-slot="chat-week" className="m-0 flex flex-wrap items-baseline gap-x-2 rounded-md border border-border px-3 py-1.5 text-sm">
      <span className="text-muted-foreground">{t("Чат за неделю:")}</span>
      <span data-slot="chat-week-text" className="tabular-nums">
        {parts.join(" · ")}
      </span>
      <Link to={chatReportUrl(pid)} className="ml-auto text-xs">
        {t("Отчёт")}
      </Link>
    </p>
  );
}
