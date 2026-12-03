import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MODEL_PRECEDENCE, MODEL_SOURCE_LABEL } from "@sheberhana/shared";
import type { Model, ModelSource, RoutingSettings } from "@sheberhana/shared";
import { Link } from "react-router";
import { getComplexityUsage, getRouting, listEngines, listModels, qk, updateRouting } from "../../api.ts";
import { ErrorState, InlineError, LoadingState, Page, PageHeader, TextField, notifyOk } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { FallbackEditor } from "./FallbackEditor.tsx";
import { RulesEditor } from "./RulesEditor.tsx";
import { examHint } from "./exam-hint.ts";
import { ByAreaEditor, byAreaBody, byAreaError, rowsOfByArea } from "./ByAreaEditor.tsx";

const SOURCE_HINT: Record<ModelSource, string> = {
  agent: "если модель задана у самого агента, она главнее всего",
  task: "модель, выбранная в задаче",
  project_rule: "правило проекта для сложности задачи",
  global_rule: "правило с этой страницы для сложности задачи",
  engine_default: "если ни одного правила нет, движок берёт свою модель",
};

const emptyLabel = () => "модель движка по умолчанию";

function Form({ initial, engines, models }: { initial: RoutingSettings; engines: string[]; models: Model[] }) {
  const client = useQueryClient();
  const [rules, setRules] = useState(initial.rules);
  const [after, setAfter] = useState(String(initial.escalate_after));
  const [error, setError] = useState<string | undefined>();
  const [areaRows, setAreaRows] = useState(() => rowsOfByArea(initial.by_area));
  const [areaError, setAreaError] = useState<string | undefined>();
  // итоги экзаменов по всем проектам — подсказки у строк; правила работают и без них
  const exams = useQuery({ queryKey: qk.complexityUsage(), queryFn: () => getComplexityUsage() });

  const save = useMutation({
    mutationFn: updateRouting,
    onSuccess: async (saved) => {
      client.setQueryData(qk.routing(), saved);
      await client.invalidateQueries({ queryKey: qk.routing() });
      notifyOk("Сохранено");
    },
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    const text = after.trim();
    const n = Number(text);
    if (text === "" || !Number.isInteger(n) || n < 1 || n > 10) {
      setError("Число от 1 до 10");
      return;
    }
    setError(undefined);
    const why = byAreaError(areaRows);
    setAreaError(why ?? undefined);
    if (why) return;
    save.mutate({ rules, escalate_after: n, ...byAreaBody(areaRows, initial.by_area !== undefined) });
  }

  return (
    <form className="m-0 flex max-w-3xl flex-col gap-4" onSubmit={submit} noValidate>
      <RulesEditor
        value={rules}
        onChange={setRules}
        engines={engines}
        models={models}
        emptyLabel={emptyLabel}
        disabled={save.isPending}
        hint={(level, rule) => examHint(exams.data?.exams, level, rule, models)}
      />
      {exams.isError ? (
        <p className="m-0 text-xs text-muted-foreground">Итоги экзаменов моделей не загрузились — подсказок у строк нет.</p>
      ) : exams.data && !exams.data.exams?.length ? (
        <p className="m-0 text-xs text-muted-foreground">
          Экзаменов моделей ещё не было: запустите на странице <Link to="/ratings">«Рейтинг»</Link> — у строк появятся подсказки,
          какая модель справляется и за сколько.
        </p>
      ) : null}
      <ByAreaEditor
        idPrefix="global"
        rows={areaRows}
        onChange={setAreaRows}
        engines={engines}
        models={models}
        disabled={save.isPending}
        error={areaError}
      />
      <TextField
        label="Повышать после N неудач подряд"
        inputMode="numeric"
        value={after}
        error={error}
        hint="От 1 до 10."
        onChange={(e) => setAfter(e.target.value)}
      />
      <InlineError error={save.error} />
      <div>
        <Button type="submit" disabled={save.isPending} aria-busy={save.isPending || undefined}>
          {save.isPending ? <Spinner aria-hidden="true" /> : null}
          Сохранить
        </Button>
      </div>
    </form>
  );
}

export function RoutingPage() {
  const routing = useQuery({ queryKey: qk.routing(), queryFn: getRouting });
  const engines = useQuery({ queryKey: qk.engines(), queryFn: listEngines });
  const models = useQuery({ queryKey: qk.models(), queryFn: listModels });
  const failed = routing.error ?? engines.error ?? models.error;

  return (
    <Page header={<PageHeader />}>
      <section aria-label="Как выбирается модель" className="flex max-w-3xl flex-col gap-2">
        <h3 className="m-0">Как выбирается модель</h3>
        <ol aria-label="Порядок выбора модели" className="m-0 flex flex-col gap-1 pl-5">
          {MODEL_PRECEDENCE.map((source) => (
            <li key={source}>
              <strong>{MODEL_SOURCE_LABEL[source]}</strong> — {SOURCE_HINT[source]}
            </li>
          ))}
        </ol>
        <p className="m-0 text-muted-foreground">
          Правило с другим движком пропускается. После N неудач подряд на модели из правила — уровень выше; выше
          сложной — задача встаёт на паузу.
        </p>
      </section>
      {failed ? (
        <ErrorState
          error={failed}
          onRetry={() => {
            void routing.refetch();
            void engines.refetch();
            void models.refetch();
          }}
        />
      ) : !routing.data || !engines.data || !models.data ? (
        <LoadingState rows={2} text="загрузка правил…" />
      ) : (
        <>
          <Form initial={routing.data} engines={engines.data.map((e) => e.name)} models={models.data} />
          <FallbackEditor engines={engines.data.map((e) => e.name)} models={models.data} />
        </>
      )}
    </Page>
  );
}
