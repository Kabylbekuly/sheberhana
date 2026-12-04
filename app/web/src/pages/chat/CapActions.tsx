import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { SetRoomLimits } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import { InlineError, notifyOk } from "@/components/app";
import { t } from "@/i18n";
import { setRoomLimits } from "../../api/rooms.ts";
import { useViewer } from "../../auth/viewer.ts";
import { isRoomOwner } from "./permissions.ts";
import { refreshRoom } from "./use-room.ts";

/** Начало системного сообщения о потолке расхода (как CAP_MARK на сервере). */
export const CAP_PREFIX = "потолок расхода";
/** Куда поднять и куда опустить потолок одним нажатием, $. */
export const CAP_UP = 50;
export const CAP_DOWN = 3;

/** Под сообщением о потолке — владельцу кнопки «Поднять до $50» и «Уменьшить до $3». */
export function CapActions({ pid, text }: { pid: number; text: string }) {
  const viewer = useViewer();
  const client = useQueryClient();
  const day = text.includes("чата за день");
  const field: keyof SetRoomLimits = day ? "spend_cap_day" : "spend_cap_topic";
  const set = useMutation({
    mutationFn: (usd: number) => setRoomLimits(pid, { [field]: usd }),
    onSuccess: (_r, usd) => {
      refreshRoom(client, pid);
      notifyOk(
        day
          ? t("Потолок чата за день: ${usd} — позовите @роль, чтобы агенты продолжили", { usd })
          : t("Потолок темы: ${usd} — позовите @роль, чтобы агенты продолжили", { usd }),
      );
    },
  });
  if (!text.startsWith(CAP_PREFIX) || !isRoomOwner(viewer)) return null;
  return (
    <span data-part="cap-actions" className="flex flex-wrap items-center justify-center gap-2 pt-1">
      <Button size="sm" variant="outline" disabled={set.isPending} onClick={() => set.mutate(CAP_UP)}>
        {t("Поднять до ${usd}", { usd: CAP_UP })}
      </Button>
      <Button size="sm" variant="ghost" disabled={set.isPending} onClick={() => set.mutate(CAP_DOWN)}>
        {t("Уменьшить до ${usd}", { usd: CAP_DOWN })}
      </Button>
      {set.error ? <InlineError error={set.error} /> : null}
    </span>
  );
}
