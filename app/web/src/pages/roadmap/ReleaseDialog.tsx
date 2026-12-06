import { useState } from "react";
import { useMutation, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { CopyIcon, TriangleAlertIcon } from "lucide-react";
import type { RoadmapVersionNode, Task } from "@sheberhana/shared";
import { CheckboxField, InlineError, notifyOk } from "@/components/app";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { t, tNodes } from "@/i18n";
import { qk, releaseRoadmapVersion } from "../../api.ts";
import { copyText, versionTasks } from "./labels.tsx";

/** Список изменений текстом: заголовок выпущенной версии и её влитые задачи, как записал сервис. */
export function Changelog({ text, tag }: { text: string; tag: string }) {
  return (
    <div data-part="changelog" className="flex min-w-0 flex-col gap-1.5">
      <pre className="m-0 max-h-[40vh] overflow-auto rounded-md border border-border bg-muted/40 px-2 py-1.5 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
        {text.trim() || t("Список изменений пуст")}
      </pre>
      <Button type="button" variant="outline" size="sm" className="self-start" disabled={!text.trim()} onClick={() => copyText(text, t("список изменений {tag}", { tag }))}>
        <CopyIcon aria-hidden="true" />
        {t("Скопировать список изменений")}
      </Button>
    </div>
  );
}

/**
 * «Выпустить версию»: тег `v<key>`, что войдёт в список изменений (влитые задачи версии и её вех) и предупреждение
 * о невлитых — выпустить без них можно только с явной отметкой. После релиза в том же окне — дата, тег и список изменений.
 */
export function ReleaseDialog({
  pid,
  version,
  tasks,
  onClose,
}: {
  pid: number;
  version: RoadmapVersionNode;
  tasks: UseQueryResult<Task[]>;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const [force, setForce] = useState(false);
  const tag = `v${version.key}`;

  const byId = new Map((tasks.data ?? []).map((x) => [x.id, x]));
  const ids = versionTasks(version);
  const known = ids.map((id) => byId.get(id)).filter((x): x is Task => x !== undefined);
  const merged = known.filter((x) => x.merged);
  const unmerged = known.filter((x) => !x.merged && x.status !== "old");

  const release = useMutation({
    mutationFn: () => releaseRoadmapVersion(pid, version.id, force),
    onSuccess: async (r) => {
      notifyOk(t("Версия {key} выпущена", { key: version.key }), t("тег {tag}", { tag: r.tag }));
      await client.invalidateQueries({ queryKey: qk.roadmap(pid) });
    },
  });
  const busy = release.isPending;
  const done = release.data;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      {/* в итоге релиза закрывает кнопка «Закрыть» внизу: второго одноимённого крестика нет */}
      <DialogContent showCloseButton={!busy && !done}className="max-h-[90vh] overflow-y-auto">
        {done ? (
          <>
            <DialogHeader>
              <DialogTitle>{t("Версия {key} выпущена", { key: version.key })}</DialogTitle>
              <DialogDescription>
                {tNodes("Тег {tag} поставлен {date}. Отправить тег во внешний репозиторий — отдельной командой git.", {
                  tag: <code key="tag" className="font-mono text-xs">{done.tag}</code>,
                  date: done.item.released_at ?? "",
                })}
              </DialogDescription>
            </DialogHeader>
            {done.forced.length > 0 ? (
              <p className="m-0 text-sm text-muted-foreground">{t("Выпущена без невлитых задач: {list}", { list: done.forced.join(", ") })}</p>
            ) : null}
            <Changelog text={done.item.changelog} tag={done.tag} />
            <DialogFooter>
              <Button type="button" onClick={onClose}>
                {t("Закрыть")}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{t("Выпустить версию {key}", { key: version.key })}</DialogTitle>
              <DialogDescription>
                {tNodes(
                  "На основную ветку проекта будет поставлен тег {tag} со списком изменений. Выпущенная версия больше не меняет состав задач.",
                  { tag: <code key="tag" className="font-mono text-xs">{tag}</code> },
                )}
              </DialogDescription>
            </DialogHeader>
            <section aria-label={t("Список изменений")} className="flex min-w-0 flex-col gap-1.5">
              <h4 className="m-0 text-sm font-semibold">{t("Список изменений")}</h4>
              {tasks.isError ? (
                <p className="m-0 text-sm text-muted-foreground">{t("Задачи проекта не загрузились — состав проверит сервис при релизе.")}</p>
              ) : !tasks.data ? (
                <p className="m-0 text-sm text-muted-foreground">{t("задачи…")}</p>
              ) : merged.length === 0 ? (
                <p className="m-0 text-sm text-muted-foreground">{t("Влитых задач нет.")}</p>
              ) : (
                <ul className="m-0 flex max-h-[30vh] list-disc flex-col gap-0.5 overflow-y-auto pl-5 text-sm">
                  {merged.map((x) => (
                    <li key={x.id} className="[overflow-wrap:anywhere]">
                      {x.title} <span className="font-mono text-xs text-muted-foreground">({x.id})</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            {unmerged.length > 0 ? (
              <>
                <Alert className="border-warning/60 text-warning">
                  <TriangleAlertIcon aria-hidden="true" />
                  <AlertTitle>{t("Не влито задач: {n}", { n: unmerged.length })}</AlertTitle>
                  <AlertDescription>
                    <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                      {unmerged.map((x) => (
                        <li key={x.id} className="[overflow-wrap:anywhere]">
                          {x.title} <span className="font-mono text-xs">({x.id})</span>
                        </li>
                      ))}
                    </ul>
                    <span>{t("В список изменений они не попадут.")}</span>
                  </AlertDescription>
                </Alert>
                <CheckboxField label={t("Выпустить без невлитых задач")} checked={force} disabled={busy} onCheckedChange={setForce} />
              </>
            ) : null}
            <InlineError error={release.error} title={t("Версия не выпущена")} />
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
                {t("Отмена")}
              </Button>
              <Button type="button" disabled={busy || (unmerged.length > 0 && !force)} aria-busy={busy || undefined} onClick={() => release.mutate()}>
                {t("Выпустить")}
                {busy ? " …" : ""}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
