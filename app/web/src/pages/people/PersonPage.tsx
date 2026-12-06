import { useState } from "react";
import { Link, useParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Project, ProjectMemberRole, User } from "@sheberhana/shared";

import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  InlineError,
  LoadingState,
  Page,
  PageHeader,
  SelectField,
  notifyOk,
} from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { t } from "@/i18n";
import { ago } from "../../format.ts";
import {
  getMe,
  isOwnerActor,
  listAudit,
  listProjectMembers,
  listProjects,
  listUserSessions,
  listUsers,
  patchUser,
  putProjectMembers,
  qk,
  revokeAllUserSessions,
  revokeUserSession,
} from "../../api.ts";
import { targetUrl } from "../audit/AuditPage.tsx";
import { PEOPLE_URL, PROJECT_ROLES, PROJECT_ROLE_LABEL, telegramText } from "./labels.ts";
import { useMemberships } from "./PeoplePage.tsx";

/** Сколько последних действий человека показывать. */
const ACTIONS_LIMIT = 20;

/** Роль в одном проекте: «не участник» или роль; смена — весь список участников проекта с новой ролью. */
function ProjectRole({ user, project, role }: { user: User; project: Project; role: ProjectMemberRole | null }) {
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: async (next: ProjectMemberRole | null) => {
      const members = (await listProjectMembers(project.id)).filter((m) => m.user_id !== user.id).map((m) => ({ user_id: m.user_id, role: m.role }));
      return putProjectMembers(project.id, { members: next === null ? members : [...members, { user_id: user.id, role: next }] });
    },
    onSuccess: (members, next) => {
      client.setQueryData(qk.projectMembers(project.id), members);
      notifyOk(
        next === null ? t("{name} больше не в проекте", { name: user.name }) : t("Роль: {role}", { role: PROJECT_ROLE_LABEL[next] }),
        project.name,
      );
    },
  });
  return (
    <li className="flex flex-col gap-1">
      <SelectField
        label={project.name}
        size="sm"
        value={role ?? ""}
        disabled={save.isPending}
        options={[{ value: "", label: t("не участник") }, ...PROJECT_ROLES.map((r) => ({ value: r, label: PROJECT_ROLE_LABEL[r] }))]}
        onValueChange={(v) => save.mutate(v === "" ? null : (v as ProjectMemberRole))}
      />
      <InlineError error={save.error} title={t("Роль не сохранена")} />
    </li>
  );
}

function Roles({ user, projects }: { user: User; projects: Project[] }) {
  const { byUser, error } = useMemberships(projects);
  const mine = byUser.get(user.id) ?? [];
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("Проекты и роли")}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {user.is_owner ? (
          <p className="m-0 text-sm text-muted-foreground">{t("Владелец видит все проекты и управляет ими.")}</p>
        ) : projects.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground">{t("Проектов нет.")}</p>
        ) : (
          <>
            <p className="m-0 text-sm text-muted-foreground">
              {t(
                "Участник работает в чате и над своими задачами, наблюдатель только смотрит, владелец проекта управляет им. Проекты, где человек не участник, ему не видны.",
              )}
            </p>
            {error ? <InlineError error={error} title={t("Участники проектов не загрузились")} /> : null}
            <ul aria-label={t("Роли по проектам")} className="m-0 flex list-none flex-wrap gap-3 p-0">
              {projects.map((p) => (
                <ProjectRole key={p.id} user={user} project={p} role={mine.find((m) => m.project.id === p.id)?.member.role ?? null} />
              ))}
            </ul>
          </>
        )}
      </CardContent>
    </Card>
  );
}

function Sessions({ user }: { user: User }) {
  const client = useQueryClient();
  const sessions = useQuery({ queryKey: qk.userSessions(user.id), queryFn: () => listUserSessions(user.id) });
  const refresh = () => client.invalidateQueries({ queryKey: qk.userSessions(user.id) });
  const all = useMutation({
    mutationFn: () => revokeAllUserSessions(user.id),
    onSuccess: async (n) => {
      notifyOk(n > 0 ? t("Закрыто сессий: {n}", { n }) : t("Открытых сессий не было"), user.name);
      await refresh();
    },
  });
  const one = useMutation({
    mutationFn: (sid: number) => revokeUserSession(user.id, sid),
    onSuccess: refresh,
  });
  const list = sessions.data ?? [];
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle>{t("Сессии")}</CardTitle>
        <Button size="sm" variant="outline" disabled={all.isPending || list.length === 0} aria-busy={all.isPending || undefined} onClick={() => all.mutate()}>
          {t("Выйти везде")}
        </Button>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        <InlineError error={all.error ?? one.error} title={t("Сессия не закрыта")} />
        {sessions.isError ? (
          <ErrorState error={sessions.error} title={t("Сессии не загрузились")} onRetry={() => void sessions.refetch()} />
        ) : sessions.isPending ? (
          <LoadingState text={t("Загрузка сессий…")} rows={2} />
        ) : list.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground">
            {t("Открытых сессий нет. Войти на сайт можно по ссылке: написать боту в личку /login.")}
          </p>
        ) : (
          <ul aria-label={t("Сессии")} className="m-0 list-none divide-y divide-border p-0">
            {list.map((s) => (
              <li key={s.id} data-session-id={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
                <span className="min-w-0 flex-1 truncate" title={s.user_agent}>
                  {s.user_agent || t("браузер неизвестен")}
                </span>
                <span className="text-xs whitespace-nowrap text-muted-foreground">
                  {t("вход {created}, последний раз {last}", { created: s.created, last: ago(s.last_seen) })}
                </span>
                <Button size="sm" variant="ghost" disabled={one.isPending} onClick={() => one.mutate(s.id)}>
                  {t("Закрыть")}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/** Последние действия человека из журнала (`actor = user:<id>`; у владельца — `owner`). */
function Actions({ user }: { user: User }) {
  const actor = user.is_owner ? "owner" : `user:${user.id}`;
  const audit = useQuery({ queryKey: [...qk.audit({ actor }), ACTIONS_LIMIT], queryFn: () => listAudit({ actor }, undefined, ACTIONS_LIMIT) });
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle>{t("Последние действия")}</CardTitle>
        <Link to="/audit" className="text-sm">
          {t("Весь журнал")}
        </Link>
      </CardHeader>
      <CardContent>
        {audit.isError ? (
          <ErrorState error={audit.error} title={t("Журнал не загрузился")} onRetry={() => void audit.refetch()} />
        ) : audit.isPending ? (
          <LoadingState text={t("Загрузка журнала…")} rows={3} />
        ) : audit.data.items.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground">{t("Действий пока нет.")}</p>
        ) : (
          <ul aria-label={t("Последние действия")} className="m-0 list-none divide-y divide-border p-0">
            {audit.data.items.map((e) => {
              const to = targetUrl(e.target, e.project_id);
              return (
                <li key={e.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-1.5 text-sm">
                  <span className="text-xs whitespace-nowrap text-muted-foreground" title={e.at}>
                    {ago(e.at)}
                  </span>
                  <code className="font-mono text-xs">{e.action}</code>
                  {e.target ? to ? <Link to={to}>{e.target}</Link> : <span className="min-w-0 break-all">{e.target}</span> : null}
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/** «Отключить» с подтверждением; отключённого — «Включить» сразу. Владельца отключить нельзя. */
function DisableButton({ user }: { user: User }) {
  const client = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const toggle = useMutation({
    mutationFn: (disabled: boolean) => patchUser(user.id, { disabled }),
    onSuccess: async (u) => {
      setConfirm(false);
      notifyOk(u.disabled ? t("Отключён") : t("Включён"), u.name);
      await client.invalidateQueries({ queryKey: qk.users() });
    },
  });
  if (user.is_owner) return null;
  if (user.disabled) {
    return (
      <Button size="sm" variant="outline" disabled={toggle.isPending} onClick={() => toggle.mutate(false)}>
        {t("Включить")}
      </Button>
    );
  }
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          toggle.reset();
          setConfirm(true);
        }}
      >
        {t("Отключить", "person")}
      </Button>
      <ConfirmDialog
        open={confirm}
        title={t("Отключить {name}?", { name: user.name })}
        text={t(
          "Человек больше не войдёт на сайт, его сессии закроются, сообщения из Telegram перестанут приниматься. История и подписи в журнале останутся; включить можно в любой момент.",
        )}
        confirmLabel={t("Отключить", "person")}
        danger
        busy={toggle.isPending}
        error={toggle.error}
        onClose={() => setConfirm(false)}
        onConfirm={() => toggle.mutate(true)}
      />
    </>
  );
}

/** Карточка человека: Telegram, роли по проектам (менять), сессии с «Выйти везде», «Отключить», последние действия. */
export function PersonPage() {
  const { id: raw = "" } = useParams();
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  const me = useQuery({ queryKey: qk.me(), queryFn: getMe, staleTime: 5 * 60_000 });
  const notOwner = me.data !== undefined && !isOwnerActor(me.data);
  // данные — когда известно, что это владелец (не узнали — всё равно спросить: сервис сам ответит 403)
  const allowed = me.isSuccess ? !notOwner : me.isError;
  const users = useQuery({ queryKey: qk.users(), queryFn: listUsers, enabled: allowed });
  const projects = useQuery({ queryKey: qk.projects(), queryFn: () => listProjects(), enabled: allowed });
  const user = users.data?.find((u) => u.id === id);

  if (notOwner) {
    return (
      <Page header={<PageHeader />}>
        <EmptyState title={t("Раздел только для владельца")} description={t("Людьми и их входами управляет владелец sheberhana.")} />
      </Page>
    );
  }

  return (
    <Page
      header={
        <PageHeader
          {...(user ? { object: user.name } : {})}
          meta={user?.disabled ? <Badge variant="destructive">{t("отключён", "person")}</Badge> : null}
          actions={user ? <DisableButton user={user} /> : null}
        />
      }
    >
      {users.isError ? (
        <ErrorState error={users.error} title={t("Не удалось загрузить людей")} onRetry={() => void users.refetch()} />
      ) : users.isPending ? (
        <LoadingState text={t("Загрузка…")} />
      ) : !user ? (
        <EmptyState title={t("Такого человека нет")} action={<Link to={PEOPLE_URL}>{t("Ко всем людям")}</Link>} />
      ) : (
        <div className="flex max-w-4xl flex-col gap-4">
          <p className="m-0 text-sm">
            Telegram: <span className={user.telegram_user_id === null ? "text-muted-foreground" : undefined}>{telegramText(user)}</span>
            {user.telegram_user_id === null && !user.is_owner ? t(" — привяжется, когда человек напишет /join с кодом приглашения") : null}
          </p>
          {projects.isError ? (
            <ErrorState error={projects.error} title={t("Проекты не загрузились")} onRetry={() => void projects.refetch()} />
          ) : projects.data ? (
            <Roles user={user} projects={projects.data.filter((p) => !p.archived)} />
          ) : null}
          {user.is_owner ? null : <Sessions user={user} />}
          <Actions user={user} />
        </div>
      )}
    </Page>
  );
}
