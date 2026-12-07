import { LEVEL_LABELS } from "@sheberhana/shared";
import type { AgentLevel } from "@sheberhana/shared";
import { Badge } from "@/components/ui/badge";
import { t } from "@/i18n";

// Три уровня — три разных тона из переменных темы: контур, приглушённый, акцентный.
const VARIANT = { junior: "outline", middle: "secondary", senior: "default" } as const;

/** Плашка уровня агента (джун, мидл, сеньор). Без уровня ничего не показывает. */
export function LevelBadge({ level }: { level: AgentLevel | undefined | null }) {
  if (!level) return null;
  return (
    <Badge variant={VARIANT[level]} data-level={level}>
      {t(LEVEL_LABELS[level])}
    </Badge>
  );
}
