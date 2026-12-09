import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowDownToLineIcon,
  BrainIcon,
  CircleHelpIcon,
  FileTextIcon,
  FlagIcon,
  PencilIcon,
  PlayIcon,
  SearchIcon,
  StickyNoteIcon,
  TerminalIcon,
  UserRoundIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react";
import type { Run, RunFeed as Feed, RunFeedItem, RunFeedKind } from "@sheberhana/shared";

import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { IconButton, InlineError, LoadingState } from "@/components/app";
import { t } from "@/i18n";
import { getRunFeed } from "../../../api/run-feed.ts";
import { subscribeEvents } from "../../../events.ts";

/** Насколько близко к низу (px) считается «внизу». */
const STICK_PX = 16;
/** Идущий запуск: лента перечитывается по `run.event` не чаще раза в столько мс. */
export const FEED_THROTTLE_MS = 2000;
/** Мысль длиннее стольких строк свёрнута. */
const THINK_LINES = 3;

export const FEED_KIND_LABEL: Record<RunFeedKind, string> = {
  start: "начало",
  think: "подумал",
  read: "прочитал",
  search: "искал",
  edit: "изменил",
  run: "запустил",
  ask: "спросил",
  note: "заметка",
  owner: "владелец",
  other: "шаг",
  end: "итог",
};

const KIND_ICON: Record<RunFeedKind, LucideIcon> = {
  start: PlayIcon,
  think: BrainIcon,
  read: FileTextIcon,
  search: SearchIcon,
  edit: PencilIcon,
  run: TerminalIcon,
  ask: CircleHelpIcon,
  note: StickyNoteIcon,
  owner: UserRoundIcon,
  other: WrenchIcon,
  end: FlagIcon,
};

const KIND_TONE: Record<RunFeedKind, string> = {
  start: "text-info",
  think: "text-muted-foreground",
  read: "text-foreground",
  search: "text-foreground",
  edit: "text-warning",
  run: "text-primary",
  ask: "text-primary",
  note: "text-muted-foreground",
  owner: "text-info",
  other: "text-muted-foreground",
  end: "text-success",
};

/** `HH:MM:SS` из `YYYY-MM-DD HH:MM:SS`. */
const clock = (ts: string) => ts.slice(11);

/**
 * Ключи пунктов по содержимому (время начала и вид; у совпавших — порядковый номер среди таких же), а не по
 * месту в списке: когда сервис отбрасывает начало длинной ленты, места сдвигаются, и состояние пункта
 * («ещё» у мысли) не должно переезжать на соседний.
 */
export function feedKeys(items: readonly RunFeedItem[]): string[] {
  const seen = new Map<string, number>();
  return items.map((it) => {
    const base = `${it.at}|${it.kind}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return `${base}|${n}`;
  });
}

function ItemText({ item }: { item: RunFeedItem }) {
  const lines = item.text.split("\n");
  const long = item.kind === "think" && lines.length > THINK_LINES;
  const [more, setMore] = useState(false);
  const shown = long && !more ? lines.slice(0, THINK_LINES).join("\n") : item.text;
  return (
    <div className="mt-0.5 min-w-0">
      <pre
        data-part="text"
        className="m-0 rounded-sm bg-muted/40 px-2 py-1 font-mono text-xs leading-[18px] whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]"
      >
        {shown}
        {long && !more ? "…" : null}
      </pre>
      {long ? (
        <button
          type="button"
          aria-expanded={more}
          className="mt-0.5 cursor-pointer text-xs text-primary underline-offset-4 hover:underline"
          onClick={() => setMore((v) => !v)}
        >
          {more ? t("свернуть") : t("ещё")}
        </button>
      ) : null}
    </div>
  );
}

function Item({ item }: { item: RunFeedItem }) {
  const Icon = KIND_ICON[item.kind];
  const rawLabel = FEED_KIND_LABEL[item.kind];
  const label = t(rawLabel);
  const range = item.until && item.until !== item.at ? `${clock(item.at)}–${clock(item.until)}` : clock(item.at);
  const showText = item.text.trim() !== "" && item.text !== item.title;
  return (
    <li
      data-part="item"
      data-kind={item.kind}
      className={cn(
        "grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2 px-2 py-1",
        item.kind === "end" && "mt-1 rounded-sm bg-success/10",
      )}
    >
      <time
        data-part="time"
        className="font-mono text-xs text-muted-foreground tabular-nums"
        title={item.until ? `${item.at} – ${item.until}` : item.at}
        dateTime={item.at.replace(" ", "T")}
      >
        {range}
      </time>
      <div className="min-w-0">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
          <span data-part="kind" className={cn("inline-flex items-center gap-1 text-xs font-medium", KIND_TONE[item.kind])}>
            <Icon aria-hidden="true" className="size-3.5 shrink-0 self-center" />
            {label}
          </span>
          {item.title !== rawLabel && item.title !== label ? (
            <span
              data-part="title"
              className={cn("min-w-0 text-ui [overflow-wrap:anywhere]", item.kind === "end" && "font-semibold")}
            >
              {item.title}
            </span>
          ) : null}
          {item.count > 1 ? (
            <Badge variant="outline" data-part="count" className="h-4 px-1 text-[11px] tabular-nums">
              ×{item.count}
            </Badge>
          ) : null}
        </div>
        {showText ? <ItemText item={item} /> : null}
      </div>
    </li>
  );
}

/**
 * Лента запуска: шаги «подумал / прочитал / изменил / запустил» и итог (разбор лога на сервисе).
 * Идущий запуск (нет `finished` при открытии): `run.event` этого запуска перечитывают ленту не чаще раза
 * в `FEED_THROTTLE_MS`; `run.finished` — перечитывает один раз и снимает подписку.
 */
export function RunFeed({ pid, run }: { pid: number; run: Run }) {
  const runId = run.id;
  const [feed, setFeed] = useState<Feed | null>(null);
  const [error, setError] = useState<unknown>(null);
  /** Подписка на события жива: запуск шёл при открытии и ещё не закончился. */
  const [following, setFollowing] = useState(!run.finished);
  /** Прокрутка ушла от низа. */
  const [away, setAway] = useState(false);
  const runningAtOpen = useRef(!run.finished);
  const box = useRef<HTMLOListElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    let alive = true;
    let seq = 0;
    let off: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    /** Когда лента последний раз перечитывалась по `run.event`. */
    let lastLive = -Infinity;

    const load = () => {
      const my = ++seq;
      getRunFeed(pid, runId).then(
        (f) => {
          if (!alive || my !== seq) return;
          setError(null);
          setFeed(f);
        },
        (err: unknown) => {
          if (!alive || my !== seq) return;
          setError(err);
        },
      );
    };
    const liveLoad = () => {
      timer = null;
      lastLive = Date.now();
      load();
    };

    if (runningAtOpen.current) {
      off = subscribeEvents((e) => {
        if (e.type === "run.event" && e.run_id === runId) {
          if (timer !== null) return;
          const wait = lastLive + FEED_THROTTLE_MS - Date.now();
          if (wait <= 0) liveLoad();
          else timer = setTimeout(liveLoad, wait);
        } else if (e.type === "run.finished" && e.run.id === runId) {
          off?.();
          off = null;
          if (timer !== null) clearTimeout(timer);
          timer = null;
          setFollowing(false);
          load();
        }
      });
    }
    load();
    return () => {
      alive = false;
      off?.();
      off = null;
      if (timer !== null) clearTimeout(timer);
    };
  }, [pid, runId]);

  useLayoutEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [feed]);

  function onScroll() {
    const el = box.current;
    if (!el) return;
    stick.current = el.scrollTop + el.clientHeight >= el.scrollHeight - STICK_PX;
    setAway(!stick.current);
  }

  function toEnd() {
    const el = box.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stick.current = true;
    setAway(false);
  }

  if (feed === null) {
    if (error) return <InlineError error={error} title={t("Лента не открылась")} />;
    return <LoadingState text={t("лента загружается…")} rows={2} />;
  }
  const keys = feedKeys(feed.items);
  return (
    <div className="flex flex-col gap-1.5">
      {error ? <InlineError error={error} title={t("Лента не обновилась")} /> : null}
      {feed.truncated ? (
        <p data-part="truncated" className="m-0 text-xs text-muted-foreground">
          {t("показан конец: лог длинный, целиком — во вкладке «Лог»")}
        </p>
      ) : null}
      {feed.items.length === 0 ? (
        <p className="m-0 py-1 text-xs text-muted-foreground">{t("шагов нет")}</p>
      ) : (
        <div className="relative">
          <ol
            ref={box}
            onScroll={onScroll}
            aria-label={t("Лента запуска {id}", { id: runId })}
            className="m-0 max-h-[60vh] list-none overflow-auto rounded-md border bg-background p-0 py-1"
          >
            {feed.items.map((it, i) => (
              <Item key={keys[i]} item={it} />
            ))}
          </ol>
          {following && away ? (
            <IconButton
              label={t("К концу")}
              icon={<ArrowDownToLineIcon />}
              variant="secondary"
              className="absolute right-3 bottom-2 shadow-sm"
              onClick={toEnd}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}
