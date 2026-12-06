import { Badge } from "@/components/ui/badge";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { SOP_SECTION_LABEL, type RoleQuorum } from "./quorum.ts";

export interface QuorumBadgeProps {
  quorum: RoleQuorum;
  /** Показывать приглушённый бейдж «Ожидает», когда роль ещё не дала ACK/OBJECTION. */
  showPending?: boolean;
  className?: string;
}

/** Бейдж кворума роли или сообщения чата: «Согласен (ACK)», «Возражение» или (опционально) «Ожидает». */
export function QuorumBadge({ quorum, showPending = false, className }: QuorumBadgeProps) {
  if (quorum.status === "ACK") {
    return (
      <Badge
        data-part="quorum"
        data-quorum="ACK"
        title={t("Согласен с текущим SOP-черновиком")}
        className={cn("border-transparent bg-success text-success-foreground", className)}
      >
        {t("Согласен (ACK)")}
      </Badge>
    );
  }
  if (quorum.status === "OBJECTION") {
    const section = SOP_SECTION_LABEL[quorum.section];
    return (
      <Badge
        variant="destructive"
        data-part="quorum"
        data-quorum="OBJECTION"
        title={t("Возражение ({section}): {text}", { section, text: quorum.text })}
        className={className}
      >
        {t("Возражение")}
      </Badge>
    );
  }
  if (!showPending) return null;
  return (
    <Badge
      variant="outline"
      data-part="quorum"
      data-quorum="pending"
      title={t("Ещё не подтвердила текущий SOP-черновик")}
      className={cn("text-muted-foreground", className)}
    >
      {t("Ожидает")}
    </Badge>
  );
}
