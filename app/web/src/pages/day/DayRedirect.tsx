import { Navigate, useParams } from "react-router";

/**
 * Старые адреса `/p/:pid/day` и `/p/:pid/day/:date`: «День» проекта теперь в «Сегодня»
 * с фильтром проекта — `/today?project=pid`, `/today/:date?project=pid`.
 */
export function DayRedirect() {
  const { pid, date } = useParams();
  const project = pid && /^\d+$/.test(pid) ? `?project=${pid}` : "";
  return <Navigate to={`/today${date ? `/${encodeURIComponent(date)}` : ""}${project}`} replace />;
}
