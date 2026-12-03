import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ORCHESTRA_GOAL_MAX, type OrchestraDetail } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { InlineError, TextAreaField, notifyOk } from "@/components/app";
import { ideaToOrchestra, qk, rebuildOrchestra } from "../../api.ts";
import { LinkedMarkdown } from "../../markdown/LinkedMarkdown.tsx";
import { putOrchestra } from "../orchestra/detail/use-orchestra.ts";
import { orchestraUrl } from "../orchestra/labels.tsx";

/** Что можно делать с итогом идеи: действия — только на готовом итоге последней сборки. */
export function ideaSummaryAccess(detail: OrchestraDetail, readOnly: boolean): { actions: boolean } {
  return { actions: !readOnly && detail.orchestra.status === "summary" && detail.result.state !== "running" };
}

/** «Продолжить обсуждение»: правки владельца (можно пустые) → пересборка «продолжить», чат идёт дальше с части «что нужно». */
function ContinueForm({ detail }: { detail: OrchestraDetail }) {
  const id = detail.orchestra.id;
  const qc = useQueryClient();
  const [text, setText] = useState("");
  const rebuild = useMutation({
    mutationFn: () => rebuildOrchestra(id, { mode: "continue", text: text.trim() }),
    onSuccess: (d) => {
      qc.setQueryData(qk.orchestra(id), d);
      putOrchestra(qc, d.orchestra);
      void qc.invalidateQueries({ queryKey: ["orchestra", id] });
      void qc.invalidateQueries({ queryKey: ["orchestras"] });
      setText("");
      notifyOk("Обсуждение продолжается");
    },
  });
  return (
    <section data-part="idea-continue" aria-label="Продолжить обсуждение" className="flex flex-col gap-2">
      <TextAreaField
        label="Что уточнить или поправить"
        hint="Необязательно: роли увидят это сообщением владельца и продолжат с части «что нужно»."
        rows={3}
        value={text}
        disabled={rebuild.isPending}
        onChange={(e) => setText(e.target.value)}
      />
      <InlineError error={rebuild.error} />
      <div>
        <Button type="button" variant="outline" disabled={rebuild.isPending} aria-busy={rebuild.isPending || undefined} onClick={() => rebuild.mutate()}>
          Продолжить обсуждение
        </Button>
      </div>
    </section>
  );
}

/** «Передать в оркестр»: цель (по умолчанию — идея) → новый оркестр → переход на него. */
function TransferForm({ pid, detail }: { pid: number; detail: OrchestraDetail }) {
  const id = detail.orchestra.id;
  const idea = detail.orchestra.goal;
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [goal, setGoal] = useState(idea);
  const text = goal.trim();
  const valid = text.length > 0 && goal.length <= ORCHESTRA_GOAL_MAX;
  const transfer = useMutation({
    // цель не менялась — сервис сам возьмёт идею
    mutationFn: () => ideaToOrchestra(id, text === idea.trim() ? undefined : text),
    onSuccess: (o) => {
      void qc.invalidateQueries({ queryKey: qk.orchestras(pid) });
      void qc.invalidateQueries({ queryKey: ["orchestra", id] });
      void qc.invalidateQueries({ queryKey: qk.ideas() });
      notifyOk(`Передано в оркестр №${o.id}`);
      void navigate(orchestraUrl(pid, o.id));
    },
  });
  return (
    <section data-part="idea-transfer" aria-label="Передать в оркестр" className="flex flex-col gap-2">
      <TextAreaField
        label="Цель оркестра"
        hint="По умолчанию — ваша идея. Можно уточнить: оркестр соберёт команду под эту цель."
        required
        rows={3}
        maxLength={ORCHESTRA_GOAL_MAX}
        value={goal}
        disabled={transfer.isPending}
        onChange={(e) => setGoal(e.target.value)}
      />
      <InlineError error={transfer.error} />
      <div>
        <Button type="button" disabled={!valid || transfer.isPending} aria-busy={transfer.isPending || undefined} onClick={() => transfer.mutate()}>
          Передать в оркестр
        </Button>
      </div>
    </section>
  );
}

/**
 * Итог идеи: Markdown (Суть / За / Против / Идеи / Открытые вопросы / Вывод) и действия — «Продолжить обсуждение»
 * и «Передать в оркестр»; после передачи вместо формы — ссылка «Передано в оркестр №N».
 */
export function IdeaSummary({
  pid,
  detail,
  readOnly,
  transferredTo,
}: {
  pid: number;
  detail: OrchestraDetail;
  readOnly: boolean;
  /** Оркестр, куда передан чат (`links.orchestra` идеи); null — не передан; undefined — ещё неизвестно. */
  transferredTo: number | null | undefined;
}) {
  const summary = detail.build.summary;
  const { actions } = ideaSummaryAccess(detail, readOnly);
  const target = transferredTo ?? null;

  return (
    <section data-part="idea-summary" aria-labelledby="idea-summary-title" className="flex min-w-0 flex-col gap-3">
      <h2 id="idea-summary-title" className="m-0 text-sm font-semibold">
        Итог идеи
      </h2>
      {detail.result.state === "running" ? (
        <p data-part="result-running" aria-live="polite" className="m-0 flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner /> собираю итог…
        </p>
      ) : null}
      {summary.trim() ? (
        <div data-part="idea-text">
          <LinkedMarkdown pid={pid} text={summary} />
        </div>
      ) : (
        <p className="m-0 text-sm text-muted-foreground">
          {detail.orchestra.status === "summary" ? "Итог пустой." : "Итог появится, когда роли закончат обсуждение."}
        </p>
      )}
      {target !== null ? (
        <p data-part="idea-transferred" className="m-0 text-sm">
          <Link to={orchestraUrl(pid, target)} className="underline underline-offset-4">
            Передано в оркестр №{target}
          </Link>
        </p>
      ) : null}
      {actions ? (
        <>
          <ContinueForm detail={detail} />
          {transferredTo === null ? <TransferForm pid={pid} detail={detail} /> : null}
        </>
      ) : null}
    </section>
  );
}
