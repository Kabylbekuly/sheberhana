import { useState } from "react";
import { useNavigate, useParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KB_PAGE_KIND_LABEL } from "@sheberhana/shared";

import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog, EmptyState, ErrorState, LoadingState, Page, PageHeader, notifyOk } from "@/components/app";
import { t } from "@/i18n";
import { getKbPage, getKbVersion, listKbVersions, qk, revertKbPage } from "../../../api.ts";
import { ago } from "../../../format.ts";
import { kbPageUrl } from "../labels.tsx";
import { KbMarkdown } from "../view/KbMarkdown.tsx";

const AUTHOR_LABEL = { owner: t("владелец"), agent: t("агент") };

export function KbHistoryPage() {
  const params = useParams();
  const pid = Number(params.pid);
  const id = Number(params.page);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const page = useQuery({ queryKey: qk.kbPage(pid, id), queryFn: () => getKbPage(pid, id) });
  const versions = useQuery({ queryKey: qk.kbVersions(pid, id), queryFn: () => listKbVersions(pid, id) });
  const [picked, setPicked] = useState<number | null>(null);
  const [confirm, setConfirm] = useState(false);

  const list = [...(versions.data ?? [])].sort((a, b) => b.version - a.version);
  const current = page.data?.version;
  const selected = picked ?? list[0]?.version ?? null;
  const detail = useQuery({
    queryKey: qk.kbVersion(pid, id, selected ?? 0),
    queryFn: () => getKbVersion(pid, id, selected as number),
    enabled: selected !== null,
  });

  const revert = useMutation({
    mutationFn: (v: number) => revertKbPage(pid, id, v),
    onSuccess: async (p, v) => {
      await qc.invalidateQueries({ queryKey: qk.kb(pid) });
      notifyOk(t("Версия возвращена"), t("версия {from} → новая версия {to}", { from: v, to: p.version }));
      setConfirm(false);
      navigate(kbPageUrl(pid, id));
    },
  });

  // шапка есть и при загрузке, и при ошибке: путь «База знаний › <страница>» и заголовок «История»
  const header = <PageHeader object={page.data?.title} />;
  if (page.isError || versions.isError) {
    return (
      <Page header={header}>
        <ErrorState
          error={page.error ?? versions.error}
          onRetry={() => void (page.isError ? page.refetch() : versions.refetch())}
        />
      </Page>
    );
  }
  if (!page.data || !versions.data) {
    return (
      <Page header={header}>
        <LoadingState />
      </Page>
    );
  }

  const isCurrent = selected === current;
  return (
    <Page header={header}>
      {list.length === 0 ? (
        <EmptyState title={t("Версий нет")} description={t("У страницы пока нет сохранённых версий.")} />
      ) : (
        <div className="grid gap-6 lg:grid-cols-[320px_minmax(0,1fr)]">
          <ol aria-label={t("Версии")} className="m-0 flex list-none flex-col gap-1 p-0">
            {list.map((v) => (
              <li key={v.version} data-version={v.version}>
                <button
                  type="button"
                  aria-current={v.version === selected ? "true" : undefined}
                  onClick={() => setPicked(v.version)}
                  className={cn(
                    "flex w-full flex-col gap-0.5 rounded-md border border-border px-3 py-2 text-left text-sm",
                    v.version === selected ? "bg-accent" : "bg-transparent hover:bg-accent/50",
                  )}
                >
                  <span className="flex flex-wrap items-center gap-2">
                    <strong>{t("версия {n}", { n: v.version })}</strong>
                    {v.version === current ? <Badge variant="secondary">{t("текущая")}</Badge> : null}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {v.author} · {AUTHOR_LABEL[v.author_kind]} · <time title={v.created}>{ago(v.created)}</time>
                  </span>
                  {v.note ? <span className="text-xs">{v.note}</span> : null}
                </button>
              </li>
            ))}
          </ol>
          <section aria-label={t("Выбранная версия")} className="flex min-w-0 flex-col gap-3">
            {detail.isError ? (
              <ErrorState error={detail.error} />
            ) : !detail.data ? (
              <LoadingState />
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-3">
                  <h2 className="m-0 text-lg font-semibold">{detail.data.title}</h2>
                  <Badge variant="secondary">{t(KB_PAGE_KIND_LABEL[detail.data.kind])}</Badge>
                  <span className="flex-1" />
                  {isCurrent ? (
                    <span className="text-sm text-muted-foreground">{t("это текущая версия")}</span>
                  ) : (
                    <Button type="button" size="sm" onClick={() => setConfirm(true)}>
                      {t("Вернуть эту версию")}
                    </Button>
                  )}
                </div>
                <div className="rounded-md border border-border p-3">
                  <KbMarkdown pid={pid} text={detail.data.body} />
                </div>
              </>
            )}
          </section>
        </div>
      )}
      <ConfirmDialog
        open={confirm}
        title={t("Вернуть версию {n}?", { n: selected ?? "" })}
        text={t("Текст, заголовок и вид станут такими, как в этой версии; это будет записано как новая версия.")}
        confirmLabel={t("Вернуть", "version")}
        busy={revert.isPending}
        error={revert.error}
        onConfirm={() => selected !== null && revert.mutate(selected)}
        onClose={() => {
          setConfirm(false);
          revert.reset();
        }}
      />
    </Page>
  );
}
