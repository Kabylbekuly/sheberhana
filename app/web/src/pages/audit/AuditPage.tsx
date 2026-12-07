import { useMemo, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { ShieldCheckIcon, TriangleAlertIcon } from "lucide-react";
import type { AuditEntry } from "@sheberhana/shared";
import { EmptyState, ErrorState, InlineError, LoadingState, Page, PageHeader, SelectField } from "@/components/app";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { listAudit, listProjects, qk, verifyAudit, type AuditFilter } from "../../api.ts";

/** Кто: `owner` → «Владелец», `mcp` → «Внешний ИИ», `agent:имя` → «имя», `automation:3` → «Автоматизация 3». */
export function actorLabel(actor: string): string {
  if (actor === "owner") return t("Владелец");
  if (actor === "mcp") return t("Внешний ИИ");
  if (actor === "system") return t("Сервис");
  if (actor.startsWith("agent:")) return actor.slice("agent:".length);
  if (actor.startsWith("automation:")) return t("Автоматизация {n}", { n: actor.slice("automation:".length) });
  return actor;
}

const TASK_ID = /^[A-Z][A-Z0-9]*-\d+-[A-Z0-9_-]+$/;

/** Ссылка цели записи на страницу сайта; цель без страницы — `null`. */
export function targetUrl(target: string, pid: number | null): string | null {
  const m = /^([a-z_]+):(\d+)$/.exec(target);
  if (m) {
    const [, kind, id] = m;
    if (kind === "project") return `/p/${id}`;
    if (kind === "agent") return `/agents/${id}`;
    if (pid === null) return null;
    if (kind === "plan") return `/p/${pid}/plans/${id}`;
    if (kind === "kb") return `/p/${pid}/kb/${id}`;
    if (kind === "kb_question") return `/p/${pid}/kb/questions#q-${id}`;
    if (kind === "orchestra") return `/p/${pid}/orchestras/${id}`;
    return null;
  }
  const task = target.split("/")[0] ?? "";
  if (pid !== null && TASK_ID.test(task)) return `/p/${pid}/tasks/${encodeURIComponent(task)}`;
  return null;
}

/** Состояние цепочки хешей над лентой. */
function ChainState() {
  const v = useQuery({ queryKey: qk.auditVerify(), queryFn: verifyAudit });
  if (v.isPending) return <LoadingState text={t("Проверяю цепочку журнала…")} rows={1} />;
  if (v.isError) return <InlineError error={v.error} title={t("Не удалось проверить цепочку журнала")} />;
  if (v.data.ok)
    return (
      <p
        data-chain="ok"
        className="m-0 flex items-center gap-2 rounded-md border border-success/50 bg-success/10 px-3 py-1.5 text-sm text-success"
      >
        <ShieldCheckIcon className="size-4 shrink-0" aria-hidden="true" />
        {t("Цепочка цела, проверено записей: {n}", { n: v.data.checked })}
      </p>
    );
  return (
    <p
      role="alert"
      data-chain="broken"
      className="m-0 flex items-start gap-2 rounded-md border border-destructive/60 bg-destructive/10 px-3 py-1.5 text-sm text-destructive"
    >
      <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <span>
        {t("Цепочка нарушена на записи №{at}: её или запись до неё изменили в базе в обход сервиса. Проверено записей: {n}.", {
          at: v.data.broken_at ?? "?",
          n: v.data.checked,
        })}
      </span>
    </p>
  );
}

function Row({ e, projectName }: { e: AuditEntry; projectName: string | null }) {
  const url = targetUrl(e.target, e.project_id);
  return (
    <li data-audit-id={e.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-3 py-2 text-sm">
      <span className="w-36 shrink-0 text-xs text-muted-foreground tabular-nums">{e.at}</span>
      <span className="w-32 shrink-0 truncate font-medium" title={e.actor}>
        {actorLabel(e.actor)}
      </span>
      <code className="shrink-0 font-mono text-xs">{e.action}</code>
      <span className="min-w-0 flex-1 truncate">
        {e.target === "" ? null : url ? <Link to={url}>{e.target}</Link> : <span>{e.target}</span>}
      </span>
      {projectName ? <span className="shrink-0 text-xs text-muted-foreground">{projectName}</span> : null}
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{t("№{id}", { id: e.id })}</span>
    </li>
  );
}

const ACTORS = ["owner", "mcp", "system"];

/** «Журнал»: кто что сделал — лента записей audit_log с фильтром по проекту и исполнителю. */
export function AuditPage() {
  const [project, setProject] = useState("");
  const [actor, setActor] = useState("");
  const [seen, setSeen] = useState<string[]>([]);
  const filter: AuditFilter = {
    ...(project ? { project: Number(project) } : {}),
    ...(actor ? { actor } : {}),
  };
  const projects = useQuery({ queryKey: qk.projects(), queryFn: listProjects });
  const q = useInfiniteQuery({
    queryKey: qk.audit(filter),
    queryFn: ({ pageParam }) => listAudit(filter, pageParam),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (p) => p.next_before ?? undefined,
  });
  const items = useMemo(() => q.data?.pages.flatMap((p) => p.items) ?? [], [q.data]);
  const nextError = q.isFetchNextPageError ? q.error : null;

  // исполнители из ленты копятся, чтобы выбор не пропадал при фильтрации
  const loaded = items.map((i) => i.actor).filter((a) => !ACTORS.includes(a));
  if (loaded.some((a) => !seen.includes(a))) setSeen([...new Set([...seen, ...loaded])].sort());
  const names = new Map((projects.data ?? []).map((p) => [p.id, p.name]));

  return (
    <Page header={<PageHeader />}>
      <div className="flex max-w-5xl flex-col gap-4">
        <ChainState />
        <div className="flex flex-wrap items-end gap-3">
          <div className="w-56">
            <SelectField
              label={t("Проект")}
              size="sm"
              value={project}
              onValueChange={(v) => setProject(v)}
              options={[
                { value: "", label: t("Все проекты") },
                ...(projects.data ?? []).map((p) => ({ value: String(p.id), label: p.name })),
              ]}
            />
          </div>
          <div className="w-56">
            <SelectField
              label={t("Кто")}
              size="sm"
              value={actor}
              onValueChange={(v) => setActor(v)}
              options={[
                { value: "", label: t("Все") },
                ...[...ACTORS, ...seen].map((a) => ({ value: a, label: actorLabel(a) })),
              ]}
            />
          </div>
          {project || actor ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setProject("");
                setActor("");
              }}
            >
              {t("Сбросить")}
            </Button>
          ) : null}
        </div>
        {q.isPending ? (
          <LoadingState text={t("Загрузка журнала…")} />
        ) : !q.data ? (
          // ошибка подгрузки следующей страницы списка не прячет — она ниже, у кнопки
          <ErrorState error={q.error} title={t("Не удалось загрузить журнал")} onRetry={() => void q.refetch()} />
        ) : items.length === 0 ? (
          <EmptyState
            className="rounded-md border border-dashed border-border"
            title={project || actor ? t("Под фильтр ничего не подошло") : t("Журнал пуст")}
            description={t("Здесь появляются действия владельца, исполнителей, автоматизаций и внешних ИИ.")}
          />
        ) : (
          <>
            <ul aria-label={t("Записи журнала")} className="m-0 list-none divide-y divide-border rounded-lg border border-border p-0">
              {items.map((e) => (
                <Row key={e.id} e={e} projectName={e.project_id === null ? null : (names.get(e.project_id) ?? null)} />
              ))}
            </ul>
            {nextError ? <InlineError error={nextError} title={t("Не удалось подгрузить записи")} /> : null}
            {q.hasNextPage ? (
              <Button
                variant="outline"
                size="sm"
                className="self-start"
                disabled={q.isFetchingNextPage}
                aria-busy={q.isFetchingNextPage || undefined}
                onClick={() => void q.fetchNextPage()}
              >
                {t("Показать ещё")}
              </Button>
            ) : null}
          </>
        )}
      </div>
    </Page>
  );
}
