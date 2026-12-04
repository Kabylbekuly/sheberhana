import { useState } from "react";
import { Link } from "react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { XIcon } from "lucide-react";
import type { Agent, MemberRole, RoomMemberView } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { InlineError, SelectField } from "@/components/app";
import { t, tNodes } from "@/i18n";
import { setRoomMembers } from "../../api/rooms.ts";
import { useViewer } from "../../auth/viewer.ts";
import { ROLE_LABEL } from "./labels.ts";
import { isRoomOwner } from "./permissions.ts";
import { refreshRoom } from "./use-room.ts";
import { PeopleSection } from "./members/PeopleSection.tsx";
import { DutySection } from "./duty/DutySection.tsx";
import { PHONE_SAFE_DIALOG } from "./telegram/TelegramDialog.tsx";

/** Роли, которые можно дать агенту в комнате (владельцем агент не бывает). */
const AGENT_ROLES: Exclude<MemberRole, "owner">[] = ["analyst", "tester", "techlead", "lead", "dev", "moderator"];

type Row = { agent_id: number; role: Exclude<MemberRole, "owner">; on_duty: boolean };

/**
 * Окно «Участники»: агенты комнаты — агент, роль, дежурный. Сохраняется списком целиком
 * (`PUT …/room/members`); люди этим окном не меняются.
 */
export function MembersDialog({
  pid,
  members,
  agents,
  onClose,
}: {
  pid: number;
  members: readonly RoomMemberView[];
  agents: readonly Agent[];
  onClose: () => void;
}) {
  const client = useQueryClient();
  const owner = isRoomOwner(useViewer());
  const [rows, setRows] = useState<Row[]>(() =>
    members.flatMap((m) => (m.kind === "agent" && m.agent_id !== null && m.role !== "owner" ? [{ agent_id: m.agent_id, role: m.role, on_duty: m.on_duty }] : [])),
  );
  const active = agents.filter((a) => a.archived_at === undefined);
  const [agentId, setAgentId] = useState(String(active[0]?.id ?? ""));
  const [role, setRole] = useState<Row["role"]>("analyst");
  const save = useMutation({
    mutationFn: () => setRoomMembers(pid, { members: rows }),
    onSuccess: () => {
      refreshRoom(client, pid);
      onClose();
    },
  });
  const name = (id: number) => agents.find((a) => a.id === id)?.name ?? members.find((m) => m.agent_id === id)?.agent_name ?? t("Агент {id}", { id });
  const taken = rows.some((r) => String(r.agent_id) === agentId && r.role === role);

  return (
    <Dialog open onOpenChange={(next) => !next && !save.isPending && onClose()}>
      <DialogContent aria-describedby={undefined} className={PHONE_SAFE_DIALOG}>
        <DialogHeader>
          <DialogTitle>{t("Участники")}</DialogTitle>
        </DialogHeader>
        {rows.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground">{t("Агентов в чате нет — без них на сообщения никто не ответит.")}</p>
        ) : (
          <ul aria-label={t("Агенты чата")} className="m-0 flex list-none flex-col gap-1 p-0">
            {rows.map((r, i) => (
              <li key={`${r.agent_id}:${r.role}`} data-part="member" className="flex items-center gap-2 text-sm">
                <span className="min-w-0 flex-1 truncate font-medium">{name(r.agent_id)}</span>
                <span className="text-muted-foreground">{ROLE_LABEL[r.role]}</span>
                {owner ? (
                  <>
                    <label className="flex items-center gap-1 text-xs">
                      <Checkbox
                        checked={r.on_duty}
                        aria-label={t("Дежурный: {name}, {role}", { name: name(r.agent_id), role: ROLE_LABEL[r.role] })}
                        onCheckedChange={(v) => setRows((old) => old.map((x, j) => (j === i ? { ...x, on_duty: v === true } : x)))}
                      />
                      {t("дежурный")}
                    </label>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t("Убрать {name}, {role}", { name: name(r.agent_id), role: ROLE_LABEL[r.role] })}
                      onClick={() => setRows((old) => old.filter((_, j) => j !== i))}
                    >
                      <XIcon aria-hidden="true" />
                    </Button>
                  </>
                ) : r.on_duty ? (
                  <span className="text-xs text-muted-foreground">{t("дежурный")}</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {!owner ? null : active.length === 0 ? (
          <p className="m-0 text-sm">
            {tNodes("Агентов ещё нет — {link}.", { link: <Link key="link" to="/agents/new">{t("создайте агента")}</Link> })}
          </p>
        ) : (
          <div className="flex flex-wrap items-end gap-2">
            <SelectField
              label={t("Агент")}
              value={agentId}
              options={active.map((a) => ({ value: String(a.id), label: a.model ? `${a.name} · ${a.model}` : a.name }))}
              onChange={(e) => setAgentId(e.target.value)}
            />
            <SelectField
              label={t("Роль")}
              value={role}
              options={AGENT_ROLES.map((r) => ({ value: r, label: ROLE_LABEL[r] }))}
              onChange={(e) => setRole(e.target.value as Row["role"])}
            />
            <Button
              variant="outline"
              disabled={!agentId || taken}
              onClick={() => setRows((old) => [...old, { agent_id: Number(agentId), role, on_duty: !old.some((x) => x.role === role) }])}
            >
              {t("Добавить")}
            </Button>
          </div>
        )}
        {owner ? <PeopleSection pid={pid} /> : null}
        <DutySection pid={pid} members={members} />
        <InlineError error={save.error} title={t("Участники не сохранены")} />
        <DialogFooter>
          {owner ? (
            <>
              <Button variant="outline" disabled={save.isPending} onClick={onClose}>
                {t("Отмена")}
              </Button>
              <Button disabled={save.isPending} aria-busy={save.isPending || undefined} onClick={() => save.mutate()}>
                {t("Сохранить")}
              </Button>
            </>
          ) : (
            <Button variant="outline" onClick={onClose}>
              {t("Закрыть")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
