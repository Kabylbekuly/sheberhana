import { useState } from "react";
import { Link } from "react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { CreateRoomInviteSchema } from "@sheberhana/shared";
import type { MemberRole, RoomInvite, RoomTelegramMember } from "@sheberhana/shared";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InlineError, SelectField, TextField } from "@/components/app";
import { t, tNodes } from "@/i18n";
import { getRoomTelegram, inviteRoomMember, roomTelegramKeys } from "../../../api/room-telegram.ts";
import { ROLE_LABEL } from "../labels.ts";
import { CommandCode, secondsLeft } from "../telegram/CommandCode.tsx";
import { TELEGRAM_SETTINGS_URL } from "../telegram/TelegramDialog.tsx";

/** Роли, которые можно дать человеку по приглашению (владелец — один). */
export const INVITE_ROLES: Exclude<MemberRole, "owner">[] = ["tester", "analyst", "lead", "techlead", "dev", "moderator"];

// Список выданных приглашений сервис не отдаёт (только состояние и людей, уже написавших /join), поэтому
// приглашения этой вкладки помнятся в sessionStorage до срока или до входа человека.
const storeKey = (pid: number) => `sheberhana.room-invites.${pid}`;

export function loadInvites(pid: number): RoomInvite[] {
  try {
    const raw = JSON.parse(sessionStorage.getItem(storeKey(pid)) ?? "[]") as unknown;
    return Array.isArray(raw) ? (raw as RoomInvite[]).filter((i) => typeof i?.code === "string" && secondsLeft(i.expires) > 0) : [];
  } catch {
    return [];
  }
}

function saveInvites(pid: number, list: RoomInvite[]): void {
  try {
    sessionStorage.setItem(storeKey(pid), JSON.stringify(list));
  } catch {
    // хранилище недоступно — приглашения видны до закрытия окна
  }
}

/** Как человек виден в Telegram: @username, иначе имя профиля. */
function tgName(m: RoomTelegramMember): string {
  if (m.telegram_username) return `@${m.telegram_username}`;
  return m.display_name ?? `id ${m.telegram_user_id}`;
}

/**
 * Люди чата в окне «Участники»: кто уже в Telegram (`в Telegram: @username`), кто приглашён и ещё не написал
 * `/join`, и форма «Пригласить человека» — имя и роль → код `/join <код>` с объяснением, куда его написать.
 * Бот не настроен — вместо формы ссылка на «Уведомления → Telegram».
 */
export function PeopleSection({ pid }: { pid: number }) {
  const status = useQuery({ queryKey: roomTelegramKeys.roomTelegram(pid), queryFn: () => getRoomTelegram(pid) });
  const [invites, setInvites] = useState<RoomInvite[]>(() => loadInvites(pid));
  const [last, setLast] = useState<RoomInvite | null>(null);
  const [name, setName] = useState("");
  const [role, setRole] = useState<Exclude<MemberRole, "owner">>("tester");
  const [touched, setTouched] = useState(false);
  const parsed = CreateRoomInviteSchema.safeParse({ name, role });
  const nameError = touched && !parsed.success ? (parsed.error.issues[0]?.message ?? t("проверьте имя")) : undefined;

  const invite = useMutation({
    mutationFn: () => inviteRoomMember(pid, { name: name.trim(), role }),
    onSuccess: (inv) => {
      const next = [...invites.filter((i) => i.code !== inv.code), inv];
      setInvites(next);
      saveInvites(pid, next);
      setLast(inv);
      setName("");
      setTouched(false);
    },
  });

  const members = status.data?.members ?? [];
  // вошёл по /join — участник с тем же именем; такое приглашение больше не ждёт
  const waiting = invites.filter((i) => !members.some((m) => m.name === i.name) && secondsLeft(i.expires) > 0);
  const bot = last?.bot ?? status.data?.bot ?? null;
  const linked = status.data?.linked ?? false;

  return (
    <section data-part="people" aria-label={t("Люди")} className="flex min-w-0 flex-col gap-2 border-t border-border pt-3">
      <h3 className="m-0 text-sm font-semibold">{t("Люди")}</h3>
      {status.isError ? <InlineError error={status.error} title={t("Люди из Telegram не загрузились")} /> : null}
      {members.length === 0 && waiting.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">{t("Людей, кроме владельца, нет. Пригласите — они будут писать через Telegram.")}</p>
      ) : (
        <ul aria-label={t("Люди чата")} className="m-0 flex list-none flex-col gap-1 p-0">
          {members.map((m) => (
            <li key={`m${m.member_id}`} data-part="person" className="flex min-w-0 flex-wrap items-center gap-x-2 text-sm">
              <span className="min-w-0 truncate font-medium">{m.name}</span>
              <span className="text-muted-foreground">{ROLE_LABEL[m.role]}</span>
              <Badge variant="secondary" className="ml-auto">
                {t("в Telegram: {name}", { name: tgName(m) })}
              </Badge>
            </li>
          ))}
          {waiting.map((i) => (
            <li key={`i${i.code}`} data-part="person" data-pending="true" className="flex min-w-0 flex-wrap items-center gap-x-2 text-sm">
              <span className="min-w-0 truncate font-medium">{i.name}</span>
              <span className="text-muted-foreground">{ROLE_LABEL[i.role]}</span>
              <Badge variant="outline" className="ml-auto">
                {t("ждёт /join")}
              </Badge>
            </li>
          ))}
        </ul>
      )}

      {status.data && !status.data.configured ? (
        <p data-part="telegram-no-bot" className="m-0 text-sm">
          {tNodes("Приглашать людей можно, когда настроен бот Telegram: {link}.", {
            link: (
              <Link key="link" to={TELEGRAM_SETTINGS_URL}>
                {t("Уведомления → Telegram")}
              </Link>
            ),
          })}
        </p>
      ) : status.data ? (
        <form
          aria-label={t("Пригласить человека")}
          className="flex min-w-0 flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setTouched(true);
            if (parsed.success && !invite.isPending) invite.mutate();
          }}
        >
          <div className="flex min-w-0 flex-wrap items-end gap-2">
            <div className="min-w-0 flex-1 basis-40">
              <TextField label={t("Имя")} value={name} error={nameError} maxLength={100} onChange={(e) => setName(e.target.value)} onBlur={() => setTouched(name !== "")} />
            </div>
            <SelectField
              label={t("Роль человека")}
              value={role}
              options={INVITE_ROLES.map((r) => ({ value: r, label: ROLE_LABEL[r] }))}
              onChange={(e) => setRole(e.target.value as Exclude<MemberRole, "owner">)}
            />
            <Button type="submit" variant="outline" disabled={invite.isPending} aria-busy={invite.isPending || undefined}>
              {t("Пригласить человека")}
            </Button>
          </div>
          <InlineError error={invite.error} title={t("Приглашение не создано")} />
        </form>
      ) : null}

      {last ? (
        <div data-part="invite-code" className="flex min-w-0 flex-col gap-1 rounded-md bg-muted/50 p-2 text-sm">
          <p className="m-0 [overflow-wrap:anywhere]">
            {t(
              linked
                ? "Передайте {name} команду. Её нужно написать в связанной группе Telegram или боту {bot} в личку — после этого {name} в чате как {role}."
                : "Передайте {name} команду. Её нужно написать в группе проекта или боту {bot} в личку — после этого {name} в чате как {role}.",
              { name: last.name, bot: bot ? `@${bot}` : "sheberhana", role: ROLE_LABEL[last.role] },
            )}
          </p>
          <CommandCode command={last.command} expires={last.expires} label={t("Команда для {name}", { name: last.name })} />
        </div>
      ) : null}
    </section>
  );
}
