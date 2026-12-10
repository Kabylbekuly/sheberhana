import type { AgentState, Runner } from "@sheberhana/shared";
import { Badge } from "@/components/ui/badge";
import { t } from "@/i18n";

/** Подписи и значки: смысл несёт текст, цвет и значок — только подсказка. */
const STATES: Readonly<Record<AgentState, { label: string; mark: string; className: string }>> = {
  working: { label: t("Работает"), mark: "▶", className: "border-success/60 text-success" },
  permission: { label: t("Ждёт разрешения"), mark: "⏸", className: "border-warning/60 text-warning" },
  question: { label: t("Задал вопрос"), mark: "?", className: "border-warning/60 text-warning" },
  finished: { label: t("Закончил ход"), mark: "■", className: "" },
};

/** Занят ли исполнитель: у свободного и остановленного состояния агента нет. */
export function isBusy(runner: Runner): boolean {
  return runner.alive && (runner.task_id !== null || !runner.idle);
}

/**
 * Состояние агента на карточке исполнителя. Нет точного сигнала у занятого — «неизвестно»,
 * а не «работает». «Закончил ход» — не закрытие задачи.
 */
export function AgentStateBadge({ runner }: { runner: Runner }) {
  if (!isBusy(runner)) return null;
  const state = runner.agent_state?.state;
  if (state === undefined || !Object.hasOwn(STATES, state)) {
    return (
      <Badge variant="secondary" data-slot="agent-state" data-state="unknown">
        {t("Состояние агента неизвестно")}
      </Badge>
    );
  }
  const s = STATES[state];
  return (
    <Badge variant="outline" className={s.className} data-slot="agent-state" data-state={state}>
      <span aria-hidden="true">{s.mark}</span>
      {s.label}
    </Badge>
  );
}
