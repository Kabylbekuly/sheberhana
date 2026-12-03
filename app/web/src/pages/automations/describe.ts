import { cronMatches, parseCron, type Automation } from "@sheberhana/shared";
import { STATUS_LABEL } from "../../format.ts";

/** Человекочитаемое описание правила одной строкой. */
export function describeRule({ when, then }: Pick<Automation, "when" | "then">): string {
  let trigger: string;
  switch (when.kind) {
    case "task.status":
      trigger = `Когда задача${when.area ? ` области ${when.area}` : ""} переходит в «${STATUS_LABEL[when.status]}»`;
      break;
    case "task.merged":
      trigger = `Когда задача ${when.task_id} влита`;
      break;
    case "task.returned":
      trigger = `Когда задача${when.area ? ` области ${when.area}` : ""} возвращена ${when.times}-й раз`;
      break;
    case "cron": {
      const daily = /^(\d+)\s+(\d+)\s+\*\s+\*\s+\*$/.exec(when.expr.trim());
      const min = daily ? Number(daily[1]) : -1;
      const hour = daily ? Number(daily[2]) : -1;
      trigger =
        daily && min <= 59 && hour <= 23
          ? `Каждый день в ${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}`
          : `По расписанию ${when.expr}`;
      break;
    }
  }
  let action: string;
  switch (then.kind) {
    case "start_role":
      action = `запустить роль ${then.role === "reviewer" ? "проверяющего" : "исполнителя"}`;
      break;
    case "ready_task":
      action = `перевести черновик ${then.task_id} в «Новые»`;
      break;
    case "lead_split":
      action = "попросить техлида разрезать задачу или дополнить контекст";
      break;
    case "create_task":
      action = `${then.draft ? "черновик" : "задача"} «${then.title}»`;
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
