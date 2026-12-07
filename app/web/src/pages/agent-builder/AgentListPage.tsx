import { useEffect, useId, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { ChevronDownIcon, ChevronRightIcon, RotateCcwIcon } from "lucide-react";
import { AgentLevelSchema, LEVEL_LABELS, ROLE_RIGHTS } from "@sheberhana/shared";
import type { Agent, AgentLevel, AgentRole } from "@sheberhana/shared";
import type { Model, Role } from "@sheberhana/shared";
import {
  archiveAgent,
  installAgentPreset,
  installAllAgentPresets,
  listAgentPresets,
  listAgents,
  listModels,
  listRoles,
  qk,
  restoreAgent,
} from "../../api.ts";
import type { AgentPresetView } from "../../api.ts";
import { money, tokens } from "../../format.ts";
import { ConfirmDialog, EmptyState, ErrorState, InlineError, LoadingState, Page, PageHeader, SelectField, notifyOk } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { t } from "@/i18n";
import { LevelBadge } from "./LevelBadge.tsx";
import { TIER_LABEL, sortRoles } from "./BatchForm.tsx";
import { shortModel } from "../roles/RolesPage.tsx";

const ROLE_ORDER: AgentRole[] = ["worker", "reviewer", "lead"];
const GROUP_TITLE: Record<AgentRole, string> = { worker: t("Исполнители"), reviewer: t("Проверяющие"), lead: "Lead" };

/** Что роли разрешено, коротко — из флагов `ROLE_RIGHTS`. */
export function rightsShort(role: AgentRole): string {
  const r = ROLE_RIGHTS[role];
  const parts: string[] = [];
  if (r.edit) parts.push(t("правит код"));
  if (r.commands) parts.push(t("запускает команды"));
  if (r.decide) parts.push(t("одобряет или возвращает"));
  if (r.create_tasks) parts.push(t("заводит задачи"));
  return parts.length > 0 ? parts.join(", ") : t("только читает");
}

function groupByRole<T extends { role: AgentRole }>(items: T[]): [AgentRole, T[]][] {
  return ROLE_ORDER.map((role) => [role, items.filter((i) => i.role === role)] as [AgentRole, T[]]).filter(([, rows]) => rows.length > 0);
}

function Groups<T extends { role: AgentRole }>({ items, render }: { items: T[]; render: (item: T) => ReactNode }) {
  return (
    <div className="flex flex-col gap-5">
      {groupByRole(items).map(([role, rows]) => (
        <section key={role} className="flex flex-col gap-2" aria-label={GROUP_TITLE[role]}>
          <h3 className="m-0 text-sm font-semibold">
            {GROUP_TITLE[role]} <span className="font-normal text-muted-foreground tabular-nums">{rows.length}</span>
          </h3>
          <ul className="m-0 grid list-none gap-3 p-0 sm:grid-cols-2 xl:grid-cols-3">{rows.map(render)}</ul>
        </section>
      ))}
    </div>
  );
}

function ceiling(usd: number | undefined, tok: number | undefined): string {
  const parts: string[] = [];
  if (usd !== undefined) parts.push(money(usd));
  if (tok !== undefined) parts.push(t("{n} токенов", { n: tokens(tok) }));
  return parts.length > 0 ? parts.join(" · ") : t("нет");
}

function PresetCard({ preset, installed }: { preset: AgentPresetView; installed: Agent | undefined }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const add = useMutation({
    mutationFn: () => installAgentPreset(preset.key),
    onSuccess: async (a) => {
      await Promise.all([client.invalidateQueries({ queryKey: qk.agents() }), client.invalidateQueries({ queryKey: qk.agentPresets() })]);
      notifyOk(t("Агент добавлен"), a.name);
    },
  });
  const done = preset.installed || add.isSuccess;
  const link = installed ?? add.data;

  return (
    <li>
      <Card role="group" aria-label={preset.title} className="h-full gap-2 py-3">
        <CardHeader className="gap-1 px-3">
          <CardTitle className="flex flex-wrap items-center gap-2 text-sm">
            {preset.title}
            <LevelBadge level={preset.level} />
          </CardTitle>
          <p className="m-0 font-mono text-xs text-muted-foreground">{preset.name}</p>
        </CardHeader>
        <CardContent className="flex flex-1 flex-col gap-2 px-3 text-xs">
          <p className="m-0">
            <span className="text-muted-foreground">{t("Когда брать: ")}</span>
            {preset.summary}
          </p>
          <p className="m-0">
            <span className="text-muted-foreground">{t("Модель: ")}</span>
            <span className="font-mono">{preset.engine} / {preset.model ?? t("по умолчанию")}</span>
          </p>
          <p className="m-0">
            <span className="text-muted-foreground">{t("Потолок: ")}</span>
            {money(preset.budget_usd)}
          </p>
          <div className="flex flex-col items-start gap-1">
            <Button variant="link" size="sm" className="h-auto p-0 text-xs" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
              {open ? t("Скрыть инструкцию") : t("Показать инструкцию")}
            </Button>
            {open ? (
              <pre id={bodyId} className="m-0 max-w-full whitespace-pre-wrap break-words rounded-md border border-border bg-muted/50 p-2 font-mono text-xs">
                {preset.instruction}
              </pre>
            ) : null}
          </div>
          <InlineError error={add.error} title={t("Не удалось добавить")} />
          <div className="mt-auto flex items-center gap-2 pt-1">
            {done ? (
              <>
                <Button size="sm" variant="secondary" disabled>
                  {t("Добавлен")}
                </Button>
                {link ? (
                  <Button asChild size="sm" variant="link">
                    <Link to={`/agents/${link.id}`}>{t("Открыть")}</Link>
                  </Button>
                ) : null}
              </>
            ) : (
              <Button size="sm" variant="outline" onClick={() => add.mutate()} disabled={add.isPending} aria-busy={add.isPending || undefined}>
                {t("Добавить")}
              </Button>
            )}
          </div>
        </CardContent>
      </Card>
    </li>
  );
}

function PresetsTab({ agents, archived, noOwn }: { agents: Agent[]; archived: Agent[]; noOwn: boolean }) {
  const client = useQueryClient();
  const q = useQuery({ queryKey: qk.agentPresets(), queryFn: listAgentPresets });
  const [role, setRole] = useState<AgentRole | "">("");
  const [level, setLevel] = useState<AgentLevel | "">("");
  const all = useMutation({
    mutationFn: installAllAgentPresets,
    onSuccess: async (r) => {
      await Promise.all([client.invalidateQueries({ queryKey: qk.agents() }), client.invalidateQueries({ queryKey: qk.agentPresets() })]);
      notifyOk(r.created.length > 0 ? t("Добавлено агентов: {n}", { n: r.created.length }) : t("Все готовые агенты уже добавлены"));
    },
  });

  const shown = (q.data ?? []).filter((p) => (role === "" || p.role === role) && (level === "" || p.level === level));
  const byName = new Map([...archived, ...agents].map((a) => [a.name, a]));

  return (
    <div className="flex flex-col gap-4">
      {noOwn ? (
        <div role="region" aria-label={t("Первые агенты")} className="flex flex-wrap items-center gap-3 rounded-md border border-border bg-muted/50 px-3 py-2">
          <p className="m-0 flex-1 text-ui">{t("Выберите готовых агентов — их можно доработать после добавления")}</p>
          <Button size="sm" onClick={() => all.mutate()} disabled={all.isPending || !q.isSuccess} aria-busy={all.isPending || undefined}>
            {t("Добавить всех")}
          </Button>
          <InlineError error={all.error} title={t("Не удалось добавить")} />
        </div>
      ) : null}
      {q.isPending ? <LoadingState /> : null}
      {q.isError ? <ErrorState error={q.error} title={t("Не удалось загрузить готовых агентов")} onRetry={() => void q.refetch()} /> : null}
      {q.isSuccess ? (
        <>
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-44">
              <SelectField
                label={t("Роль")}
                value={role}
                onValueChange={(v) => setRole(v as AgentRole | "")}
                options={[{ value: "", label: t("все", "filter") }, ...ROLE_ORDER.map((r) => ({ value: r, label: GROUP_TITLE[r] }))]}
              />
            </div>
            <div className="w-44">
              <SelectField
                label={t("Уровень")}
                value={level}
                onValueChange={(v) => setLevel((AgentLevelSchema.safeParse(v).data ?? "") as AgentLevel | "")}
                options={[{ value: "", label: t("все", "filter") }, ...AgentLevelSchema.options.map((l) => ({ value: l, label: t(LEVEL_LABELS[l]) }))]}
              />
            </div>
            {!noOwn && q.data.some((p) => !p.installed) ? (
              <Button size="sm" variant="outline" onClick={() => all.mutate()} disabled={all.isPending} aria-busy={all.isPending || undefined}>
                {t("Добавить всех")}
              </Button>
            ) : null}
          </div>
          {!noOwn ? <InlineError error={all.error} title={t("Не удалось добавить")} /> : null}
          {shown.length === 0 ? (
            <EmptyState title={t("Нет готовых агентов")} description={t("Под выбранные роль и уровень ничего не подошло.")} />
          ) : (
            <Groups items={shown} render={(p) => <PresetCard key={p.key} preset={p} installed={byName.get(p.name)} />} />
          )}
        </>
      ) : null}
    </div>
  );
}

function archivedDate(at: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(at);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : at;
}

function AgentCard({
  agent: a,
  role,
  models,
  onDelete,
}: {
  agent: Agent;
  role?: Role | undefined;
  models: Model[];
  onDelete: (agent: Agent) => void;
}) {
  const catalog = a.model ? models.find((m) => m.model_id === a.model || m.name === a.model) : undefined;
  // с ролью заголовок — «Роль · Модель», имя агента мелко под ним; без роли заголовок — имя
  const title = role ? `${role.title} · ${a.model ? shortModel(catalog, a.model) : t("модель по умолчанию")}` : a.name;
  return (
    <li>
      {/* вся карточка ведёт на страницу агента: ссылка с именем растянута на карточку (after:), кнопки поверх — z-10 */}
      <Card role="group" aria-label={a.name} className="relative h-full gap-2 py-3">
        <CardHeader className="gap-1 px-3">
          <CardTitle className="flex flex-wrap items-center gap-2 text-sm">
            <Link to={`/agents/${a.id}`} className="text-foreground after:absolute after:inset-0 after:content-[''] hover:underline">
              {title}
            </Link>
            {catalog?.tier ? (
              <Badge variant="outline" data-tier={catalog.tier} title={t("Уровень модели")}>
                {TIER_LABEL[catalog.tier]}
              </Badge>
            ) : null}
            <LevelBadge level={a.level} />
          </CardTitle>
          {role ? <p className="m-0 font-mono text-xs text-muted-foreground">{a.name}</p> : null}
        </CardHeader>
        <CardContent className="flex flex-1 flex-col gap-2 px-3 text-xs">
          <p className="m-0 font-mono">
            {a.engine} / {a.model ?? <span className="font-sans text-muted-foreground">{t("по умолчанию")}</span>}
          </p>
          <p className="m-0">
            <span className="text-muted-foreground">{t("Потолок: ")}</span>
            {ceiling(a.budget_usd, a.budget_tokens)}
          </p>
          <p className="m-0">
            <span className="text-muted-foreground">{t("Разрешено: ")}</span>
            {rightsShort(a.role)}
          </p>
          <div className="relative z-10 mt-auto flex flex-wrap items-center gap-2 pt-1">
            <Button asChild size="sm" variant="outline">
              <Link to={`/agents/${a.id}/edit`}>{t("Доработать")}</Link>
            </Button>
            <Button asChild size="sm" variant="ghost">
              <Link to={`/agents/new?copy=${a.id}`}>{t("Создать копию")}</Link>
            </Button>
            <Button asChild size="sm" variant="ghost">
              <Link to={`/agents/${a.id}`}>{t("Открыть")}</Link>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="text-muted-foreground hover:text-destructive"
              onClick={() => onDelete(a)}
            >
              {t("Удалить")}
            </Button>
          </div>
        </CardContent>
      </Card>
    </li>
  );
}

function ArchivedAgentCard({ agent: a, role, models }: { agent: Agent; role?: Role | undefined; models: Model[] }) {
  const client = useQueryClient();
  const catalog = a.model ? models.find((m) => m.model_id === a.model || m.name === a.model) : undefined;
  const title = role ? `${role.title} · ${a.model ? shortModel(catalog, a.model) : t("модель по умолчанию")}` : a.name;
  const restore = useMutation({
    mutationFn: () => restoreAgent(a.id),
    onSuccess: async (restored) => {
      await Promise.all([
        client.invalidateQueries({ queryKey: qk.agents() }),
        client.invalidateQueries({ queryKey: qk.agentPresets() }),
      ]);
      notifyOk(t("Агент возвращён"), restored.name);
    },
  });

  return (
    <li>
      <Card role="group" aria-label={a.name} data-archived="true" className="relative h-full gap-2 bg-muted/30 py-3 opacity-70">
        <CardHeader className="gap-1 px-3">
          <CardTitle className="flex flex-wrap items-center gap-2 text-sm">
            <Link to={`/agents/${a.id}`} className="text-foreground after:absolute after:inset-0 after:content-[''] hover:underline">
              {title}
            </Link>
            {catalog?.tier ? (
              <Badge variant="outline" data-tier={catalog.tier} title={t("Уровень модели")}>
                {TIER_LABEL[catalog.tier]}
              </Badge>
            ) : null}
            <LevelBadge level={a.level} />
          </CardTitle>
          {role ? <p className="m-0 font-mono text-xs text-muted-foreground">{a.name}</p> : null}
        </CardHeader>
        <CardContent className="flex flex-1 flex-col gap-2 px-3 text-xs">
          <p className="m-0 font-mono text-muted-foreground">
            {a.engine} / {a.model ?? <span className="font-sans">{t("по умолчанию")}</span>}
          </p>
          {a.archived_at ? (
            <p className="m-0 text-muted-foreground">
              {t("В архиве с")}{" "}
              <time dateTime={a.archived_at} title={a.archived_at}>
                {archivedDate(a.archived_at)}
              </time>
            </p>
          ) : null}
          <InlineError error={restore.error} title={t("Не удалось вернуть")} />
          <div className="relative z-10 mt-auto flex flex-wrap items-center gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={restore.isPending}
              aria-busy={restore.isPending || undefined}
              onClick={() => {
                restore.reset();
                restore.mutate();
              }}
            >
              <RotateCcwIcon aria-hidden="true" />
              {t("Вернуть")}
            </Button>
            <Button asChild size="sm" variant="ghost">
              <Link to={`/agents/${a.id}`}>{t("Открыть")}</Link>
            </Button>
          </div>
        </CardContent>
      </Card>
    </li>
  );
}

/** Свёрнутая группа «Архив N» внизу страницы агентов. */
function ArchiveSection({
  archived,
  roles,
  models,
  isPending,
  error,
  onRetry,
}: {
  archived: Agent[];
  roles: Role[];
  models: Model[];
  isPending: boolean;
  error: unknown;
  onRetry: () => void;
}) {
  const [open, setOpen] = useState(false);

  if (error) return <ErrorState error={error} title={t("Не удалось загрузить архив агентов")} onRetry={onRetry} />;
  if (isPending) return <LoadingState text={t("загрузка архива…")} rows={1} />;
  if (archived.length === 0) return null;

  const roleById = new Map(roles.map((r) => [r.id, r]));

  return (
    <section className="flex flex-col gap-3 border-t border-border pt-4" aria-label={t("Архив")}>
      <div className="flex items-center">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="-ml-2 gap-1.5 text-sm font-semibold text-muted-foreground hover:text-foreground"
          aria-expanded={open}
          aria-controls="agents-archive"
          onClick={() => setOpen(!open)}
        >
          {open ? <ChevronDownIcon aria-hidden="true" className="size-4" /> : <ChevronRightIcon aria-hidden="true" className="size-4" />}
          <span>{t("Архив")}</span>
          <span className="font-normal tabular-nums">{archived.length}</span>
        </Button>
      </div>
      {open ? (
        <ul id="agents-archive" className="m-0 grid list-none gap-3 p-0 sm:grid-cols-2 xl:grid-cols-3">
          {archived.map((a) => (
            <ArchivedAgentCard
              key={a.id}
              agent={a}
              role={a.role_id === undefined ? undefined : roleById.get(a.role_id)}
              models={models}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** «Мои агенты»: группы по ролям (порядок как на странице «Роли»), агенты без роли — внизу. */
function RoleGroups({
  agents,
  roles,
  models,
  onDelete,
}: {
  agents: Agent[];
  roles: Role[];
  models: Model[];
  onDelete: (agent: Agent) => void;
}) {
  const groups = sortRoles(roles)
    .map((r) => ({ role: r, rows: agents.filter((a) => a.role_id === r.id) }))
    .filter((g) => g.rows.length > 0);
  const known = new Set(roles.map((r) => r.id));
  const orphans = agents.filter((a) => a.role_id === undefined || !known.has(a.role_id));
  return (
    <div className="flex flex-col gap-5">
      {groups.map(({ role, rows }) => (
        <section key={role.id} className="flex flex-col gap-2" aria-label={role.title}>
          <h3 className="m-0 text-sm font-semibold">
            {role.title} <span className="font-normal text-muted-foreground tabular-nums">{rows.length}</span>
          </h3>
          <ul className="m-0 grid list-none gap-3 p-0 sm:grid-cols-2 xl:grid-cols-3">
            {rows.map((a) => (
              <AgentCard key={a.id} agent={a} role={role} models={models} onDelete={onDelete} />
            ))}
          </ul>
        </section>
      ))}
      {orphans.length > 0 ? (
        <section className="flex flex-col gap-2" aria-label={t("Без роли")}>
          <h3 className="m-0 text-sm font-semibold">
            {t("Без роли")} <span className="font-normal text-muted-foreground tabular-nums">{orphans.length}</span>
          </h3>
          <p className="m-0 text-xs text-muted-foreground">{t("Назначьте роль: откройте агента, «Доработать» и выберите роль команды.")}</p>
          <ul className="m-0 grid list-none gap-3 p-0 sm:grid-cols-2 xl:grid-cols-3">
            {orphans.map((a) => (
              <AgentCard key={a.id} agent={a} models={models} onDelete={onDelete} />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

export function AgentListPage() {
  const client = useQueryClient();
  const q = useQuery({ queryKey: qk.agents(), queryFn: listAgents });
  const archivedQ = useQuery({ queryKey: qk.archivedAgents(), queryFn: () => listAgents(true) });
  const rolesQ = useQuery({ queryKey: qk.roles(), queryFn: listRoles });
  const modelsQ = useQuery({ queryKey: qk.models(), queryFn: listModels });
  const agents = q.data ?? [];
  const archived = (archivedQ.data ?? []).filter((a) => a.archived_at !== undefined);
  const [picked, setPicked] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Agent | null>(null);

  const archive = useMutation({
    mutationFn: (id: number) => archiveAgent(id),
    onSuccess: async (archivedAgent) => {
      setDeleting(null);
      await Promise.all([
        client.invalidateQueries({ queryKey: qk.agents() }),
        client.invalidateQueries({ queryKey: qk.agentPresets() }),
      ]);
      notifyOk(t("Агент убран в архив"), archivedAgent.name);
    },
  });

  function askDelete(a: Agent) {
    archive.reset();
    setDeleting(a);
  }

  const noOwn = q.isSuccess && agents.length === 0;
  // при первой загрузке: нет своих агентов — «Готовые», иначе «Мои агенты»; дальше вкладка
  // не прыгает сама (после «Добавить» своих агентов станет больше, а человек остаётся на «Готовых»)
  useEffect(() => {
    if (q.isSuccess) setPicked((p) => p ?? (noOwn ? "presets" : "mine"));
  }, [q.isSuccess, noOwn]);
  const tab = picked ?? (noOwn ? "presets" : "mine");

  // одна основная кнопка на странице: «Новый агент»; на «Готовых» без своих агентов основная — «Добавить всех»
  const newButton = (
    <Button asChild size="sm" variant={tab === "presets" && noOwn ? "outline" : "default"}>
      <Link to="/agents/new">{t("Новый агент")}</Link>
    </Button>
  );

  return (
    <Page header={<PageHeader actions={newButton} />}>
      {q.isPending ? <LoadingState /> : null}
      {q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : null}
      {q.isSuccess ? (
        <>
          <Tabs value={tab} onValueChange={setPicked}>
            <TabsList>
              <TabsTrigger value="mine">{t("Мои агенты")}</TabsTrigger>
              <TabsTrigger value="presets">{t("Готовые")}</TabsTrigger>
            </TabsList>
            <TabsContent value="mine" className="pt-2">
              {noOwn ? (
                <EmptyState title={t("Своих агентов пока нет")} description={t("Добавьте готовых на вкладке «Готовые» или создайте своего.")} />
              ) : (
                <RoleGroups agents={agents} roles={rolesQ.data ?? []} models={modelsQ.data ?? []} onDelete={askDelete} />
              )}
            </TabsContent>
            <TabsContent value="presets" className="pt-2">
              <PresetsTab agents={agents} archived={archived} noOwn={noOwn} />
            </TabsContent>
          </Tabs>
          <ArchiveSection
            archived={archived}
            roles={rolesQ.data ?? []}
            models={modelsQ.data ?? []}
            isPending={archivedQ.isPending}
            error={archivedQ.error}
            onRetry={() => void archivedQ.refetch()}
          />
        </>
      ) : null}
      <ConfirmDialog
        open={deleting !== null}
        title={deleting ? t("Удалить агента {name}?", { name: deleting.name }) : t("Удалить агента?")}
        text={t("Агент больше не будет брать задачи. Запуски, рейтинг и расход сохранятся; вернуть можно из «Архива».")}
        confirmLabel={t("Удалить")}
        danger
        busy={archive.isPending}
        error={archive.error}
        onConfirm={() => deleting && archive.mutate(deleting.id)}
        onClose={() => {
          archive.reset();
          setDeleting(null);
        }}
      />
    </Page>
  );
}
