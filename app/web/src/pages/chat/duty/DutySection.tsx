import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { XIcon } from "lucide-react";
import type { MemberRole, RoomMemberView } from "@sheberhana/shared";

import { t, tNodes } from "@/i18n";
import { Button } from "@/components/ui/button";
import { CheckboxField, InlineError, SelectField, TextField } from "@/components/app";
import { addDutyShift, getDuty, removeDutyShift, roomAssignKeys } from "../../../api/room-assign.ts";
import type { DutyShift, DutyView } from "../../../api/room-assign.ts";
import { ROLE_LABEL } from "../labels.ts";

// Дежурства в «Участниках» чата (docs/TEAM-CHAT.md, «Участники и роли», этап 4; SPR-46-WEB-HUMAN_ASSIGN):
// по каждой роли — кто дежурит сейчас, недельная очередь на ближайшие недели, разовые смены и срок ответа роли.
// Смена сохраняется сразу (`POST …/room/duty`), убирается — `DELETE …/room/duty/:id`; править график может
// лид комнаты или владелец (иначе сервис ответит отказом — он показывается под формой).

/** Сколько рабочих часов (пн–пт 9–19) дежурный роли может молчать, прежде чем позовут следующего (как в сервисе). */
export const ROLE_ANSWER_HOURS: Record<MemberRole, number> = {
  analyst: 4,
  lead: 8,
  techlead: 8,
  tester: 8,
  dev: 8,
  moderator: 8,
  owner: 8,
};

/** Сколько недель очереди показывать вперёд. */
const WEEKS_AHEAD = 4;

const WHY_LABEL = { schedule: t("по графику"), duty: t("постоянный дежурный"), agent: t("агент роли") } as const;

function parseTime(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(s);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])) : null;
}

function mondayOf(d: Date): Date {
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  day.setDate(day.getDate() - ((day.getDay() + 6) % 7));
  return day;
}

const dm = (d: Date) => `${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")}`;

/** Недельная очередь роли на ближайшие недели: начало недели и id участника (то же правило, что в сервисе). */
export function weeklyQueue(shifts: readonly DutyShift[], now: string, weeks = WEEKS_AHEAD): { week: Date; member_id: number }[] {
  const queue = shifts.filter((s) => s.weekly).sort((a, b) => a.id - b.id);
  const today = parseTime(now);
  if (!today || queue.length === 0) return [];
  const out: { week: Date; member_id: number }[] = [];
  const first = mondayOf(today);
  for (let k = 0; k < weeks; k++) {
    const week = new Date(first.getFullYear(), first.getMonth(), first.getDate() + 7 * k);
    // как в сервисе: смены, действующие на момент (сейчас или начало недели), неделя — от самого раннего их начала
    const at = k === 0 ? today : week;
    const active = queue.filter((s) => {
      const from = parseTime(s.from);
      const to = s.to ? parseTime(s.to) : null;
      return from !== null && from <= at && (to === null || at < to);
    });
    const anchor = parseTime(active.map((s) => s.from).sort()[0] ?? "");
    if (!anchor) continue;
    const n = Math.floor(Math.round((mondayOf(at).getTime() - mondayOf(anchor).getTime()) / 86_400_000) / 7);
    out.push({ week, member_id: active[((n % active.length) + active.length) % active.length]!.member_id });
  }
  return out;
}

/** Дата из поля `<input type="date">` во время сервиса; пусто — null. */
const dayStart = (d: string): string | null => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d} 00:00:00` : null);

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function DutySection({ pid, members }: { pid: number; members: readonly RoomMemberView[] }) {
  const client = useQueryClient();
  const duty = useQuery({ queryKey: roomAssignKeys.roomDuty(pid), queryFn: () => getDuty(pid), retry: false });
  const roles = [...new Set(members.map((m) => m.role))].filter((r): r is Exclude<MemberRole, "owner"> => r !== "owner");
  const [role, setRole] = useState<MemberRole | "">(roles[0] ?? "");
  const inRole = members.filter((m) => m.role === role);
  const [memberId, setMemberId] = useState("");
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState("");
  const [weekly, setWeekly] = useState(true);
  const chosen = inRole.some((m) => String(m.id) === memberId) ? memberId : String(inRole[0]?.id ?? "");

  const refresh = () => client.invalidateQueries({ queryKey: roomAssignKeys.roomDuty(pid) });
  const add = useMutation({
    mutationFn: () => {
      const start = dayStart(from);
      if (!role || !chosen || !start) throw new Error(t("Выберите роль, участника и дату начала"));
      const end = dayStart(to);
      return addDutyShift(pid, { role, member_id: Number(chosen), from: start, ...(end ? { to: end } : {}), weekly });
    },
    onSuccess: refresh,
  });
  const remove = useMutation({ mutationFn: (id: number) => removeDutyShift(pid, id), onSuccess: refresh });

  const name = (id: number): string => {
    const view = members.find((x) => x.id === id);
    if (view) return view.kind === "agent" ? (view.agent_name ?? t("Агент {id}", { id: String(view.agent_id) })) : view.name;
    const m = duty.data?.members.find((x) => x.id === id);
    if (!m) return t("участник {id}", { id });
    return m.kind === "agent" ? t("Агент {id}", { id: String(m.agent_id) }) : m.name;
  };

  return (
    <section aria-label={t("Дежурства")} className="flex flex-col gap-2 border-t border-border pt-3">
      <h3 className="m-0 text-sm font-semibold">{t("Дежурства")}</h3>
      {duty.isError ? <InlineError error={duty.error} title={t("График не загрузился")} /> : null}
      {roles.length === 0 ? <p className="m-0 text-sm text-muted-foreground">{t("Ролей в чате нет — дежурить некому.")}</p> : null}
      {duty.data
        ? roles.map((r) => <RoleDuty key={r} role={r} view={duty.data} name={name} busy={remove.isPending} onRemove={(id) => remove.mutate(id)} />)
        : null}
      <InlineError error={remove.error} title={t("Смена не убрана")} />
      {roles.length > 0 ? (
        <div className="flex flex-wrap items-end gap-2" data-part="duty-form">
          <SelectField
            label={t("Роль")}
            value={role}
            options={roles.map((r) => ({ value: r, label: ROLE_LABEL[r] }))}
            onChange={(e) => setRole(e.target.value as MemberRole)}
          />
          <SelectField
            label={t("Кто дежурит")}
            value={chosen}
            options={inRole.map((m) => ({ value: String(m.id), label: name(m.id) }))}
            onChange={(e) => setMemberId(e.target.value)}
          />
          <TextField label={t("С")} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          <TextField label={t("По")} type="date" hint={t("пусто — без конца")} value={to} onChange={(e) => setTo(e.target.value)} />
          <CheckboxField label={t("в недельную очередь")} checked={weekly} onCheckedChange={setWeekly} />
          <Button variant="outline" disabled={add.isPending || !chosen} aria-busy={add.isPending || undefined} onClick={() => add.mutate()}>
            {t("Добавить смену")}
          </Button>
        </div>
      ) : null}
      <InlineError error={add.error} title={t("Смена не сохранена")} />
    </section>
  );
}

function RoleDuty({
  role,
  view,
  name,
  busy,
  onRemove,
}: {
  role: Exclude<MemberRole, "owner">;
  view: DutyView;
  name: (id: number) => string;
  busy: boolean;
  onRemove: (id: number) => void;
}) {
  const shifts = view.shifts.filter((s) => s.role === role);
  const first = view.chain[role]?.[0];
  const queue = weeklyQueue(shifts, view.now);
  const oneOff = shifts.filter((s) => !s.weekly);
  const weeklyShifts = shifts.filter((s) => s.weekly);
  return (
    <div data-part="role-duty" data-role={role} className="flex flex-col gap-1 rounded-md border border-border p-2 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-medium">{ROLE_LABEL[role]}</span>
        <span data-part="on-duty">
          {first && first.kind === "member" ? (
            <>
              {tNodes("сейчас: {name} {why}", {
                name: name(first.member_id),
                why: <span className="text-xs text-muted-foreground">({WHY_LABEL[first.why]})</span>,
              })}
            </>
          ) : (
            <span className="text-muted-foreground">{t("дежурного нет — зовут владельца")}</span>
          )}
        </span>
        <span className="text-xs text-muted-foreground">{t("срок ответа: {hours} раб. ч", { hours: ROLE_ANSWER_HOURS[role] })}</span>
      </div>
      {queue.length > 0 ? (
        <p className="m-0 text-xs text-muted-foreground" data-part="queue">
          {t("очередь: {list}", { list: queue.map((q) => t("с {date} — {name}", { date: dm(q.week), name: name(q.member_id) })).join("; ") })}
        </p>
      ) : null}
      {shifts.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {[...weeklyShifts, ...oneOff].map((s) => (
            <li key={s.id} data-part="shift" className="flex items-center gap-2 text-xs">
              <span className="min-w-0 flex-1 truncate">
                {s.weekly
                  ? t("{name} · очередь с {from}", { name: name(s.member_id), from: s.from.slice(0, 10) })
                  : t("{name} · смена с {from}", { name: name(s.member_id), from: s.from.slice(0, 10) })}
                {s.to ? ` ${t("по {to}", { to: s.to.slice(0, 10) })}` : ""}
              </span>
              <Button size="icon-sm" variant="ghost" disabled={busy} aria-label={t("Убрать смену: {name}, {role}", { name: name(s.member_id), role: ROLE_LABEL[role] })} onClick={() => onRemove(s.id)}>
                <XIcon aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
