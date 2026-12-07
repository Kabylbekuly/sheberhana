import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ROADMAP_DONE_WHEN_MAX, ROADMAP_TITLE_MAX, RoadmapKeySchema } from "@sheberhana/shared";
import type { RoadmapDoneItem, RoadmapItem, RoadmapKind, RoadmapStatus } from "@sheberhana/shared";
import { InlineError, SelectField, TextAreaField, TextField, notifyOk } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { t } from "@/i18n";
import { createRoadmapItem, qk, updateRoadmapItem } from "../../api.ts";
import { ROADMAP_STATUS_LABEL } from "./labels.tsx";

/** Что открыто: новая версия, новая веха версии `parent` или правка `item` (`released` — версия выпущена: ключ и статус не меняются). */
export type ItemFormTarget =
  | { mode: "create"; kind: "version" }
  | { mode: "create"; kind: "milestone"; parent: RoadmapItem }
  | { mode: "edit"; item: RoadmapItem; locked: boolean };

const STATUS_OPTIONS = (["planned", "active"] as const).map((s) => ({ value: s, label: ROADMAP_STATUS_LABEL[s] }));

/** «Готово, когда» в поле — по пункту на строку; отметки прежних пунктов сохраняются по тексту. */
function doneWhen(text: string, prev: RoadmapDoneItem[]): RoadmapDoneItem[] {
  const was = new Map(prev.map((d) => [d.text, d.done]));
  const seen = new Set<string>();
  const out: RoadmapDoneItem[] = [];
  for (const line of text.split("\n")) {
    const point = line.trim();
    if (!point || seen.has(point)) continue;
    seen.add(point);
    out.push({ text: point, done: was.get(point) ?? false });
  }
  return out;
}

/** Окно «Новая версия», «Новая веха» и правки: ключ (у версии), название, описание, срок, статус, «Готово, когда». */
export function ItemForm({
  pid,
  target,
  onClose,
  onDelete,
}: {
  pid: number;
  target: ItemFormTarget;
  onClose: () => void;
  /** «Удалить» в окне правки; нет — кнопки нет (выпущенная версия и её вехи не удаляются). */
  onDelete?: (item: RoadmapItem) => void;
}) {
  const client = useQueryClient();
  const item = target.mode === "edit" ? target.item : null;
  const kind: RoadmapKind = item ? item.kind : target.mode === "create" ? target.kind : "version";
  const locked = target.mode === "edit" && target.locked;
  const isVersion = kind === "version";

  const [key, setKey] = useState(item?.key ?? "");
  const [title, setTitle] = useState(item?.title ?? "");
  const [goal, setGoal] = useState(item?.goal ?? "");
  const [due, setDue] = useState(item?.due ?? "");
  const [status, setStatus] = useState<RoadmapStatus>(item?.status ?? "planned");
  const [done, setDone] = useState((item?.done_when ?? []).map((d) => d.text).join("\n"));
  const [checked, setChecked] = useState(false);

  const keyCheck = RoadmapKeySchema.safeParse(key.trim());
  const keyError = !isVersion
    ? undefined
    : !key.trim()
      ? t("Нужен ключ версии, например 0.6")
      : keyCheck.success
        ? undefined
        : (keyCheck.error.issues[0]?.message ?? t("неверный ключ"));
  const titleError = title.trim() ? undefined : t("Заполните поле");
  const items = doneWhen(done, item?.done_when ?? []);
  const doneError = items.length > ROADMAP_DONE_WHEN_MAX ? t("Не больше {n} пунктов", { n: ROADMAP_DONE_WHEN_MAX }) : undefined;

  const save = useMutation({
    mutationFn: () => {
      const common = { title: title.trim(), goal, due: due || null, done_when: items };
      if (item) {
        return updateRoadmapItem(pid, item.id, {
          ...common,
          // выпущенная версия: ключ и статус записаны в тег — сервис откажет, поэтому не шлём
          ...(locked ? {} : { status, ...(isVersion ? { key: key.trim() } : {}) }),
        });
      }
      return createRoadmapItem(pid, {
        ...common,
        kind,
        status: status === "active" ? "active" : "planned",
        ...(target.mode === "create" && target.kind === "milestone" ? { parent_id: target.parent.id } : { key: key.trim() }),
      });
    },
    onSuccess: async (saved) => {
      notifyOk(item ? t("Сохранено") : isVersion ? t("Версия создана") : t("Веха создана"), isVersion ? `v${saved.key}` : saved.title);
      await client.invalidateQueries({ queryKey: qk.roadmap(pid) });
      onClose();
    },
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    setChecked(true);
    if (keyError || titleError || doneError || save.isPending) return;
    save.mutate();
  }

  const heading = item
    ? isVersion
      ? t("Версия v{key}", { key: item.key })
      : t("Веха «{title}»", { title: item.title })
    : isVersion
      ? t("Новая версия")
      : t("Новая веха в v{key}", { key: target.mode === "create" && target.kind === "milestone" ? target.parent.key : "" });
  const busy = save.isPending;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent aria-describedby={undefined} showCloseButton={!busy} className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{heading}</DialogTitle>
        </DialogHeader>
        <form className="m-0 flex flex-col gap-4" onSubmit={submit} noValidate>
          {isVersion ? (
            <TextField
              label={t("Ключ")}
              required
              hint={locked ? t("Версия выпущена: ключ записан в тег и не меняется") : t("Идёт в имя тега: 0.6 → v0.6")}
              error={checked ? keyError : undefined}
              value={key}
              disabled={locked}
              onChange={(e) => setKey(e.target.value)}
              placeholder="0.6"
            />
          ) : null}
          <TextField
            label={isVersion ? t("Тема", "roadmap") : t("Название")}
            required
            error={checked ? titleError : undefined}
            value={title}
            maxLength={ROADMAP_TITLE_MAX}
            onChange={(e) => setTitle(e.target.value)}
          />
          <TextAreaField label={t("Описание")} rows={3} value={goal} onChange={(e) => setGoal(e.target.value)} />
          <div className="grid gap-4 sm:grid-cols-2">
            <TextField label={t("Срок")} type="date" value={due} onChange={(e) => setDue(e.target.value)} />
            {locked ? null : (
              <SelectField
                label={t("Статус")}
                options={STATUS_OPTIONS}
                value={status === "released" ? "active" : status}
                onValueChange={(v) => setStatus(v as RoadmapStatus)}
              />
            )}
          </div>
          <TextAreaField
            label={t("Готово, когда")}
            hint={t("По пункту на строку; отметки пунктов сохраняются")}
            error={checked ? doneError : undefined}
            rows={4}
            value={done}
            onChange={(e) => setDone(e.target.value)}
          />
          <InlineError error={save.error} />
          <DialogFooter>
            {item && onDelete ? (
              <Button type="button" variant="ghost" className="text-destructive sm:mr-auto" disabled={busy} onClick={() => onDelete(item)}>
                {t("Удалить")}
              </Button>
            ) : null}
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              {t("Отмена")}
            </Button>
            <Button type="submit" disabled={busy} aria-busy={busy || undefined}>
              {item ? t("Сохранить") : t("Создать")}
              {busy ? " …" : ""}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
