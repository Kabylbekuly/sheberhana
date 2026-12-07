import { useState, type FormEvent } from "react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CreateRoomInviteSchema } from "@sheberhana/shared";
import type { MemberRole, Project, ProjectMemberRole, RoomInvite } from "@sheberhana/shared";

import { t, tNodes } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { InlineError, SelectField, TextField } from "@/components/app";
import {
  getRoomTelegram,
  inviteRoomMember,
  listProjectMembers,
  listUsers,
  putProjectMembers,
  qk,
} from "../../api.ts";
import { ROLE_LABEL } from "../chat/labels.ts";
import { INVITE_ROLES } from "../chat/members/PeopleSection.tsx";
import { CommandCode } from "../chat/telegram/CommandCode.tsx";
import { TELEGRAM_SETTINGS_URL } from "../chat/telegram/TelegramDialog.tsx";
import { PROJECT_ROLES, PROJECT_ROLE_LABEL } from "./labels.ts";

type ChatRole = Exclude<MemberRole, "owner">;

/** Выданное приглашение и проект, в который оно. */
interface Issued {
  invite: RoomInvite;
  project: string;
  role: ProjectMemberRole;
}

/**
 * Приглашение человека: `/join <код>` чата проекта (SPR-45) заводит человека и делает его участником проекта;
 * затем роль в проекте ставится выбранной. Человек по приглашению находится так же, как на сервисе
 * (`inviteUser`): включённый, не владелец, с тем же именем, самый ранний.
 */
async function addPerson(pid: number, name: string, chatRole: ChatRole, role: ProjectMemberRole): Promise<RoomInvite> {
  const invite = await inviteRoomMember(pid, { name, role: chatRole });
  const user = (await listUsers())
    .filter((u) => u.name === invite.name && !u.disabled && !u.is_owner)
    .sort((a, b) => a.id - b.id)[0];
  if (user) {
    const members = await listProjectMembers(pid);
    const current = members.find((m) => m.user_id === user.id);
    if (current?.role !== role) {
      const rest = members.filter((m) => m.user_id !== user.id).map((m) => ({ user_id: m.user_id, role: m.role }));
      await putProjectMembers(pid, { members: [...rest, { user_id: user.id, role }] });
    }
  }
  return invite;
}

/**
 * «Добавить человека»: имя, проект, роль в проекте и роль в чате → код `/join <код>` с объяснением, куда его
 * написать (как «Пригласить человека» в окне «Участники» чата). Бот Telegram не настроен — ссылка на настройку.
 */
export function AddPerson({ projects, onClose }: { projects: Project[]; onClose: () => void }) {
  const client = useQueryClient();
  const [name, setName] = useState("");
  const [pid, setPid] = useState<number | null>(projects[0]?.id ?? null);
  const [role, setRole] = useState<ProjectMemberRole>("member");
  const [chatRole, setChatRole] = useState<ChatRole>("tester");
  const [touched, setTouched] = useState(false);
  const [issued, setIssued] = useState<Issued | null>(null);

  const status = useQuery({
    queryKey: qk.roomTelegram(pid ?? 0),
    queryFn: () => getRoomTelegram(pid ?? 0),
    enabled: pid !== null,
  });
  const parsed = CreateRoomInviteSchema.safeParse({ name, role: chatRole });
  const nameError = touched && !parsed.success ? (parsed.error.issues[0]?.message ?? t("проверьте имя")) : undefined;

  const add = useMutation({
    mutationFn: () => addPerson(pid!, name.trim(), chatRole, role),
    onSuccess: async (invite) => {
      setIssued({ invite, project: projects.find((p) => p.id === pid)?.name ?? t("проект {pid}", { pid: pid ?? "" }), role });
      setName("");
      setTouched(false);
      await Promise.all([
        client.invalidateQueries({ queryKey: qk.users() }),
        client.invalidateQueries({ queryKey: ["room", pid] }),
      ]);
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (parsed.success && pid !== null && !add.isPending) add.mutate();
  };

  const noBot = status.data !== undefined && !status.data.configured;
  const busy = add.isPending;

  return (
    <Card data-slot="add-person">
      <CardHeader>
        <CardTitle>{t("Добавить человека")}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {projects.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground">{t("Сначала подключите проект — человек входит в проект и его чат.")}</p>
        ) : (
          <form aria-label={t("Добавить человека")} noValidate className="flex flex-col gap-3" onSubmit={submit}>
            <TextField
              label={t("Имя")}
              hint={t("Так человек будет подписан в чате, задачах и журнале")}
              required
              maxLength={100}
              value={name}
              disabled={busy}
              error={nameError}
              onChange={(e) => setName(e.target.value)}
              onBlur={() => setTouched(name !== "")}
            />
            <div className="flex flex-wrap gap-3">
              <SelectField
                label={t("Проект")}
                value={pid === null ? "" : String(pid)}
                disabled={busy}
                options={projects.map((p) => ({ value: String(p.id), label: p.name }))}
                onValueChange={(v) => setPid(Number(v))}
              />
              <SelectField
                label={t("Роль в проекте")}
                value={role}
                disabled={busy}
                options={PROJECT_ROLES.map((r) => ({ value: r, label: PROJECT_ROLE_LABEL[r] }))}
                onValueChange={(v) => setRole(v as ProjectMemberRole)}
              />
              <SelectField
                label={t("Роль в чате")}
                value={chatRole}
                disabled={busy}
                options={INVITE_ROLES.map((r) => ({ value: r, label: ROLE_LABEL[r] }))}
                onValueChange={(v) => setChatRole(v as ChatRole)}
              />
            </div>
            {noBot ? (
              <p data-part="people-no-bot" className="m-0 text-sm">
                {tNodes("Люди входят через Telegram: сначала настройте бота — {link}.", {
                  link: <Link to={TELEGRAM_SETTINGS_URL}>{t("Уведомления → Telegram")}</Link>,
                })}
              </p>
            ) : null}
            <InlineError error={status.error} title={t("Состояние Telegram не загрузилось")} />
            <InlineError error={add.error} title={t("Человек не добавлен")} />
            <div className="flex gap-2">
              <Button type="submit" disabled={busy || noBot} aria-busy={busy || undefined}>
                {t("Получить код")}
              </Button>
              <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
                {issued ? t("Готово") : t("Отмена")}
              </Button>
            </div>
          </form>
        )}

        {issued ? (
          <div data-part="invite-code" className="flex min-w-0 flex-col gap-1 rounded-md bg-muted/50 p-2 text-sm">
            <p className="m-0 [overflow-wrap:anywhere]">
              {t(
                "Передайте {name} команду. Её нужно написать в группе проекта «{project}» в Telegram или боту {bot} в личку — после этого {name} в чате как {chatRole}, в проекте — {projectRole}. Чтобы войти на сайт, пусть потом напишет боту в личку /login — придёт ссылка для входа.",
                {
                  name: issued.invite.name,
                  project: issued.project,
                  bot: issued.invite.bot ? `@${issued.invite.bot}` : "sheberhana",
                  chatRole: ROLE_LABEL[issued.invite.role],
                  projectRole: PROJECT_ROLE_LABEL[issued.role],
                },
              )}
            </p>
            <CommandCode command={issued.invite.command} expires={issued.invite.expires} label={t("Команда для {name}", { name: issued.invite.name })} />
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
