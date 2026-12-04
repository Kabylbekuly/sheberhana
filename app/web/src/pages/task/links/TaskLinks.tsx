import { useQuery } from "@tanstack/react-query";

import { ErrorState, LoadingState } from "@/components/app";
import { t } from "@/i18n";
import { getTaskLinks, qk } from "../../../api.ts";
import { Backlinks, OutLinks } from "../../kb/view/KbLinks.tsx";

/** Блок «Связи» задачи: кто ссылается на неё и на что ссылается она сама. */
export function TaskLinks({ pid, taskId }: { pid: number; taskId: string }) {
  const res = useQuery({ queryKey: qk.taskLinks(pid, taskId), queryFn: () => getTaskLinks(pid, taskId) });
  if (res.isPending) return <LoadingState rows={1} text={t("связи…")} />;
  if (res.isError) return <ErrorState error={res.error} title={t("Связи не загрузились")} onRetry={() => void res.refetch()} />;
  return (
    <section aria-label={t("Связи")} data-part="task-links" className="flex flex-col gap-3">
      <Backlinks pid={pid} items={res.data.backlinks} />
      <OutLinks pid={pid} items={res.data.links} label={t("Ссылки отсюда")} />
    </section>
  );
}
