import { cronMatches, parseCron, type Automation } from "@sheberhana/shared";
import { t } from "@/i18n";
import { STATUS_LABEL } from "../../format.ts";

/** Человекочитаемое описание правила одной строкой. */
export function describeRule({ when, then }: Pick<Automation, "when" | "then">): string {
  let trigger: string;
  switch (when.kind) {
    case "task.status":
      trigger = when.area
        ? t("Когда задача области {area} переходит в «{status}»", { area: when.area, status: STATUS_LABEL[when.status] })
        : t("Когда задача переходит в «{status}»", { status: STATUS_LABEL[when.status] });
      break;
    case "task.merged":
      trigger = t("Когда задача {id} влита", { id: when.task_id });
      break;
    case "task.returned":
      trigger = when.area
        ? t("Когда задача области {area} возвращена {n}-й раз", { area: when.area, n: when.times })
        : t("Когда задача возвращена {n}-й раз", { n: when.times });
      break;
    case "cron": {
      const daily = /^(\d+)\s+(\d+)\s+\*\s+\*\s+\*$/.exec(when.expr.trim());
      const min = daily ? Number(daily[1]) : -1;
      const hour = daily ? Number(daily[2]) : -1;
      trigger =
        daily && min <= 59 && hour <= 23
          ? t("Каждый день в {time}", { time: `${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}` })
          : t("По расписанию {expr}", { expr: when.expr });
      break;
    }
  }
  let action: string;
  switch (then.kind) {
    case "start_role":
      action =
        then.role === "reviewer" ? t("запустить роль проверяющего") : t("запустить роль исполнителя");
      break;
    case "ready_task":
      action = t("перевести черновик {id} в «Новые»", { id: then.task_id });
      break;
    case "lead_split":
      action = t("попросить техлида разрезать задачу или дополнить контекст");
      break;
    case "create_task":
      action = then.draft
        ? t("черновик «{title}»", { title: then.title })
        : t("задача «{title}»", { title: then.title });
      break;
  }
  return `${trigger} → ${action}`;
}

/** Та же семантика cron, что у сервиса; перебор дней с отсечкой по месяцу и дню, без миллионов минут. */
export function nextCron(expr: string, now = new Date()): Date | null {
  const parsed = parseCron(expr);
  if (!parsed.ok) return null;
  const { cron } = parsed;
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  for (let n = 0; n < 366 * 8; n++, day.setDate(day.getDate() + 1)) {
    if (!cron.month.includes(day.getMonth() + 1)) continue;
    const dayOk = cron.day.includes(day.getDate());
    const weekOk = cron.weekday.includes(day.getDay());
    const dateOk =
      cron.anyDay && cron.anyWeekday
        ? true
        : cron.anyDay
          ? weekOk
          : cron.anyWeekday
            ? dayOk
            : dayOk || weekOk;
    if (!dateOk) continue;
    for (const hour of cron.hour) {
      for (const minute of cron.minute) {
        const candidate = new Date(day);
        candidate.setHours(hour, minute, 0, 0);
        if (candidate > now && cronMatches(cron, candidate)) return candidate;
      }
    }
  }
  return null;
}
