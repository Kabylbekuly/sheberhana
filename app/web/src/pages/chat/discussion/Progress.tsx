import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { RoomTopic } from "@sheberhana/shared";

import { t } from "@/i18n";
import { Button } from "@/components/ui/button";
import { InlineError, PromptDialog } from "@/components/app";
import { cn } from "@/lib/utils";
import { dropDiscussion } from "../../../api/room-discussion.ts";
import { useViewer } from "../../../auth/viewer.ts";
import { canConcludeTopic } from "../permissions.ts";
import { refreshRoom } from "../use-room.ts";
import { DISCUSSION_STEPS, MAX_ROUNDS, discussionStep, isDiscussionClosed } from "./labels.ts";

/**
 * Ход обсуждения: шаги «идеи → сведение → вывод» и раунд N из 12 (в фазе «идеи»); срок и кто ведёт —
 * строками карточки темы выше. Паузы нет — только «Отложить…» с причиной.
 */
export function Progress({ pid, topic, rounds }: { pid: number; topic: RoomTopic; rounds: number }) {
  const client = useQueryClient();
  const viewer = useViewer();
  const [dropping, setDropping] = useState(false);
  const drop = useMutation({
    mutationFn: (reason: string) => dropDiscussion(pid, topic.num, { reason }),
    onSuccess: () => {
      refreshRoom(client, pid);
      setDropping(false);
    },
  });
  const step = discussionStep(topic.status);
  const at = DISCUSSION_STEPS.findIndex((s) => s.id === step);
  const canDrop = !isDiscussionClosed(topic) && canConcludeTopic(viewer, pid, topic);

  return (
    <section aria-label={t("Ход обсуждения")} data-part="discussion-progress" className="flex flex-col gap-1.5">
      <h3 className="m-0 text-xs font-semibold text-muted-foreground">{t("Ход")}</h3>
      {topic.status === "dropped" ? (
        <p className="m-0 text-sm" data-part="dropped">
          {t("Отложено")}
        </p>
      ) : (
        <ol className="m-0 flex list-none flex-wrap items-center gap-1 p-0 text-xs" aria-label={t("Шаги")}>
          {DISCUSSION_STEPS.map((s, i) => (
            <li
              key={s.id}
              data-step={s.id}
              aria-current={s.id === step ? "step" : undefined}
              className={cn(
                "rounded px-1.5 py-0.5",
                s.id === step ? "bg-primary font-semibold text-primary-foreground" : i < at ? "bg-muted text-foreground" : "text-muted-foreground",
              )}
            >
              {i > 0 ? <span aria-hidden="true">→ </span> : null}
              {s.label}
            </li>
          ))}
        </ol>
      )}
      {topic.status === "ideas" || topic.status === "open" ? (
        <p className="m-0 text-sm" data-part="round">
          {t("Раунд {rounds} из {max}", { rounds, max: MAX_ROUNDS })}
        </p>
      ) : null}
      {canDrop ? (
        <div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              drop.reset();
              setDropping(true);
            }}
          >
            {t("Отложить…")}
          </Button>
        </div>
      ) : null}
      {dropping ? (
        <PromptDialog
          open
          title={t("Отложить {code}", { code: topic.code })}
          label={t("Почему откладываем")}
          required
          multiline
          confirmLabel={t("Отложить")}
          busy={drop.isPending}
          error={drop.error}
          onConfirm={(reason) => drop.mutate(reason)}
          onClose={() => setDropping(false)}
        />
      ) : (
        <InlineError error={drop.error} title={t("Не отложено")} />
      )}
    </section>
  );
}
