import { Link } from "react-router";
import { CircleAlertIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { errorText } from "@/components/app";
import { t } from "@/i18n";

// «Запустить сейчас»: POST …/tasks/:id/start. Сервис отвечает 409 с причиной своими словами (scope, max_runners,
// sheber merge) — здесь она переводится на язык сайта.

/** Причина отказа в запуске: `text` — что показать, `emptyScope` — не указаны файлы (нужна ссылка на правку). */
export interface StartProblem {
  text: string;
  emptyScope: boolean;
}

/** Понятный текст причины, почему исполнитель на задачу не запустился; `null` — ошибки нет. */
export function startProblem(error: unknown): StartProblem | null {
  const raw = errorText(error);
  if (raw === null) return null;

  if (/пустой scope/.test(raw)) {
    return { text: t("Не запущена: не указаны файлы, которые можно менять."), emptyScope: true };
  }
  const limit = /исполнителей уже (\d+) из (\d+)/.exec(raw);
  if (limit) {
    return {
      text: t(
        "Не запущена: уже работают исполнители — {busy} из {max}, это предел проекта. Дождитесь, пока кто-то освободится, или поднимите «Исполнителей одновременно» в настройках проекта.",
        { busy: limit[1]!, max: limit[2]! },
      ),
      emptyScope: false,
    };
  }
  const unmerged = /ждёт слияния (.+?)(?:\s*\(sheber merge\))?$/.exec(raw);
  if (unmerged) return { text: t("Не запущена: ждёт, пока вольют {ids}.", { ids: list(unmerged[1]!) }), emptyScope: false };
  const waiting = /ждёт: (.+)$/.exec(raw);
  if (waiting) return { text: t("Не запущена: ждёт задачи: {ids}.", { ids: list(waiting[1]!) }), emptyScope: false };
  const clash = /пересекается по scope с (\S+)/.exec(raw);
  if (clash) {
    return {
      text: t("Не запущена: меняет те же файлы, что {id} — та в работе или готова, но не влита.", { id: clash[1]! }),
      emptyScope: false,
    };
  }
  if (/черновик/.test(raw)) {
    return { text: t("Не запущена: это черновик. Сначала отправьте задачу в работу."), emptyScope: false };
  }
  if (/нет в new/.test(raw)) {
    return { text: t("Не запущена: задача уже не в «Новых» — её взяли или перенесли."), emptyScope: false };
  }
  return { text: t("Не запущена: {reason}", { reason: raw }), emptyScope: false };
}

const list = (ids: string) => ids.trim().split(/\s+/).join(", ");

/**
 * Причина отказа рядом с кнопкой запуска. При пустом списке файлов — ссылка «Заполнить карточку» на правку задачи.
 * `compact` — мелкая строка для карточки доски.
 */
export function StartError({
  pid,
  id,
  error,
  compact,
  className,
}: {
  pid: number;
  id: string;
  error: unknown;
  compact?: boolean;
  className?: string;
}) {
  const problem = startProblem(error);
  if (!problem) return null;
  const link = problem.emptyScope ? (
    <>
      {" "}
      <Link to={`/p/${pid}/tasks/${encodeURIComponent(id)}/edit`} className="font-medium underline">
        {t("Заполнить карточку")}
      </Link>
    </>
  ) : null;
  if (compact) {
    return (
      <p role="alert" data-start-error className={cn("relative z-10 m-0 text-xs text-destructive", className)}>
        {problem.text}
        {link}
      </p>
    );
  }
  return (
    <p
      role="alert"
      data-start-error
      className={cn(
        "m-0 flex items-start gap-2 rounded-lg border border-destructive/40 bg-card px-3 py-2 text-sm text-destructive",
        className,
      )}
    >
      <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0">
        {problem.text}
        {link}
      </span>
    </p>
  );
}
