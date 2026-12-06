import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Agent, OrchestraPhase, OrchestraRole, OrchestraTeamModel } from "@sheberhana/shared";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { EmptyState, InlineError } from "@/components/app";
import { t } from "@/i18n";
import { listAgents, qk } from "../../../../api.ts";
import { money } from "../../../../format.ts";
import { COLUMN_TITLE, type ColumnProps } from "../columns.ts";
import { QuorumBadge } from "../QuorumBadge.tsx";
import { quorumOf, type RoleQuorum } from "../quorum.ts";
import { AddRoleForm } from "./AddRoleForm.tsx";
import { RoleSheet } from "./RoleSheet.tsx";
import { PHASE_LABEL, PHASE_ORDER, canEditTeam, firstLine } from "./team-rules.ts";

function modelOf(agent: Agent | undefined): OrchestraTeamModel | null {
  return agent && agent.model ? { engine: agent.engine, id: agent.model } : null;
}

function RoleCard({
  role,
  model,
  spent,
  writing,
  quorum,
  onOpen,
}: {
  role: OrchestraRole;
  model: OrchestraTeamModel | null;
  spent: number;
  writing: boolean;
  quorum: RoleQuorum | undefined;
  onOpen: () => void;
}) {
  const hasQuorum = quorum !== undefined && quorum.status !== "pending";
  return (
    <li data-role={role.key} data-writing={writing || undefined} data-quorum={hasQuorum ? quorum.status : undefined}>
      <button
        type="button"
        onClick={onOpen}
        aria-label={t("Роль {label}", { label: role.title })}
        className="flex w-full cursor-pointer flex-col gap-1 rounded-md border border-border bg-card p-3 text-left text-card-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <span className="flex items-start justify-between gap-2">
          <span className="font-medium [overflow-wrap:anywhere]">{role.title}</span>
          {writing || hasQuorum ? (
            <span className="flex shrink-0 flex-wrap items-center justify-end gap-1">
              {hasQuorum ? <QuorumBadge quorum={quorum} /> : null}
              {writing ? <Badge>{t("пишет…")}</Badge> : null}
            </span>
          ) : null}
        </span>
        <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {model ? `${model.engine} · ${model.id}` : t("модель не назначена")}
        </span>
        <span className="line-clamp-2 text-sm [overflow-wrap:anywhere]">{firstLine(role.instruction)}</span>
        <span className="text-xs tabular-nums text-muted-foreground" title={t("Расход роли")}>
          {money(spent)}
        </span>
      </button>
    </li>
  );
}

/** Колонка «Команда»: карточки ролей по частям, кворум, кто пишет, расход; нажатие — лист роли с правкой. */
export function TeamColumn({ pid, detail, readOnly }: ColumnProps) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const agents = useQuery({ queryKey: qk.agents(), queryFn: listAgents });
  const editable = canEditTeam(detail, readOnly);
  const id = detail.orchestra.id;
  const quorum = useMemo(() => quorumOf(detail), [detail]);
  const showQuorum = detail.orchestra.kind !== "idea";

  const modelFor = (r: OrchestraRole) => modelOf(agents.data?.find((a) => a.id === r.agent_id));
  const open = detail.roles.find((r) => r.key === openKey) ?? null;

  const groups = PHASE_ORDER.map((phase) => ({ phase, roles: detail.roles.filter((r) => r.phase === phase) })).filter(
    (g) => g.roles.length > 0,
  );

  return (
    <section data-part="team-column" aria-labelledby="orchestra-team-title" className="flex min-w-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 id="orchestra-team-title" className="m-0 text-sm font-semibold">
          {COLUMN_TITLE.team}
        </h2>
        {editable ? (
          <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
            {t("Добавить роль")}
          </Button>
        ) : null}
      </div>

      {agents.isError ? <InlineError error={agents.error} title={t("Модели ролей не загрузились")} /> : null}
      {detail.roles.length === 0 ? (
        <EmptyState title={t("Ролей пока нет")} description={t("Оркестр ещё собирает команду.")} />
      ) : (
        groups.map(({ phase, roles }) => (
          <div key={phase} role="group" aria-label={PHASE_LABEL[phase as OrchestraPhase]} className="flex flex-col gap-2">
            <h3 className="m-0 text-xs font-medium uppercase text-muted-foreground">{PHASE_LABEL[phase]}</h3>
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {roles.map((r) => (
                <RoleCard
                  key={r.key}
                  role={r}
                  model={modelFor(r)}
                  spent={detail.spent[r.key] ?? 0}
                  writing={detail.writing.includes(r.key)}
                  quorum={showQuorum ? quorum.byRole[r.key] : undefined}
                  onOpen={() => setOpenKey(r.key)}
                />
              ))}
            </ul>
          </div>
        ))
      )}

      <RoleSheet
        pid={pid}
        orchestraId={id}
        role={open}
        model={open ? modelFor(open) : null}
        spent={open ? (detail.spent[open.key] ?? 0) : 0}
        editable={editable}
        onClose={() => setOpenKey(null)}
      />
      <Sheet open={adding} onOpenChange={setAdding}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
          <SheetHeader>
            <SheetTitle>{t("Новая роль")}</SheetTitle>
            <SheetDescription>{t("Роль появится в команде этой сборки.")}</SheetDescription>
          </SheetHeader>
          <div className="px-4 pb-4">
            <AddRoleForm orchestraId={id} onAdded={() => setAdding(false)} />
          </div>
        </SheetContent>
      </Sheet>
    </section>
  );
}
