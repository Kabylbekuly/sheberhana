import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router";
import { GraduationCapIcon } from "lucide-react";
import {
  EXAM_DEFAULT_BUDGET_USD,
  EXAM_SIZE_MAX,
  EXAM_SIZE_MIN,
  engineProvider,
} from "@sheberhana/shared";
import type { Complexity, Exam, Model, Project } from "@sheberhana/shared";
import { getComplexityUsage, listEngines, listExams, listModels, listProjects, qk, startExam } from "../../api.ts";
import { ago, money } from "../../format.ts";
import { COMPLEXITY_OPTIONS, EmptyState, ErrorState, InlineError, LoadingState, SelectField, TextField } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { EXAM_STATUS_LABEL, examEstimate, examProgress, modelLabel } from "./exam-bits.ts";

const modelsOf = (models: readonly Model[], engine: string): Model[] => {
  const provider = engineProvider(engine);
  return models.filter((m) => m.provider === provider);
};

/** Форма запуска экзамена: движок, модель, проект, число задач, сложность, потолок расхода и оценка расхода. */
function ExamForm({
  projects,
  initialPid,
  onStarted,
  onCancel,
}: {
  projects: Project[];
  initialPid: number;
  onStarted: (exam: Exam) => void;
  onCancel: () => void;
}) {
  const client = useQueryClient();
  const engines = useQuery({ queryKey: qk.engines(), queryFn: listEngines });
  const models = useQuery({ queryKey: qk.models(), queryFn: listModels });

  const [pid, setPid] = useState(initialPid);
  const [engineChoice, setEngineChoice] = useState<string | null>(null);
  const [modelChoice, setModelChoice] = useState<string | null>(null);
  const [size, setSize] = useState("10");
  const [complexity, setComplexity] = useState<Complexity | "">("");
  const [budget, setBudget] = useState(String(EXAM_DEFAULT_BUDGET_USD));
  const [errors, setErrors] = useState<{ size?: string; budget?: string; model?: string }>({});

  const usage = useQuery({ queryKey: qk.complexityUsage(pid), queryFn: () => getComplexityUsage(pid) });

  const engineNames = (engines.data ?? []).filter((e) => e.installed).map((e) => e.name);
  const engine = engineChoice ?? engineNames[0] ?? "";
  const modelList = modelsOf(models.data ?? [], engine);
  const model = modelChoice !== null && modelList.some((m) => m.model_id === modelChoice) ? modelChoice : (modelList[0]?.model_id ?? "");

  const sizeNum = Number(size.trim());
  const sizeOk = size.trim() !== "" && Number.isInteger(sizeNum) && sizeNum >= EXAM_SIZE_MIN && sizeNum <= EXAM_SIZE_MAX;
  const budgetNum = Number(budget.trim().replace(",", "."));
  const budgetOk = budget.trim() !== "" && Number.isFinite(budgetNum) && budgetNum > 0 && budgetNum <= 1000;

  const start = useMutation({
    mutationFn: () =>
      startExam(pid, { engine, model, size: sizeNum, budget_usd: budgetNum, ...(complexity ? { complexity } : {}) }),
    onSuccess: async (exam) => {
      client.setQueryData(qk.exam(exam.id), exam);
      await client.invalidateQueries({ queryKey: qk.exams(pid) });
      onStarted(exam);
    },
  });
  const busy = start.isPending;

  function submit(e: FormEvent) {
    e.preventDefault();
    const next: typeof errors = {};
    if (!sizeOk) next.size = `Целое число от ${EXAM_SIZE_MIN} до ${EXAM_SIZE_MAX}`;
    if (!budgetOk) next.budget = "Сумма больше 0 и не больше 1000";
    if (engine === "" || model === "") next.model = "Выберите движок и модель";
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    start.mutate();
  }

  const estimate = sizeOk ? examEstimate(usage.data, complexity, sizeNum) : null;
  const failed = engines.error ?? models.error;

  if (failed) {
    return (
      <ErrorState
        error={failed}
        title="Не удалось загрузить движки и модели:"
        onRetry={() => {
          void engines.refetch();
          void models.refetch();
        }}
      />
    );
  }
  if (!engines.data || !models.data) return <LoadingState rows={3} text="загрузка движков и моделей…" />;
  if (engineNames.length === 0) {
    return <EmptyState title="Нет установленных движков" description="Экзамен запускает модель через движок — установите его на странице «Движки»." />;
  }

  return (
    <form aria-label="Экзамен модели" noValidate className="m-0 flex flex-col gap-3" onSubmit={submit}>
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField
          label="Движок"
          value={engine}
          disabled={busy}
          options={engineNames.map((e) => ({ value: e, label: e }))}
          onChange={(e) => {
            setEngineChoice(e.target.value);
            setModelChoice(null);
          }}
        />
        <SelectField
          label="Модель"
          value={model}
          disabled={busy || modelList.length === 0}
          error={errors.model ?? (modelList.length === 0 ? "У этого движка нет моделей — добавьте на странице «Модели»" : undefined)}
          options={
            modelList.length > 0
              ? modelList.map((m) => ({ value: m.model_id, label: m.name ?? m.model_id }))
              : [{ value: "", label: "нет моделей" }]
          }
          onChange={(e) => setModelChoice(e.target.value)}
        />
      </div>
      <SelectField
        label="Проект"
        hint="Модель повторит уже влитые задачи этого проекта; ничего не вливается и не пушится."
        value={String(pid)}
        disabled={busy}
        options={projects.map((p) => ({ value: String(p.id), label: p.name }))}
        onChange={(e) => setPid(Number(e.target.value))}
      />
      <div className="grid gap-3 sm:grid-cols-3">
        <TextField
          label="Число задач"
          inputMode="numeric"
          value={size}
          disabled={busy}
          error={errors.size}
          hint={`От ${EXAM_SIZE_MIN} до ${EXAM_SIZE_MAX}.`}
          onChange={(e) => setSize(e.target.value)}
        />
        <SelectField
          label="Сложность задач"
          value={complexity}
          disabled={busy}
          options={[{ value: "", label: "Любая" }, ...COMPLEXITY_OPTIONS]}
          onChange={(e) => setComplexity(e.target.value as Complexity | "")}
        />
        <TextField
          label="Потолок расхода, $"
          inputMode="decimal"
          value={budget}
          disabled={busy}
          error={errors.budget}
          hint="Дойдёт — экзамен остановится."
          onChange={(e) => setBudget(e.target.value)}
        />
      </div>
      <p role="status" aria-label="Оценка расхода" className="m-0 rounded-md border bg-muted/40 px-3 py-2 text-sm">
        {!sizeOk ? (
          <span className="text-muted-foreground">Оценка появится, когда задано число задач.</span>
        ) : usage.isPending ? (
          <span className="text-muted-foreground">считаем оценку…</span>
        ) : usage.isError ? (
          <span className="text-muted-foreground">Оценку посчитать не удалось: расход проекта не загрузился.</span>
        ) : estimate === null ? (
          <span className="text-muted-foreground">
            Оценки нет: по задачам {complexity ? "этой сложности" : "проекта"} ещё нет расхода. Экзамен ограничит потолок.
          </span>
        ) : (
          <>
            ≈ {sizeNum} задач × {money(estimate.avg)} = <strong>{money(estimate.total)}</strong>
            <span className="text-muted-foreground">
              {" "}
              — средняя цена {complexity ? "задачи этой сложности" : "задачи"} в проекте
            </span>
            {budgetOk && estimate.total > budgetNum ? (
              <span className="block text-destructive">Оценка выше потолка — экзамен остановится раньше.</span>
            ) : null}
          </>
        )}
      </p>
      <InlineError error={start.error} title="Не удалось запустить экзамен" />
      <DialogFooter>
        <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>
          Отмена
        </Button>
        <Button type="submit" disabled={busy} aria-busy={busy || undefined}>
          {busy ? <Spinner aria-hidden="true" /> : null}
          Запустить экзамен
        </Button>
      </DialogFooter>
    </form>
  );
}

function ExamLine({ exam, models }: { exam: Exam; models: readonly Model[] | undefined }) {
  const name = modelLabel(models, exam.model);
  return (
    <li
      aria-label={`Экзамен №${exam.id}: ${name}`}
      className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b px-3 py-2 last:border-b-0"
    >
      <Link to={`/ratings/exams/${exam.id}`} className="min-w-40 flex-1 font-medium">
        {name}
        <span className="font-normal text-muted-foreground"> · {exam.engine}</span>
      </Link>
      <Badge variant={exam.status === "running" ? "default" : exam.status === "failed" ? "destructive" : "secondary"} title={exam.reason || undefined}>
        {EXAM_STATUS_LABEL[exam.status]}
      </Badge>
      <span className="text-sm tabular-nums" title="Прогнано задач">
        {examProgress(exam)}
      </span>
      <span className="text-sm tabular-nums" title={`Потрачено из потолка ${money(exam.budget_usd)}`}>
        {money(exam.cost_usd)}
      </span>
      <span className="text-xs text-muted-foreground" title={exam.started}>
        {ago(exam.started)}
      </span>
    </li>
  );
}

function ExamList({ pid, models }: { pid: number; models: readonly Model[] | undefined }) {
  const exams = useQuery({
    queryKey: qk.exams(pid),
    queryFn: () => listExams(pid),
    // идущий экзамен обновляет ход сам
    refetchInterval: (q) => (q.state.data?.some((e) => e.status === "running") ? 5000 : false),
  });
  if (exams.isPending) return <LoadingState rows={2} text="загрузка экзаменов…" />;
  if (exams.isError) {
    return <ErrorState error={exams.error} title="Не удалось загрузить экзамены:" onRetry={() => void exams.refetch()} />;
  }
  if (exams.data.length === 0) {
    return (
      <EmptyState
        title="Экзаменов пока нет"
        description="Экзамен даёт новой модели уже влитые задачи проекта и сравнивает её результат с влитым: прошёл ли check, те ли файлы, сколько стоило."
      />
    );
  }
  return (
    <ul aria-label="Экзамены" className="m-0 flex list-none flex-col overflow-hidden rounded-lg border p-0">
      {exams.data.map((e) => (
        <ExamLine key={e.id} exam={e} models={models} />
      ))}
    </ul>
  );
}

/** Блок «Экзамены моделей» на странице рейтинга: кнопка запуска и список экзаменов выбранного проекта. */
export function ExamsSection() {
  const navigate = useNavigate();
  const projects = useQuery({ queryKey: qk.projects(), queryFn: () => listProjects() });
  const models = useQuery({ queryKey: qk.models(), queryFn: listModels });
  const [chosen, setChosen] = useState<number | null>(null);
  const [open, setOpen] = useState(false);

  const list = projects.data ?? [];
  const pid = chosen !== null && list.some((p) => p.id === chosen) ? chosen : (list[0]?.id ?? null);

  return (
    <section aria-label="Экзамены моделей" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h3 className="m-0 text-sm font-semibold">Экзамены моделей</h3>
          <p className="m-0 text-xs text-muted-foreground">Новая модель повторяет влитые задачи проекта — видно, справится ли она и за сколько.</p>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          {list.length > 1 && pid !== null ? (
            <div className="min-w-40">
              <SelectField
                label="Проект экзаменов"
                value={String(pid)}
                options={list.map((p) => ({ value: String(p.id), label: p.name }))}
                onChange={(e) => setChosen(Number(e.target.value))}
              />
            </div>
          ) : null}
          <Button type="button" variant="outline" disabled={pid === null} onClick={() => setOpen(true)}>
            <GraduationCapIcon aria-hidden="true" />
            Экзамен модели
          </Button>
        </div>
      </div>

      {projects.isPending ? <LoadingState rows={2} text="загрузка проектов…" /> : null}
      {projects.isError ? (
        <ErrorState error={projects.error} title="Не удалось загрузить проекты:" onRetry={() => void projects.refetch()} />
      ) : null}
      {projects.data && pid === null ? (
        <EmptyState title="Нет проектов" description="Экзамен идёт на влитых задачах проекта — сначала подключите проект." />
      ) : null}
      {pid !== null ? <ExamList pid={pid} models={models.data} /> : null}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] overflow-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Экзамен модели</DialogTitle>
            <DialogDescription>
              Модель заново сделает закрытые задачи проекта от состояния до задачи; результат сравнится с тем, что влито.
            </DialogDescription>
          </DialogHeader>
          {open && pid !== null ? (
            <ExamForm
              projects={list}
              initialPid={pid}
              onCancel={() => setOpen(false)}
              onStarted={(exam) => {
                setOpen(false);
                setChosen(exam.project_id);
                void navigate(`/ratings/exams/${exam.id}`);
              }}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </section>
  );
}
