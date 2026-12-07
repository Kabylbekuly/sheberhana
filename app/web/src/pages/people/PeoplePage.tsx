import { useState } from "react";
import { Link } from "react-router";
import { useQueries, useQuery } from "@tanstack/react-query";
import type { Project, ProjectMember, User } from "@sheberhana/shared";

import { EmptyState, ErrorState, LoadingState, Page, PageHeader } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { ago } from "../../format.ts";
import { getMe, isOwnerActor, listProjectMembers, listProjects, listUserSessions, listUsers, qk } from "../../api.ts";
import { AddPerson } from "./AddPerson.tsx";
import { PROJECT_ROLE_LABEL, lastSeen, personUrl, telegramText } from "./labels.ts";

/** Участие человека: проект и роль в нём. */
export interface Membership {
  project: Project;
  member: ProjectMember;
}

/** Участники всех проектов по id человека. */
export function useMemberships(projects: readonly Project[]): { byUser: Map<number, Membership[]>; error: unknown } {
  const lists = useQueries({
    queries: projects.map((p) => ({ queryKey: qk.projectMembers(p.id), queryFn: () => listProjectMembers(p.id) })),
  });
  const byUser = new Map<number, Membership[]>();
  projects.forEach((project, i) => {
    for (const member of lists[i]?.data ?? []) {
      const list = byUser.get(member.user_id) ?? [];
      list.push({ project, member });
      byUser.set(member.user_id, list);
    }
  });
  return { byUser, error: lists.find((q) => q.isError)?.error ?? null };
}

/** «Последний вход»: по действующим сессиям человека; у владельца — вход по токену. */
function LastLogin({ user }: { user: User }) {
  const sessions = useQuery({
    queryKey: qk.userSessions(user.id),
    queryFn: () => listUserSessions(user.id),
    enabled: !user.is_owner,
  });
  if (user.is_owner) return <span className="text-muted-foreground">{t("по токену")}</span>;
  if (sessions.isError) return <span className="text-muted-foreground">{t("не загрузилось")}</span>;
  if (sessions.isPending) return <span className="text-muted-foreground">…</span>;
  const at = lastSeen(sessions.data);
  return at ? <span title={at}>{ago(at)}</span> : <span className="text-muted-foreground">{t("не входит")}</span>;
}

function PersonRow({ user, memberships }: { user: User; memberships: Membership[] }) {
  return (
    <tr data-user-id={user.id} data-disabled={user.disabled || undefined} className="border-t border-border align-top">
      <td className="px-3 py-2">
        <Link to={personUrl(user.id)} className="font-medium">
          {user.name}
        </Link>
      </td>
      <td className="px-3 py-2 whitespace-nowrap">
        <span className={user.telegram_user_id === null ? "text-muted-foreground" : undefined}>{telegramText(user)}</span>
      </td>
      <td className="px-3 py-2">
        {user.is_owner ? (
          <span className="text-muted-foreground">{t("все проекты")}</span>
        ) : memberships.length === 0 ? (
          <span className="text-muted-foreground">{t("нет проектов")}</span>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {memberships.map(({ project, member }) => (
              <li key={project.id}>
                {project.name} — {PROJECT_ROLE_LABEL[member.role]}
              </li>
            ))}
          </ul>
        )}
      </td>
      <td className="px-3 py-2 whitespace-nowrap">
        <LastLogin user={user} />
      </td>
      <td className="px-3 py-2">
        {user.disabled ? <Badge variant="destructive">{t("отключён", "person")}</Badge> : user.is_owner ? <Badge variant="secondary">{t("владелец")}</Badge> : null}
      </td>
    </tr>
  );
}

/**
 * «Люди» (только владельцу, вкладка «Настроек»): кто имеет вход на сайт и в чат — имя, Telegram, проекты и роли,
 * последний вход, отключён ли; «Добавить человека» выдаёт код `/join`. Карточка человека — `/people/<id>`.
 */
export function PeoplePage() {
  const [adding, setAdding] = useState(false);
  const me = useQuery({ queryKey: qk.me(), queryFn: getMe, staleTime: 5 * 60_000 });
  const notOwner = me.data !== undefined && !isOwnerActor(me.data);
  // данные — когда известно, что это владелец (не узнали — всё равно спросить: сервис сам ответит 403)
  const allowed = me.isSuccess ? !notOwner : me.isError;
  const users = useQuery({ queryKey: qk.users(), queryFn: listUsers, enabled: allowed });
  const projects = useQuery({ queryKey: qk.projects(), queryFn: () => listProjects(), enabled: allowed });
  const active = (projects.data ?? []).filter((p) => !p.archived);
  const { byUser, error: membersError } = useMemberships(projects.data ?? []);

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
          actions={
            <Button size="sm" disabled={adding || !projects.data} onClick={() => setAdding(true)}>
              {t("Добавить человека")}
            </Button>
          }
        />
      }
    >
      <div className="flex max-w-5xl flex-col gap-4">
        <p className="m-0 text-sm text-muted-foreground">
          {t(
            "Люди со своим входом: пишут в чат проекта через Telegram и входят на сайт по ссылке от бота (/login). Видят только проекты, где они участники.",
          )}
        </p>
        {adding && projects.data ? <AddPerson projects={active} onClose={() => setAdding(false)} /> : null}
        {membersError ? <ErrorState error={membersError} title={t("Не удалось загрузить участников проектов")} /> : null}
        {users.isError ? (
          <ErrorState error={users.error} title={t("Не удалось загрузить людей")} onRetry={() => void users.refetch()} />
        ) : users.isPending ? (
          <LoadingState text={t("Загрузка людей…")} />
        ) : users.data.length === 0 ? (
          <EmptyState
            className="rounded-md border border-dashed border-border"
            title={t("Людей пока нет")}
            description={t("Добавьте человека — он получит код для Telegram.")}
          />
        ) : (
          <div className="overflow-x-auto rounded-lg border border-border">
            <table aria-label={t("Люди")} className="w-full border-collapse text-left text-sm">
              <thead className="bg-muted/40 text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">{t("Имя")}</th>
                  <th className="px-3 py-2 font-medium">Telegram</th>
                  <th className="px-3 py-2 font-medium">{t("Проекты и роли")}</th>
                  <th className="px-3 py-2 font-medium">{t("Последний вход")}</th>
                  <th className="px-3 py-2 font-medium">
                    <span className="sr-only">{t("Состояние")}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {users.data.map((u) => (
                  <PersonRow key={u.id} user={u} memberships={byUser.get(u.id) ?? []} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Page>
  );
}
