import type { OrchestraKind, OrchestraStage } from "@sheberhana/shared";
import { CheckIcon } from "lucide-react";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";

/** Этапы оркестра по порядку с подписями. */
export const STAGES: { key: OrchestraStage; label: string }[] = [
  { key: "team", get label() { return t("роли"); } },
  { key: "need", get label() { return t("что нужно"); } },
  { key: "build", get label() { return t("как сделать"); } },
  { key: "summary", get label() { return t("итог", "orchestra"); } },
  { key: "swarm", get label() { return t("рой"); } },
  { key: "report", get label() { return t("отчёт"); } },
];

/** Этапы чата идеи: без частей «как сделать», роя и отчёта. */
export const IDEA_STAGES: { key: OrchestraStage; label: string }[] = [
  { key: "team", get label() { return t("Команда"); } },
  { key: "need", get label() { return t("Обсуждение"); } },
  { key: "summary", get label() { return t("Итог"); } },
];

/**
 * Полоса этапов: пройденные отмечены галочкой, текущий выделен (`aria-current="step"`).
 * `kind="idea"` — короткая полоса чата идеи «Команда · Обсуждение · Итог».
 */
export function StageBar({ stage, kind = "build" }: { stage: OrchestraStage; kind?: OrchestraKind }) {
  const idea = kind === "idea";
  const stages = idea ? IDEA_STAGES : STAGES;
  // у идеи нет части «как сделать»: если сервис всё же отдал её, это всё ещё обсуждение
  const shown: OrchestraStage = idea && stage === "build" ? "need" : stage;
  const current = stages.findIndex((s) => s.key === shown);
  return (
    <ol
      aria-label={idea ? t("Этапы чата") : t("Этапы оркестра")}
      data-part="stages"
      className="m-0 flex list-none flex-wrap items-center gap-1 p-0 text-xs"
    >
      {stages.map((s, i) => {
        const state = i < current ? "done" : i === current ? "current" : "next";
        return (
          <li
            key={s.key}
            data-stage={s.key}
            data-state={state}
            aria-current={state === "current" ? "step" : undefined}
            className={cn(
              "flex items-center gap-1 rounded-full border px-2.5 py-0.5",
              state === "current" && "border-primary bg-primary font-medium text-primary-foreground",
              state === "done" && "border-border text-foreground",
              state === "next" && "border-dashed border-border text-muted-foreground",
            )}
          >
            {state === "done" ? <CheckIcon aria-hidden="true" className="size-3" /> : null}
            <span>
              {i + 1}. {s.label}
            </span>
            {state === "done" ? <span className="sr-only">{t(" (пройден)")}</span> : null}
          </li>
        );
      })}
    </ol>
  );
}
