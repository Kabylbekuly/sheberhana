import { Link, useParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RotateCcwIcon } from "lucide-react";
import type { KbTreeItem } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import {
  EmptyState,
  ErrorState,
  LoadingState,
  Page,
  PageHeader,
  notifyError,
  notifyOk,
} from "@/components/app";
import { t, tNodes } from "@/i18n";
import { getKbTrash, qk, restoreKbPage } from "../../../api.ts";
import { ago } from "../../../format.ts";
import { KbKindBadge, kbUrl } from "../labels.tsx";

function TrashRow({ pid, p }: { pid: number; p: KbTreeItem }) {
  const qc = useQueryClient();
  const restore = useMutation({
    mutationFn: () => restoreKbPage(pid, p.id),
    onSuccess: (page) => {
      notifyOk(t("Страница восстановлена"), page.title);
      void qc.invalidateQueries({ queryKey: qk.kb(pid) });
    },
    onError: (e) => notifyError(e, t("Не удалось восстановить")),
  });
  return (
    <li data-page={p.id} className="flex flex-wrap items-center gap-2 border-b border-border py-2 last:border-b-0">
      <span className="min-w-0 flex-1 truncate text-sm font-medium" title={p.title}>
        {p.title}
      </span>
      <KbKindBadge kind={p.kind} />
      <span className="text-xs text-muted-foreground">
        {tNodes("удалена {time}", {
          time: <time key="time" title={p.deleted ?? undefined}>{p.deleted ? ago(p.deleted) : "—"}</time>,
        })}
      </span>
      <Button size="sm" variant="outline" disabled={restore.isPending} onClick={() => restore.mutate()}>
        <RotateCcwIcon aria-hidden="true" />
        {t("Восстановить")}
      </Button>
    </li>
  );
}

/** Корзина базы знаний: удалённые страницы со временем удаления и кнопкой «Восстановить». */
export function KbTrashPage() {
  const params = useParams();
  const pid = Number(params.pid);
  const trash = useQuery({ queryKey: qk.kbTrash(pid), queryFn: () => getKbTrash(pid) });
  const header = <PageHeader />;

  let body;
  if (trash.isPending) body = <LoadingState />;
  else if (trash.isError) body = <ErrorState error={trash.error} onRetry={() => void trash.refetch()} />;
  else if (trash.data.length === 0)
    body = (
      <EmptyState
        title={t("Корзина пуста")}
        description={t("Сюда попадают удалённые страницы базы знаний.")}
        action={<Link to={kbUrl(pid)}>{t("К базе знаний")}</Link>}
      />
    );
  else
    body = (
      <ul aria-label={t("Удалённые страницы")} className="m-0 flex max-w-3xl list-none flex-col p-0">
        {trash.data.map((p) => (
          <TrashRow key={p.id} pid={pid} p={p} />
        ))}
      </ul>
    );

  return <Page header={header}>{body}</Page>;
}
