import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { t } from "@/i18n";
import type { Agent, AgentRole, Model, Role } from "@sheberhana/shared";
import { listAgents, listModels, listRoles, qk } from "../../api.ts";
import { Disclosure, EmptyState, ErrorState, LoadingState, Page, PageHeader } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { RIGHTS_ORDER, RoleDialog } from "./RoleDialog.tsx";

/** Короткое имя модели для чипа: первое слово `name` («Fable 5.2» → «Fable»), иначе идентификатор. */
export function shortModel(model: Model | undefined, id: string): string {
  const first = model?.name?.trim().split(/\s+/)[0];
  return first || id;
}

/** Подпись чипа агента: «Техлид · Fable»; без модели — имя агента. */
export function agentChip(agent: Agent, role: Role, models: Model[]): string {
  if (!agent.model) return agent.name;
  const m = models.find((x) => x.model_id === agent.model || x.name === agent.model);
  return `${role.title} · ${shortModel(m, agent.model)}`;
}

function RoleRow({ role, agents, models, onOpen }: { role: Role; agents: Agent[]; models: Model[]; onOpen: () => void }) {
  return (
    <li className="flex flex-col gap-1.5 border-b px-3 py-2.5 last:border-b-0 sm:flex-row sm:items-start sm:gap-4">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <button
          type="button"
          onClick={onOpen}
          aria-label={t("Открыть роль {title}", { title: role.title })}
          className="w-fit cursor-pointer border-0 bg-transparent p-0 text-left text-sm font-medium text-foreground hover:underline"
        >
          {role.title}
        </button>
        <span className="text-sm text-muted-foreground">{role.summary || t("Описания нет")}</span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 sm:max-w-[45%] sm:justify-end">
        {agents.length === 0 ? (
          <>
            <span className="text-xs text-muted-foreground">{t("нет агентов")}</span>
            <Link to={`/agents/new?role=${role.id}`} className="text-xs">
              {t("Создать агентов")}
            </Link>
          </>
        ) : (
          agents.map((a) => (
            <Badge key={a.id} variant="secondary" asChild>
              <Link to={`/agents/${a.id}`} title={t("Агент {name}", { name: a.name })} className="text-xs no-underline">
                {agentChip(a, role, models)}
              </Link>
            </Badge>
          ))
        )}
      </div>
    </li>
  );
}

/** Название группы считаем при показе: RIGHTS_GROUP переводится один раз при загрузке модуля. */
function groupTitle(rights: AgentRole): string {
  return rights === "lead" ? t("Ведут") : rights === "worker" ? t("Делают") : t("Проверяют");
}

export function RolesPage() {
  const roles = useQuery({ queryKey: qk.roles(), queryFn: listRoles });
  const agents = useQuery({ queryKey: qk.agents(), queryFn: listAgents });
  const models = useQuery({ queryKey: qk.models(), queryFn: listModels });
  const [dialog, setDialog] = useState<{ role: Role | null } | null>(null);
  const [showEmpty, setShowEmpty] = useState(false);
  const add = () => setDialog({ role: null });

  const all = [...(roles.data ?? [])].sort((a, b) => a.position - b.position);
  const agentList = agents.data ?? [];
  const agentsOf = (r: Role) => agentList.filter((a) => a.role_id === r.id);
  const roleIds = new Set(all.map((r) => r.id));
  const agentCount = agentList.filter((a) => a.role_id != null && roleIds.has(a.role_id)).length;
  const emptyRoles = agents.data ? all.filter((r) => agentsOf(r).length === 0) : [];

  return (
    <Page
      header={
        <PageHeader
          actions={
            <Button size="sm" onClick={add}>
              {t("Добавить роль")}
            </Button>
          }
        />
      }
    >
      <p className="m-0 max-w-3xl text-muted-foreground">
        {t("Команда стартапа: что делает каждая роль и какие агенты (на каких моделях) её занимают.")}
      </p>
      {roles.data && all.length > 0 ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm" data-testid="roles-summary">
          <span className="font-medium">{t("{roles} ролей · {agents} агентов", { roles: all.length, agents: agentCount })}</span>
          {emptyRoles.length > 0 ? (
            <button
              type="button"
              aria-expanded={showEmpty}
              onClick={() => setShowEmpty(!showEmpty)}
              className="cursor-pointer border-0 bg-transparent p-0 text-sm text-primary underline"
            >
              {t("без агентов: {n}", { n: emptyRoles.length })}
            </button>
          ) : null}
          <Link to="/agents">{t("Все агенты")}</Link>
        </div>
      ) : null}
      {showEmpty && emptyRoles.length > 0 ? (
        <ul className="m-0 list-none rounded-lg border p-0" aria-label={t("Роли без агентов")}>
          {emptyRoles.map((r) => (
            <RoleRow key={r.id} role={r} models={models.data ?? []} agents={[]} onOpen={() => setDialog({ role: r })} />
          ))}
        </ul>
      ) : null}
      {roles.isPending ? (
        <LoadingState />
      ) : roles.isError ? (
        <ErrorState error={roles.error} onRetry={() => void roles.refetch()} />
      ) : all.length === 0 ? (
        <EmptyState
          title={t("Ролей нет.")}
          action={
            <Button size="sm" onClick={add}>
              {t("Добавить роль")}
            </Button>
          }
        />
      ) : (
        RIGHTS_ORDER.map((rights) => {
          const group = all.filter((r) => r.rights === rights);
          if (group.length === 0) return null;
          const groupAgents = group.reduce((n, r) => n + agentsOf(r).length, 0);
          const hasEmpty = agents.data ? group.some((r) => agentsOf(r).length === 0) : false;
          return (
            <Disclosure
              key={rights}
              title={groupTitle(rights)}
              summary={
                <>
                  {t("{roles} ролей · {agents} агентов", { roles: group.length, agents: groupAgents })}
                  {hasEmpty ? <span className="ml-2 text-amber-600">{t("есть роли без агентов")}</span> : null}
                </>
              }
              contentClassName="mt-1.5"
            >
              <ul className="m-0 list-none rounded-lg border p-0">
                {group.map((r) => (
                  <RoleRow
                    key={r.id}
                    role={r}
                    models={models.data ?? []}
                    agents={agentsOf(r)}
                    onOpen={() => setDialog({ role: r })}
                  />
                ))}
              </ul>
            </Disclosure>
          );
        })
      )}
      {dialog ? <RoleDialog key={dialog.role?.id ?? "new"} role={dialog.role} onClose={() => setDialog(null)} /> : null}
    </Page>
  );
}
