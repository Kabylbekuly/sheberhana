import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDownToLineIcon } from "lucide-react";
import type { Run } from "@sheberhana/shared";

import { cn } from "@/lib/utils";
import { IconButton, InlineError, LoadingState } from "@/components/app";
import { t } from "@/i18n";
import { getRunLog } from "../../../api.ts";
import { subscribeEvents } from "../../../events.ts";
import { appendLive, eventLine, parseLog, splitStep } from "./log.ts";
import type { LogLine } from "./log.ts";

/** Насколько близко к низу (px) считается «внизу». */
const STICK_PX = 16;

/** Цвет короткой метки по типу строки. */
const TYPE_TONE: Record<string, string> = {
  start: "text-info",
  text: "text-muted-foreground",
  step: "text-primary",
  end: "text-success",
};

function Line({ line }: { line: LogLine }) {
  const type = line.type || "raw";
  const time = line.time ? line.time.slice(11) : "";
  let body;
  if (line.type === "step") {
    const { tool, rest } = splitStep(line.text);
    body = (
      <span data-part="text" className="min-w-0 whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">
        {tool ? (
          <b data-part="tool" className="font-semibold text-foreground">
            {tool}
          </b>
        ) : null}
        {tool ? " " : null}
        {rest}
      </span>
    );
  } else {
    body = (
      <span
        data-part="text"
        className={cn(
          "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]",
          line.type === "start" && "text-muted-foreground",
          line.type === "end" && "font-semibold",
        )}
      >
        {line.text}
      </span>
    );
  }
  return (
    <div
      data-part="line"
      data-type={type}
      className={cn(
        "grid grid-cols-[auto_2.75rem_minmax(0,1fr)] items-baseline gap-2 px-2 py-px",
        line.type === "end" && "mt-1 rounded-sm bg-success/10 py-1",
      )}
    >
      <time
        data-part="time"
        className="text-muted-foreground tabular-nums"
        title={line.time}
        dateTime={line.time.replace(" ", "T")}
      >
        {time}
      </time>
      <span data-part="type" className={cn("text-[11px] uppercase", TYPE_TONE[line.type] ?? "text-muted-foreground")}>
        {line.type}
      </span>
      {body}
    </div>
  );
}

/**
 * Лог запуска. Идущий запуск (нет `finished` при открытии): после загрузки файла — подписка на события,
 * `run.event` этого запуска дописываются в конец; на `run.finished` — лог перечитывается целиком, подписка снимается.
 */
export function RunLog({ pid, run }: { pid: number; run: Run }) {
  const runId = run.id;
  const [lines, setLines] = useState<LogLine[] | null>(null);
  const [live, setLive] = useState<LogLine[]>([]);
  const [error, setError] = useState<unknown>(null);
  /** Сколько раз лог перечитан после окончания запуска. */
  const [reloads, setReloads] = useState(0);
  /** Прокрутка ушла от низа. */
  const [away, setAway] = useState(false);
  const runningAtOpen = useRef(!run.finished);
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const following = runningAtOpen.current && reloads === 0;

  useEffect(() => {
    let alive = true;
    let off: (() => void) | null = null;
    const follow = runningAtOpen.current && reloads === 0;
    getRunLog(pid, runId).then(
      (text) => {
        if (!alive) return;
        setError(null);
        setLines(parseLog(text));
        setLive([]);
        if (!follow) return;
        off = subscribeEvents((e) => {
          if (e.type === "run.event" && e.run_id === runId) {
            const line = eventLine(e.event);
            if (line) setLive((buf) => appendLive(buf, line));
          } else if (e.type === "run.finished" && e.run.id === runId) {
            off?.();
            off = null;
            setReloads((n) => n + 1);
          }
        });
      },
      (err: unknown) => {
        if (!alive) return;
        setError(err);
      },
    );
    return () => {
      alive = false;
      off?.();
      off = null;
    };
  }, [pid, runId, reloads]);

  useLayoutEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [lines, live]);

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

  if (error) return <InlineError error={error} title={t("Лог не открылся")} />;
  if (lines === null) return <LoadingState text={t("лог загружается…")} rows={2} />;
  if (lines.length === 0 && live.length === 0) return <p className="m-0 py-1 text-xs text-muted-foreground">{t("лога нет")}</p>;
  return (
    <div className="relative">
      <div
        ref={box}
        onScroll={onScroll}
        role="log"
        aria-label={t("Лог запуска {id}", { id: runId })}
        className="max-h-[60vh] overflow-auto rounded-md border bg-background py-1.5 font-mono text-xs leading-[18px]"
      >
        {lines.map((l, i) => (
          <Line key={`f${i}`} line={l} />
        ))}
        {live.map((l, i) => (
          <Line key={`l${i}`} line={l} />
        ))}
      </div>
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
  );
}
