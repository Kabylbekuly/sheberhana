import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { CircleAlertIcon, EllipsisIcon } from "lucide-react";
import type { ProjectOverview } from "@sheberhana/shared";
import { listProjectOverview, qk, setProjectArchived } from "../../api.ts";
import { cn } from "@/lib/utils";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter, CardHeader } from "@/components/ui/card";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  IconButton,
  Page,
  PageHeader,
  StatusBadge,
  SwitchField,
  notifyError,
  notifyOk,
} from "@/components/app";
import { ReadinessBlock } from "./Readiness.tsx";

const STATUSES = ["new", "work", "review", "hold", "done"] as const;
const GRID = "grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(320px,1fr))]";
const BUSY_HINT = "сначала остановите исполнителей";
const STACK_SHOWN = 5;

function ProjectCard({ p }: { p: ProjectOverview }) {
  const client = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const toggle = useMutation({
    mutationFn: (archived: boolean) => setProjectArchived(p.id, archived),
    onSuccess: (_data, archived) => {
      setConfirm(false);
      notifyOk(archived ? "Проект отключён" : "Проект возвращён");
      return client.invalidateQueries({ queryKey: qk.projects() });
    },
    onError: (err, archived) => {
      if (!archived) notifyError(err, "Не удалось вернуть проект");
    },
  });
  const busyRunners = p.runners > 0;
  const showCurrent = p.current_branch && p.current_branch !== p.main_branch;
  const stack = p.stack ?? [];
  const links = p.links ?? [];

  return (
    <li className="m-0 list-none p-0">
      <Card className={cn("h-full gap-3 py-4", p.archived && "opacity-60")}>
        <CardHeader className="gap-2 px-4">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <Link to={`/p/${p.id}`} className="mr-auto min-w-0 truncate text-base font-semibold text-foreground hover:underline">
              {p.name}
            </Link>
            {p.archived ? <Badge variant="secondary">отключён</Badge> : null}
            {p.review ? <Badge variant="outline">проверка</Badge> : null}
            {p.auto_merge ? <Badge variant="outline">автослияние</Badge> : null}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton label={`Действия с проектом ${p.name}`} icon={<EllipsisIcon />} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {p.archived ? (
                  <DropdownMenuItem disabled={toggle.isPending} onSelect={() => toggle.mutate(false)}>
                    Вернуть
                  </DropdownMenuItem>
                ) : (
                  <span title={busyRunners ? BUSY_HINT : undefined} className="block">
                    <DropdownMenuItem
                      variant="destructive"
                      disabled={busyRunners}
                      title={busyRunners ? BUSY_HINT : undefined}
                      onSelect={() => {
                        toggle.reset();
                        setConfirm(true);
                      }}
                    >
                      Отключить
                    </DropdownMenuItem>
                  </span>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <div className="truncate font-mono text-xs text-muted-foreground" title={p.path}>
            {p.path}
          </div>
          {p.description ? <p className="m-0 line-clamp-2 text-ui text-foreground">{p.description}</p> : null}
          {stack.length ? (
            <ul className="m-0 flex list-none flex-wrap gap-1 p-0" aria-label="Стек">
              {stack.slice(0, STACK_SHOWN).map((s) => (
                <li key={s} className="m-0 p-0">
                  <Badge variant="secondary">{s}</Badge>
                </li>
              ))}
              {stack.length > STACK_SHOWN ? (
                <li className="m-0 p-0" title={stack.slice(STACK_SHOWN).join(", ")}>
                  <Badge variant="outline">+{stack.length - STACK_SHOWN}</Badge>
                </li>
              ) : null}
            </ul>
          ) : null}
          {p.goal ? (
            <p className="m-0 truncate text-xs text-muted-foreground" title={p.goal}>
              Цель: <span className="text-foreground">{p.goal}</span>
            </p>
          ) : null}
          {links.length ? (
            <ul className="m-0 flex list-none flex-wrap gap-x-3 gap-y-0.5 p-0 text-xs">
              {links.map((l) => (
                <li key={`${l.label}|${l.url}`} className="m-0 p-0">
                  <a href={l.url} target="_blank" rel="noreferrer" className="text-primary underline-offset-2 hover:underline">
                    {l.label}
                  </a>
                </li>
              ))}
            </ul>
          ) : null}
        </CardHeader>
        <CardContent className="flex flex-col gap-2 px-4">
          {!p.path_exists ? (
            <Alert variant="destructive" role="alert" className="px-3 py-2">
              <CircleAlertIcon aria-hidden="true" />
              <AlertDescription>
                <span>
                  <strong>папка не найдена</strong> — поправьте путь в настройках
                </span>
              </AlertDescription>
            </Alert>
          ) : null}
          <div className="text-xs text-muted-foreground">
            ветка: <span className="font-mono text-foreground">{p.main_branch}</span>
            {showCurrent ? (
              <>
                {" "}
                · сейчас: <span className="font-mono text-foreground">{p.current_branch}</span>
              </>
            ) : null}
          </div>
          <ul className="m-0 flex list-none flex-wrap gap-x-3 gap-y-1 p-0">
            {p.counts.draft > 0 ? (
              <li className="flex items-center gap-1">
                <StatusBadge status="draft" />
                <span className="text-xs font-medium tabular-nums">{p.counts.draft}</span>
              </li>
            ) : null}
            {STATUSES.map((k) => (
              <li key={k} className="flex items-center gap-1">
                <StatusBadge status={k} />
                <span className="text-xs font-medium tabular-nums">{p.counts[k]}</span>
              </li>
            ))}
          </ul>
          <div className="text-xs text-muted-foreground">работают исполнители: {p.runners}</div>
          {p.readiness ? <ReadinessBlock pid={p.id} readiness={p.readiness} compact /> : null}
        </CardContent>
        {!p.archived ? (
          <CardFooter className="flex-wrap gap-2 px-4">
            <Button asChild variant="outline" size="sm">
              <Link to={`/p/${p.id}`}>Доска</Link>
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link to={`/p/${p.id}/day`}>День</Link>
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link to={`/p/${p.id}/kb`}>База знаний</Link>
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link to={`/projects/${p.id}/edit`}>Настройки</Link>
            </Button>
          </CardFooter>
        ) : null}
      </Card>
      <ConfirmDialog
        open={confirm}
        title="Отключить проект?"
        text={`Отключить проект «${p.name}»? Он пропадёт из списка и шапки. Репозиторий и задачи не трогаются, проект можно вернуть`}
        confirmLabel="Отключить"
        danger
        busy={toggle.isPending}
        error={toggle.error}
        onConfirm={() => toggle.mutate(true)}
        onClose={() => setConfirm(false)}
      />
    </li>
  );
}

function CardsSkeleton() {
  return (
    <div role="status" aria-live="polite" className={GRID}>
      {Array.from({ length: 3 }, (_, i) => (
        <Skeleton key={i} aria-hidden="true" className="h-40 w-full" />
      ))}
      <span className="text-xs text-muted-foreground">загрузка…</span>
    </div>
  );
}

export function ProjectsPage() {
  const [showArchived, setShowArchived] = useState(false);
  const q = useQuery({
    queryKey: qk.projectOverview(showArchived),
    queryFn: () => listProjectOverview(showArchived),
  });
  const projects = q.data ?? [];
  const connect = (
    <Button asChild>
      <Link to="/projects/new">Подключить проект</Link>
    </Button>
  );

  return (
    <Page
      header={
        <PageHeader
          actions={
            <>
              <SwitchField label="Показать отключённые" checked={showArchived} onCheckedChange={setShowArchived} />
              {connect}
            </>
          }
        />
      }
    >
      {q.isPending ? <CardsSkeleton /> : null}
      {q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : null}
      {q.isSuccess && projects.length === 0 ? <EmptyState title="Проектов нет, подключите первый." action={connect} /> : null}
      {q.isSuccess && projects.length > 0 ? (
        <ul className={cn("m-0 list-none p-0", GRID)}>
          {projects.map((p) => (
            <ProjectCard key={p.id} p={p} />
          ))}
        </ul>
      ) : null}
    </Page>
  );
}
