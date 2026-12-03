import { useMemo, useState } from "react";
import { Link, Navigate, useParams, useSearchParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArchiveIcon } from "lucide-react";
import type { Idea } from "@sheberhana/shared";
import { archiveIdea, listIdeas, listProjects, qk, unarchiveIdea } from "../../api.ts";
import { ago, money } from "../../format.ts";
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  Page,
  PageHeader,
  SelectField,
  notifyError,
  notifyOk,
} from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { loadLastProject } from "../../layout/project.ts";
import { NewIdeaDialog, isIdeaDepth } from "./NewIdeaDialog.tsx";
import {
  IDEA_ARCHIVE_CONFIRM,
  IDEA_GROUPS,
  IDEA_KINDS,
  IDEA_STEPS,
  ideaArchivedLine,
  ideaBadge,
  ideaGroup,
  ideaKind,
  ideaLine,
  ideaStep,
  ideaUrl,
  isIdeaKind,
  type IdeaTone,
} from "./labels.ts";

/** Старые адреса `/p/:pid/chats`, `/p/:pid/orchestras`, `/p/:pid/plans` — на «Идеи» с фильтром по проекту. */
export function IdeasRedirect() {
  const pid = useParams().pid;
  const project = pid && /^\d+$/.test(pid) ? `?project=${pid}` : "";
  return <Navigate to={`/ideas${project}`} replace />;
}

const TONE: Record<IdeaTone, { variant: "default" | "secondary" | "destructive" | "outline"; className?: string }> = {
  attention: { variant: "default" },
  failed: { variant: "destructive" },
  live: { variant: "outline" },
  muted: { variant: "secondary", className: "text-muted-foreground" },
};

const AUTHOR: Record<string, string> = { owner: "Вы", orchestrator: "Оркестр", system: "Сервис" };

/** Полоса этапов: пройденные и текущий закрашены; у сбоя текущий — красный. */
function StageBar({ idea }: { idea: Idea }) {
  const at = ideaStep(idea);
  const broken = idea.stage === "failed";
  const stopped = idea.stage === "stopped";
  return (
    <ol
      className="m-0 flex list-none gap-0.5 p-0"
      aria-label={`Этап: ${IDEA_STEPS[at]}${broken ? " · сбой" : stopped ? " · остановлена" : ""}`}
      data-part="stages"
    >
      {IDEA_STEPS.map((s, n) => (
        <li
          key={s}
          title={s}
          aria-current={n === at ? "step" : undefined}
          className={cn(
            "h-1.5 w-6 rounded-full",
            n < at || (n === at && idea.stage === "done")
              ? "bg-primary"
              : n === at
                ? broken
                  ? "bg-destructive"
                  : stopped
                    ? "bg-muted-foreground"
                    : "bg-primary/60"
                : "bg-muted",
          )}
        >
          <span className="sr-only">{s}</span>
        </li>
      ))}
    </ol>
  );
}

function Roles({ idea }: { idea: Idea }) {
  if (idea.roles.length === 0) return null;
  const shown = idea.roles.slice(0, 3).map((r) => r.title);
  const more = idea.roles.length - shown.length;
  return (
    <span title={idea.roles.map((r) => r.title).join(", ")} data-part="roles">
      {shown.join(", ")}
      {more > 0 ? ` +${more}` : ""}
    </span>
  );
}

/**
 * Подтверждение «В архив». Успех — закрыть и обновить идеи и счётчики меню (всё под префиксом панели);
 * отказ сервиса (409: по идее работает агент) — его текст в окне, идея остаётся.
 */
export function ArchiveIdeaDialog({ idea, open, onClose }: { idea: Idea; open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const archive = useMutation({
    mutationFn: () => archiveIdea(idea.key),
    onSuccess: () => {
      notifyOk("Идея в архиве", idea.title);
      onClose();
      void qc.invalidateQueries({ queryKey: qk.dashboard() });
    },
  });
  return (
    <ConfirmDialog
      open={open}
      title={`В архив: «${idea.title}»?`}
      text={IDEA_ARCHIVE_CONFIRM}
      confirmLabel="В архив"
      busy={archive.isPending}
      error={archive.error}
      onConfirm={() => archive.mutate()}
      onClose={() => {
        archive.reset();
        onClose();
      }}
    />
  );
}

/** «Вернуть» архивную идею: сразу, без подтверждения — ничего не теряется. */
export function UnarchiveIdeaButton({ idea, size = "sm" }: { idea: Idea; size?: "sm" | "default" }) {
  const qc = useQueryClient();
  const restore = useMutation({
    mutationFn: () => unarchiveIdea(idea.key),
    onSuccess: () => {
      notifyOk("Идея возвращена из архива", idea.title);
      void qc.invalidateQueries({ queryKey: qk.dashboard() });
    },
    onError: (e) => notifyError(e, "Не удалось вернуть идею"),
  });
  return (
    <Button
      variant="outline"
      size={size}
      disabled={restore.isPending}
      aria-busy={restore.isPending || undefined}
      onClick={() => restore.mutate()}
      data-part="unarchive"
    >
      {restore.isPending ? "Вернуть …" : "Вернуть"}
    </Button>
  );
}

function IdeaRow({ idea, onArchive }: { idea: Idea; onArchive: (i: Idea) => void }) {
  const badge = ideaBadge(idea);
  const tone = TONE[badge.tone];
  const line = ideaLine(idea);
  const author = line && idea.last && line.label === idea.last.author
    ? (AUTHOR[line.label] ?? idea.roles.find((r) => r.key === line.label)?.title ?? line.label)
    : line?.label;
  const archived = ideaArchivedLine(idea);
  const waiting = idea.waiting !== null && archived === null;
  return (
    <li>
      <Card
        className={cn("gap-2 py-3", waiting && "border-primary bg-primary/5", archived && "bg-muted/40 opacity-80")}
        data-idea={idea.key}
        data-waiting={waiting || undefined}
        data-archived={archived ? true : undefined}
      >
        <CardContent className="flex flex-col gap-2 px-4 sm:flex-row sm:items-start sm:gap-4">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <Badge variant="outline" className="text-muted-foreground" data-part="project">
                {idea.project_name}
              </Badge>
              <Link
                to={ideaUrl(idea)}
                className="min-w-0 text-base font-semibold underline-offset-4 [overflow-wrap:anywhere] hover:underline"
                data-part="title"
              >
                {idea.title}
              </Link>
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <StageBar idea={idea} />
              <Badge variant={tone.variant} className={tone.className} data-part="badge" data-tone={badge.tone}>
                {badge.text}
              </Badge>
            </div>
            {line ? (
              <p className="m-0 line-clamp-2 text-sm [overflow-wrap:anywhere]" data-part="line">
                <span className="text-muted-foreground">{author}: </span>
                {line.text}
              </p>
            ) : null}
          </div>
          <div
            className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums sm:max-w-64 sm:flex-col sm:items-end sm:text-right"
            data-part="meta"
          >
            <Roles idea={idea} />
            <span data-part="cost" title="Полная цена: чат, оркестр, план и задачи">
              {money(idea.cost_total)}
            </span>
            {idea.tasks_total > 0 ? (
              <span data-part="merged">
                влито {idea.tasks_merged} из {idea.tasks_total}
              </span>
            ) : null}
            <span>обновлён {ago(idea.updated)}</span>
            {archived ? (
              <span className="flex items-center gap-2" data-part="archived">
                <span>{archived}</span>
                <UnarchiveIdeaButton idea={idea} />
              </span>
            ) : (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`В архив: ${idea.title}`}
                title="В архив"
                onClick={() => onArchive(idea)}
                data-part="archive"
              >
                <ArchiveIcon />
              </Button>
            )}
          </div>
        </CardContent>
      </Card>
    </li>
  );
}

/**
 * Раздел «Идеи» (`/ideas`): чаты, оркестры, планы и быстрые задачи всех проектов одной строкой на идею —
 * группы «Ждёт вас», «Идёт», «Готово»; фильтры по проекту и виду хранятся в адресе.
 * «Список: Архив» (`?show=archive`) — архивные идеи одной группой «В архиве», приглушённые, с «Вернуть».
 */
export function IdeasPage() {
  const [params, setParams] = useSearchParams();
  const [open, setOpen] = useState(false);
  const [archiving, setArchiving] = useState<Idea | null>(null);
  const inArchive = params.get("show") === "archive";
  const active = useQuery({ queryKey: qk.ideas(), queryFn: () => listIdeas(), refetchInterval: 30_000, enabled: !inArchive });
  const archivedQ = useQuery({ queryKey: qk.archivedIdeas(), queryFn: () => listIdeas({ archived: true }), enabled: inArchive });
  const ideas = inArchive ? archivedQ : active;
  const projects = useQuery({ queryKey: qk.projects(), queryFn: listProjects });

  const rawProject = params.get("project");
  const project = rawProject && /^\d+$/.test(rawProject) ? Number(rawProject) : null;
  const rawKind = params.get("kind");
  const kind = isIdeaKind(rawKind) ? rawKind : null;
  const filtered = project !== null || kind !== null || inArchive;
  // `?new=plan` (палитра «Новый план») — сразу открыть окно новой идеи с этой глубиной
  const rawNew = params.get("new");
  const asked = isIdeaDepth(rawNew) ? rawNew : null;

  function closeDialog() {
    setOpen(false);
    if (asked !== null) setFilter("new", "");
  }

  function setFilter(key: "project" | "kind" | "new" | "show", value: string) {
    setParams(
      (cur) => {
        const next = new URLSearchParams(cur);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );
  }

  const live = useMemo(() => (projects.data ?? []).filter((p) => !p.archived), [projects.data]);
  const projectOptions = [
    { value: "", label: "Все проекты" },
    ...live.map((p) => ({ value: String(p.id), label: p.name })),
    // проект из адреса, которого нет среди открытых (архив или ещё грузится), — чтобы выбор не сбрасывался
    ...(project !== null && !live.some((p) => p.id === project)
      ? [{ value: String(project), label: projects.data?.find((p) => p.id === project)?.name ?? `Проект ${project}` }]
      : []),
  ];

  const shown = (ideas.data ?? []).filter((i) => (project === null || i.project_id === project) && (kind === null || ideaKind(i) === kind));
  const lastProject = loadLastProject();

  const header = (
    <PageHeader
      actions={
        <Button onClick={() => setOpen(true)} disabled={!projects.data || live.length === 0}>
          Новая идея
        </Button>
      }
    />
  );

  return (
    <Page header={header}>
      <div className="flex flex-wrap items-end gap-3" role="group" aria-label="Фильтры идей">
        <div className="w-56 max-w-full">
          <SelectField label="Проект" size="sm" options={projectOptions} value={project === null ? "" : String(project)} onChange={(e) => setFilter("project", e.target.value)} />
        </div>
        <div className="w-56 max-w-full">
          <SelectField
            label="Вид"
            size="sm"
            options={[{ value: "", label: "Все виды" }, ...IDEA_KINDS]}
            value={kind ?? ""}
            onChange={(e) => setFilter("kind", e.target.value)}
          />
        </div>
        <div className="w-56 max-w-full">
          <SelectField
            label="Список"
            size="sm"
            options={[
              { value: "", label: "Актуальные" },
              { value: "archive", label: "Архив" },
            ]}
            value={inArchive ? "archive" : ""}
            onChange={(e) => setFilter("show", e.target.value)}
          />
        </div>
        {filtered ? (
          <Button variant="ghost" size="sm" onClick={() => setParams({}, { replace: true })}>
            Сбросить фильтры
          </Button>
        ) : null}
      </div>

      {ideas.isPending ? <LoadingState rows={4} /> : null}
      {ideas.error ? <ErrorState error={ideas.error} title="Не удалось загрузить идеи" onRetry={() => void ideas.refetch()} /> : null}

      {inArchive && ideas.data && ideas.data.length === 0 ? (
        <EmptyState
          title="В архиве пусто"
          description="Ненужную идею можно убрать сюда кнопкой «В архив» на её строке — чат, план, задачи и расход сохранятся."
          action={
            <Button variant="outline" onClick={() => setFilter("show", "")}>
              К актуальным
            </Button>
          }
        />
      ) : null}

      {!inArchive && ideas.data && ideas.data.length === 0 ? (
        <EmptyState
          title="Идей пока нет"
          description="Нажмите «Новая идея»: роли обсудят её в чате и подготовят итог, или lead сразу напишет план, или техлид сделает одну задачу. Например: «сделать вход в сайт по коду из письма вместо пароля»."
          action={
            live.length > 0 ? <Button onClick={() => setOpen(true)}>Новая идея</Button> : null
          }
        />
      ) : null}

      {ideas.data && ideas.data.length > 0 && shown.length === 0 ? (
        <EmptyState
          title="Под эти фильтры идей нет"
          description="Выберите другой проект или вид — или сбросьте фильтры."
          action={
            <Button variant="outline" onClick={() => setParams({}, { replace: true })}>
              Сбросить фильтры
            </Button>
          }
        />
      ) : null}

      {inArchive && shown.length > 0 ? (
        <section className="flex flex-col gap-2" aria-labelledby="ideas-archived" data-group="archived">
          <h3 id="ideas-archived" className="m-0 flex items-baseline gap-2 text-sm font-semibold">
            В архиве
            <span className="text-xs font-normal text-muted-foreground tabular-nums">{shown.length}</span>
          </h3>
          <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="В архиве">
            {shown.map((i) => (
              <IdeaRow key={i.key} idea={i} onArchive={setArchiving} />
            ))}
          </ul>
        </section>
      ) : null}

      {!inArchive && shown.length > 0
        ? IDEA_GROUPS.map((g) => {
            const items = shown.filter((i) => ideaGroup(i) === g.id);
            if (items.length === 0) return null;
            return (
              <section key={g.id} className="flex flex-col gap-2" aria-labelledby={`ideas-${g.id}`} data-group={g.id}>
                <h3 id={`ideas-${g.id}`} className="m-0 flex items-baseline gap-2 text-sm font-semibold">
                  {g.title}
                  <span className="text-xs font-normal text-muted-foreground tabular-nums">{items.length}</span>
                </h3>
                <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label={g.title}>
                  {items.map((i) => (
                    <IdeaRow key={i.key} idea={i} onArchive={setArchiving} />
                  ))}
                </ul>
              </section>
            );
          })
        : null}

      {archiving ? <ArchiveIdeaDialog key={archiving.key} idea={archiving} open onClose={() => setArchiving(null)} /> : null}

      <NewIdeaDialog
        open={open || asked !== null}
        onClose={closeDialog}
        projects={live}
        defaultProject={project ?? lastProject}
        defaultDepth={asked ?? "chat"}
      />
    </Page>
  );
}
