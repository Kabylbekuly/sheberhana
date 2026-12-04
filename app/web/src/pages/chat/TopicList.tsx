import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { MessagesSquareIcon, PlusIcon } from "lucide-react";
import type { RoomTopic, TopicKind } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { InlineError, SelectField, SwitchField, TextAreaField, TextField } from "@/components/app";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { createRoomTopic } from "../../api/rooms.ts";
import { useCanWrite } from "../../auth/viewer.ts";
import { KIND_LABEL, STATUS_LABEL, TOPIC_GROUPS, chatPageUrl, roomTopicUrl, sortTopics, statusTone } from "./labels.ts";
import { refreshRoom } from "./use-room.ts";

/** Что предзаполнить в «Новой теме»: сообщение общего чата, которое становится темой. */
export interface TopicSeed {
  from_message: number;
  title: string;
}

const NEW_KINDS: TopicKind[] = ["case", "discussion", "question"];

/** Окно «Новая тема»: вид, заголовок, что хотим получить, срок. Успех — переход в тему. */
export function NewTopicDialog({ pid, seed, onClose }: { pid: number; seed: TopicSeed | null; onClose: () => void }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [kind, setKind] = useState<TopicKind>("case");
  const [title, setTitle] = useState(seed?.title ?? "");
  const [brief, setBrief] = useState("");
  const [due, setDue] = useState("");
  const [empty, setEmpty] = useState(false);
  const create = useMutation({
    mutationFn: () =>
      createRoomTopic(pid, {
        kind,
        title: title.trim(),
        brief: brief.trim(),
        ...(due ? { due } : {}),
        ...(seed ? { from_message: seed.from_message } : {}),
      }),
    onSuccess: (d) => {
      refreshRoom(client, pid);
      onClose();
      void navigate(roomTopicUrl(pid, d.topic.num));
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (create.isPending) return;
    if (!title.trim()) {
      setEmpty(true);
      return;
    }
    create.mutate();
  };
  return (
    <Dialog open onOpenChange={(next) => !next && !create.isPending && onClose()}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{seed ? t("Сделать темой") : t("Новая тема")}</DialogTitle>
        </DialogHeader>
        <form className="m-0 flex flex-col gap-4" onSubmit={submit} noValidate>
          <SelectField
            label={t("Вид", "topic")}
            value={kind}
            options={NEW_KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))}
            onChange={(e) => setKind(e.target.value as TopicKind)}
          />
          <TextField
            label={t("Заголовок")}
            required
            value={title}
            error={empty && !title.trim() ? t("Заполните поле") : undefined}
            onChange={(e) => setTitle(e.target.value)}
          />
          <TextAreaField
            label={t("Что хотим получить")}
            hint={kind === "case" ? t("Что не работает и как должно быть") : t("Какой вывод или ответ нужен")}
            rows={3}
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
          />
          <TextField label={t("Срок")} type="date" value={due} onChange={(e) => setDue(e.target.value)} />
          <InlineError error={create.error} title={t("Тема не создана")} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={create.isPending} onClick={onClose}>
              {t("Отмена")}
            </Button>
            <Button type="submit" disabled={create.isPending} aria-busy={create.isPending || undefined}>
              {t("Открыть тему")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Точка тона статуса. */
function StatusDot({ topic }: { topic: RoomTopic }) {
  const tone = statusTone(topic.status);
  return (
    <span
      aria-hidden="true"
      className={cn(
        "size-2 shrink-0 rounded-full",
        tone === "attention" ? "bg-warning" : tone === "done" ? "bg-muted-foreground/40" : "bg-info",
      )}
    />
  );
}

function TopicItem({ pid, topic, current }: { pid: number; topic: RoomTopic; current: boolean }) {
  return (
    <li>
      <Link
        to={roomTopicUrl(pid, topic.num)}
        aria-current={current ? "page" : undefined}
        data-part="topic"
        data-num={topic.num}
        className={cn(
          "flex items-center gap-2 rounded-md px-2 py-1 text-sm text-foreground! no-underline hover:bg-accent",
          current && "bg-accent font-medium",
        )}
      >
        <StatusDot topic={topic} />
        <span className="shrink-0 font-mono text-xs text-muted-foreground">{topic.code}</span>
        <span className="min-w-0 flex-1 truncate">{topic.title}</span>
      </Link>
    </li>
  );
}

/** Темы одной группы по статусам: подзаголовок статуса со счётчиком, под ним темы. */
function TopicGroup({ pid, title, topics, current }: { pid: number; title: string; topics: RoomTopic[]; current: number | null }) {
  const sorted = sortTopics(topics);
  const byStatus: { status: RoomTopic["status"]; items: RoomTopic[] }[] = [];
  for (const topic of sorted) {
    const last = byStatus.at(-1);
    if (last && last.status === topic.status) last.items.push(topic);
    else byStatus.push({ status: topic.status, items: [topic] });
  }
  const open = topics.filter((topic) => statusTone(topic.status) !== "done").length;
  return (
    <section aria-label={title} data-part="topic-group" className="flex flex-col gap-1">
      <h3 className="m-0 flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        {title}
        <span data-part="group-count" className="tabular-nums font-normal normal-case" title={t("Открытых тем")}>
          {open}
        </span>
      </h3>
      {byStatus.length === 0 ? <p className="m-0 px-2 text-xs text-muted-foreground">{t("нет")}</p> : null}
      {byStatus.map((g) => (
        <div key={g.status} data-part="status-group" data-status={g.status}>
          <div className="px-2 pt-1 text-[11px] text-muted-foreground">
            {STATUS_LABEL[g.status]} · <span className="tabular-nums">{g.items.length}</span>
          </div>
          <ul className="m-0 flex list-none flex-col p-0">
            {g.items.map((topic) => (
              <TopicItem key={topic.id} pid={pid} topic={topic} current={topic.num === current} />
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

/**
 * Левая колонка: «Общий чат», фильтр «мои», «Новая тема» и группы «Обращения», «Обсуждения», «Вопросы»
 * по статусам со счётчиками. Тем нет — пустое состояние с «Новой темой».
 */
export function TopicList({
  pid,
  topics,
  current,
  mine,
  onMine,
  onNew,
}: {
  pid: number;
  topics: readonly RoomTopic[];
  current: number | null;
  mine: boolean;
  onMine: (v: boolean) => void;
  onNew: () => void;
}) {
  const canWrite = useCanWrite(pid);
  const none = topics.length === 0 && !mine;
  return (
    <nav aria-label={t("Темы чата")} data-part="topics-column" className="flex min-w-0 flex-col gap-3">
      <Link
        to={chatPageUrl(pid)}
        aria-current={current === null ? "page" : undefined}
        className={cn(
          "flex items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-foreground! no-underline hover:bg-accent",
          current === null && "bg-accent",
        )}
      >
        <MessagesSquareIcon aria-hidden="true" className="size-4" />
        {t("Общий чат")}
      </Link>
      {none ? (
        <div data-part="topics-empty" className="flex flex-col items-start gap-2 rounded-md border border-dashed border-border p-3 text-sm">
          <span className="text-muted-foreground">
            {canWrite ? t("Тем пока нет: баг, обсуждение или вопрос — откройте первую.") : t("Тем пока нет.")}
          </span>
          {canWrite ? (
            <Button size="sm" onClick={onNew}>
              <PlusIcon aria-hidden="true" />
              {t("Новая тема")}
            </Button>
          ) : null}
        </div>
      ) : (
        <>
          <div className="flex items-center gap-2">
            {canWrite ? (
              <Button size="sm" onClick={onNew}>
                <PlusIcon aria-hidden="true" />
                {t("Новая тема")}
              </Button>
            ) : null}
            <SwitchField label={t("Мои")} checked={mine} onCheckedChange={onMine} />
          </div>
          {TOPIC_GROUPS.map((g) => (
            <TopicGroup key={g.id} pid={pid} title={g.title} topics={topics.filter((topic) => g.kinds.includes(topic.kind))} current={current} />
          ))}
        </>
      )}
    </nav>
  );
}
