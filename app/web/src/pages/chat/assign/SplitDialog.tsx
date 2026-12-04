import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PlusIcon, XIcon } from "lucide-react";
import type { RoomTopic } from "@sheberhana/shared";

import { t } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CheckboxField, InlineError, SelectField, TextAreaField, TextField, notifyOk } from "@/components/app";
import { applySplit, getSplit, roomAssignKeys } from "../../../api/room-assign.ts";
import type { Split, SplitItem } from "../../../api/room-assign.ts";
import { getRoom, roomsKeys } from "../../../api/rooms.ts";
import { qk } from "../../../api.ts";
import { useCanWrite } from "../../../auth/viewer.ts";
import { assignable, useAssignees } from "../../task/human/people.ts";
import { PHONE_SAFE_DIALOG } from "../telegram/TelegramDialog.tsx";
import { refreshRoom } from "../use-room.ts";
import { assigneeOptions, decodeAssignee, encodeAssignee, fitsKind, strayLabel } from "./assignee.ts";

// «Распределить» (docs/TEAM-CHAT.md, «Участники и роли»: лид — «кому что», техлид — деление на задачи;
// SPR-46-WEB-HUMAN_ASSIGN). Обращение в escalated: раскладка техлида таблицей — пункт, вид, исполнитель; лид
// правит, удаляет и добавляет пункты и «Создать задачи» (`POST …/split`). Кнопку видят только те, кому сервис
// разрешает распределять (`can_apply`: лид комнаты или владелец).

const KIND_OPTIONS = [
  { value: "ai", label: t("ИИ") },
  { value: "human", label: t("человек") },
];

const emptyItem = (title = ""): SplitItem => ({ title, body: "", kind: "ai", scope: [], assignee: {} });

const CELL = "border-b border-border p-1.5 align-top";

function SplitDialog({ pid, topic, split, onClose }: { pid: number; topic: RoomTopic; split: Split | null; onClose: () => void }) {
  const client = useQueryClient();
  const usable = split && split.status === "open" && split.items.length > 0 ? split : null;
  const [items, setItems] = useState<SplitItem[]>(() => (usable ? usable.items.map((x) => ({ ...x })) : [emptyItem(topic.title)]));
  const [publish, setPublish] = useState(false);
  const [empty, setEmpty] = useState(false);
  const room = useQuery({ queryKey: roomsKeys.roomOverview(pid), queryFn: () => getRoom(pid) });
  const people = useAssignees(pid);
  const persons = assignable(people.data ?? []);
  const members = room.data?.members ?? [];

  const apply = useMutation({
    mutationFn: () =>
      applySplit(pid, topic.num, {
        items: items.map((x) => ({ ...x, title: x.title.trim(), body: x.body.trim() })),
        publish,
        ...(usable ? { split_id: usable.id } : {}),
      }),
    onSuccess: (r) => {
      refreshRoom(client, pid);
      void client.invalidateQueries({ queryKey: qk.tasks(pid) });
      notifyOk(t("Распределено: задач {n}", { n: r.tasks.length }), r.tasks.map((task) => task.id).join(", "));
      onClose();
    },
  });

  const patch = (i: number, p: Partial<SplitItem>) => setItems((old) => old.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const submit = () => {
    if (apply.isPending) return;
    if (items.some((x) => !x.title.trim())) {
      setEmpty(true);
      return;
    }
    apply.mutate();
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !apply.isPending && onClose()}>
      <DialogContent aria-describedby={undefined} className={`${PHONE_SAFE_DIALOG} sm:max-w-4xl`}>
        <DialogHeader>
          <DialogTitle>{t("Распределить {code}", { code: topic.code })}</DialogTitle>
        </DialogHeader>
        {usable ? (
          <div className="flex flex-col gap-1 text-sm">
            <p className="m-0 text-xs text-muted-foreground">{t("Раскладка техлида ({author}), можно править", { author: usable.author })}</p>
            {usable.analysis ? <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{usable.analysis}</p> : null}
          </div>
        ) : (
          <p className="m-0 text-sm text-muted-foreground">{t("Техлид раскладку не предложил — опишите задачи сами.")}</p>
        )}
        <div className="overflow-x-auto">
          <table aria-label={t("Пункты раскладки")} className="w-full min-w-[640px] border-collapse text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th className={`${CELL} font-normal`}>{t("Пункт")}</th>
                <th className={`${CELL} w-28 font-normal`}>{t("Вид")}</th>
                <th className={`${CELL} w-56 font-normal`}>{t("Исполнитель")}</th>
                <th className={`${CELL} w-10`}>
                  <span className="sr-only">{t("Удалить")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((x, i) => {
                const n = i + 1;
                const value = encodeAssignee(x.assignee);
                const options = assigneeOptions(x.kind, members, persons);
                if (!options.some((o) => o.value === value)) options.push({ value, label: strayLabel(value) });
                return (
                  <tr key={i} data-part="split-item">
                    <td className={CELL}>
                      <div className="flex flex-col gap-1.5">
                        <TextField
                          label={t("Пункт {n}: заголовок", { n })}
                          value={x.title}
                          error={empty && !x.title.trim() ? t("Укажите заголовок") : undefined}
                          onChange={(e) => patch(i, { title: e.target.value })}
                        />
                        <TextAreaField label={t("Пункт {n}: описание", { n })} rows={2} value={x.body} onChange={(e) => patch(i, { body: e.target.value })} />
                        {x.kind === "ai" && x.scope.length ? (
                          <p className="m-0 font-mono text-xs break-all text-muted-foreground">{x.scope.join(", ")}</p>
                        ) : null}
                      </div>
                    </td>
                    <td className={CELL}>
                      <SelectField
                        label={t("Пункт {n}: вид", { n })}
                        value={x.kind}
                        options={KIND_OPTIONS}
                        onChange={(e) => {
                          const kind = e.target.value === "human" ? "human" : "ai";
                          patch(i, { kind, assignee: fitsKind(x.assignee, kind) ? x.assignee : {} });
                        }}
                      />
                    </td>
                    <td className={CELL}>
                      <SelectField
                        label={t("Пункт {n}: исполнитель", { n })}
                        value={value}
                        options={options}
                        onChange={(e) => patch(i, { assignee: decodeAssignee(e.target.value) })}
                      />
                    </td>
                    <td className={CELL}>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={t("Удалить пункт {n}", { n })}
                        disabled={items.length === 1}
                        onClick={() => setItems((old) => old.filter((_, j) => j !== i))}
                      >
                        <XIcon aria-hidden="true" />
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button variant="outline" size="sm" disabled={items.length >= 20} onClick={() => setItems((old) => [...old, emptyItem()])}>
            <PlusIcon aria-hidden="true" /> {t("Добавить пункт")}
          </Button>
          <CheckboxField label={t("ИИ-задачи сразу в работу")} checked={publish} onCheckedChange={setPublish} />
        </div>
        <p className="m-0 text-xs text-muted-foreground">
          {publish ? t("ИИ-задачи сразу достанутся исполнителям.") : t("ИИ-задачи будут черновиками — их можно дописать на доске.")}{" "}
          {t("Задачи для человека сразу назначены; обращение перейдёт в «исправляется».")}
        </p>
        <InlineError error={apply.error} title={t("Задачи не созданы")} />
        <DialogFooter>
          <Button variant="outline" disabled={apply.isPending} onClick={onClose}>
            {t("Отмена")}
          </Button>
          <Button disabled={apply.isPending} aria-busy={apply.isPending || undefined} onClick={submit}>
            {t("Создать задачи")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Кнопка «Распределить» в карточке обращения: только escalated и только тем, кому сервис разрешает. */
export function SplitButton({ pid, topic }: { pid: number; topic: RoomTopic }) {
  const [open, setOpen] = useState(false);
  const canWrite = useCanWrite(pid);
  const enabled = canWrite && topic.kind === "case" && topic.status === "escalated";
  const view = useQuery({ queryKey: roomAssignKeys.roomSplit(pid, topic.num), queryFn: () => getSplit(pid, topic.num), enabled, retry: false });
  if (!enabled || !view.data?.can_apply) return null;
  return (
    <>
      <Button size="sm" variant="outline" className="self-start" onClick={() => setOpen(true)}>
        {t("Распределить")}
      </Button>
      {open ? <SplitDialog pid={pid} topic={topic} split={view.data.split} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
