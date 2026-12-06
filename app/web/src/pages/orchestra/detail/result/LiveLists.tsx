import type { ReactNode } from "react";
import type { OrchestraDetail } from "@sheberhana/shared";

import { Badge } from "@/components/ui/badge";
import { t } from "@/i18n";
import { assignmentsOf, decisionsOf, openQuestionsOf } from "./live.ts";

function LiveList({
  part,
  title,
  empty,
  items,
}: {
  part: string;
  title: string;
  empty: string;
  items: { id: number; body: ReactNode }[];
}) {
  const headId = `orchestra-result-${part}`;
  return (
    <section data-part={part} aria-labelledby={headId} className="flex flex-col gap-1">
      <h3 id={headId} className="m-0 flex items-center gap-2 text-xs font-semibold">
        {title}
        <span data-part="count" className="tabular-nums text-muted-foreground" aria-label={t("всего {total}", { total: items.length })}>
          {items.length}
        </span>
      </h3>
      {items.length === 0 ? (
        <p className="m-0 text-xs text-muted-foreground">{empty}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {items.map((it) => (
            <li key={it.id} className="text-sm [overflow-wrap:anywhere]">
              {it.body}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const muted = (s: string) => <span className="text-xs text-muted-foreground">{s}</span>;

/** Растущий итог чата: решения, «кто что делает» и открытые вопросы — из сообщений сборки. */
export function LiveLists({ detail }: { detail: OrchestraDetail }) {
  const { messages, roles } = detail;
  const decisions = decisionsOf(messages, roles);
  const assignments = assignmentsOf(messages, roles);
  const questions = openQuestionsOf(messages, roles);
  return (
    <div data-part="live" className="flex flex-col gap-3">
      <LiveList
        part="decisions"
        title={t("Решения")}
        empty={t("Решений пока нет.")}
        items={decisions.map((d) => ({
          id: d.id,
          body: (
            <>
              {d.text} {muted(`— ${d.who}`)}
            </>
          ),
        }))}
      />
      <LiveList
        part="assignments"
        title={t("Кто что делает")}
        empty={t("Поручений пока нет.")}
        items={assignments.map((a) => ({
          id: a.id,
          body: (
            <>
              <span className="font-medium">{a.to}:</span> {a.text} {muted(t("— поручил {who}", { who: a.who }))}
            </>
          ),
        }))}
      />
      <LiveList
        part="questions"
        title={t("Открытые вопросы")}
        empty={t("Открытых вопросов нет.")}
        items={questions.map((q) => ({
          id: q.id,
          body: (
            <>
              {q.blocking ? (
                <Badge variant="destructive" className="mr-1 h-4 px-1 text-[10px]">
                  {t("ждёт ответа")}
                </Badge>
              ) : null}
              <span className="font-medium">{q.to}:</span> {q.text} {muted(t("— спросил {who}", { who: q.who }))}
            </>
          ),
        }))}
      />
    </div>
  );
}
