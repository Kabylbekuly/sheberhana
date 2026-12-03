import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { SquareIcon } from "lucide-react";
import type { Exam, ExamItem } from "@sheberhana/shared";
import { getExam, listModels, listProjects, qk, stopExam } from "../../api.ts";
import { ago, duration, money } from "../../format.ts";
import {
  ComplexityBadge,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  Page,
  PageHeader,
  TaskRef,
  notifyOk,
} from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EXAM_STATUS_LABEL, examProgress, modelLabel } from "./exam-bits.ts";

/** Итог задачи экзамена одним словом и пояснение к нему. */
function itemResult(i: ExamItem): { label: string; tone: "default" | "secondary" | "destructive" | "outline"; why?: string } {
  switch (i.status) {
    case "pending":
      return { label: "ждёт", tone: "outline" };
    case "running":
      return { label: "идёт", tone: "default" };
    case "skipped":
      return { label: "не запускалась", tone: "outline", why: "экзамен остановлен раньше" };
    case "error":
      return { label: "сбой", tone: "destructive", why: i.error || undefined };
    case "done":
      if (i.passed) return { label: "прошла", tone: "secondary" };
      return {
        label: "не прошла",
        tone: "destructive",
        why:
          i.outcome === "hold"
            ? `модель поставила задачу на паузу${i.outcome_text ? `: ${i.outcome_text}` : ""}`
            : i.outcome === "none"
              ? "модель не закрыла задачу"
              : i.check_ok === false
                ? "check упал"
                : "изменений нет",
      };
  }
}

const ran = (i: ExamItem) => i.status === "done" || i.status === "error";

function checkText(i: ExamItem): string {
  if (i.check_ok === null) return ran(i) ? "не запускался" : "—";
  return i.check_ok ? "прошёл" : "упал";
}

function filesText(i: ExamItem): string {
  if (!ran(i) || i.file_match === null) return "—";
  return `${Math.round(i.file_match * 100)}% · ${i.files_matched} из ${i.files_expected}`;
}

function Summary({ exam }: { exam: Exam }) {
  return (
    <section aria-label="Сводка по сложности" className="flex flex-col gap-2">
      <h3 className="m-0 text-sm font-semibold">Сводка по сложности</h3>
      {exam.summary.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">
          {exam.status === "running" ? "Появится, когда закончится первая задача." : "Ни одна задача не была прогнана."}
        </p>
      ) : (
        <div className="max-w-2xl overflow-auto rounded-md border border-border">
          <table aria-label="Сводка по сложности" className="w-full caption-bottom border-collapse text-ui">
            <TableHeader>
              <TableRow>
                <TableHead>Сложность</TableHead>
                <TableHead className="text-right">Прошло</TableHead>
                <TableHead className="text-right">Средняя цена</TableHead>
                <TableHead className="text-right">Среднее время</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {exam.summary.map((s) => (
                <TableRow key={s.complexity}>
                  <TableCell>
                    <ComplexityBadge level={s.complexity} />
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {s.passed} из {s.total}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{money(s.avg_cost_usd)}</TableCell>
                  <TableCell className="text-right tabular-nums">{duration(s.avg_seconds)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </table>
        </div>
      )}
    </section>
  );
}

function Items({ exam }: { exam: Exam }) {
  return (
    <section aria-label="Задачи экзамена" className="flex flex-col gap-2">
      <h3 className="m-0 text-sm font-semibold">Задачи</h3>
      {exam.items.length === 0 ? (
        <EmptyState title="В экзамене нет задач" description={exam.reason || "Подходящих влитых задач в проекте не нашлось."} />
      ) : (
        <div className="overflow-auto rounded-md border border-border">
          <table aria-label="Задачи экзамена" className="w-full caption-bottom border-collapse text-ui">
            <TableHeader>
              <TableRow>
                <TableHead>Задача</TableHead>
                <TableHead>Сложность</TableHead>
                <TableHead>Итог</TableHead>
                <TableHead>Check</TableHead>
                <TableHead className="text-right">Совпадение файлов</TableHead>
                <TableHead className="text-right">Цена</TableHead>
                <TableHead className="text-right">Время</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {exam.items.map((i) => {
                const res = itemResult(i);
                return (
                  <TableRow key={i.id} aria-label={i.task_id}>
                    <TableCell className="max-w-80">
                      <TaskRef id={i.task_id} title={i.title} to={`/p/${exam.project_id}/tasks/${encodeURIComponent(i.task_id)}`} />
                    </TableCell>
                    <TableCell>
                      <ComplexityBadge level={i.complexity} />
                    </TableCell>
                    <TableCell>
                      <Badge variant={res.tone} title={res.why}>
                        {res.label}
                      </Badge>
                      {res.why ? <span className="mt-0.5 block max-w-64 truncate text-xs text-muted-foreground" title={res.why}>{res.why}</span> : null}
                    </TableCell>
                    <TableCell className={i.check_ok === false ? "text-destructive" : undefined} title={i.check_ok === false ? i.check_output || undefined : undefined}>
                      {checkText(i)}
                    </TableCell>
                    <TableCell
                      className="text-right tabular-nums"
                      title={ran(i) ? `Файлов во влитом: ${i.files_expected}, у модели: ${i.files_actual}, общих: ${i.files_matched}` : undefined}
                    >
                      {filesText(i)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{ran(i) || i.cost_usd > 0 ? money(i.cost_usd) : "—"}</TableCell>
                    <TableCell className="text-right tabular-nums">{ran(i) ? duration(i.seconds) : "—"}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </table>
        </div>
      )}
    </section>
  );
}

function ExamView({ exam }: { exam: Exam }) {
  const projects = useQuery({ queryKey: qk.projects(), queryFn: () => listProjects() });
  const project = projects.data?.find((p) => p.id === exam.project_id);
  const fact = (title: string, value: React.ReactNode) => (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{title}</dt>
      <dd className="m-0 text-sm tabular-nums">{value}</dd>
    </div>
  );
  return (
    <div className="flex flex-col gap-5">
      <dl aria-label="Экзамен" className="m-0 flex flex-wrap gap-x-8 gap-y-3">
        {fact("Проект", <Link to={`/p/${exam.project_id}`}>{project?.name ?? `Проект ${exam.project_id}`}</Link>)}
        {fact("Движок", exam.engine)}
        {fact("Ход", examProgress(exam))}
        {fact("Потрачено", `${money(exam.cost_usd)} из ${money(exam.budget_usd)}`)}
        {fact("Запущен", <span title={exam.started}>{ago(exam.started)}</span>)}
        {exam.finished ? fact("Закончен", <span title={exam.finished}>{ago(exam.finished)}</span>) : null}
      </dl>
      {exam.reason ? (
        <p className="m-0 text-sm text-muted-foreground">
          {exam.status === "failed" ? "Сбой: " : "Остановлен: "}
          {exam.reason}
        </p>
      ) : null}
      <Summary exam={exam} />
      <Items exam={exam} />
    </div>
  );
}

export function ExamPage() {
  const params = useParams();
  const id = /^\d+$/.test(params.id ?? "") ? Number(params.id) : null;
  const client = useQueryClient();
  const [stopping, setStopping] = useState(false);

  const exam = useQuery({
    queryKey: qk.exam(id ?? 0),
    queryFn: () => getExam(id as number),
    enabled: id !== null,
    // идущий экзамен обновляется сам
    refetchInterval: (q) => (q.state.data?.status === "running" ? 5000 : false),
  });
  const models = useQuery({ queryKey: qk.models(), queryFn: listModels });

  const stop = useMutation({
    mutationFn: () => stopExam(id as number),
    onSuccess: async (saved) => {
      setStopping(false);
      client.setQueryData(qk.exam(saved.id), saved);
      await client.invalidateQueries({ queryKey: qk.exams(saved.project_id) });
      notifyOk("Экзамен остановлен");
    },
  });

  const data = exam.data;
  const name = data ? `Экзамен №${data.id} · ${modelLabel(models.data, data.model)}` : undefined;

  return (
    <Page
      header={
        <PageHeader
          object={name}
          meta={
            data ? (
              <Badge variant={data.status === "running" ? "default" : data.status === "failed" ? "destructive" : "secondary"}>
                {EXAM_STATUS_LABEL[data.status]}
              </Badge>
            ) : undefined
          }
          actions={
            data?.status === "running" ? (
              <Button type="button" variant="outline" size="sm" onClick={() => setStopping(true)}>
                <SquareIcon aria-hidden="true" />
                Остановить
              </Button>
            ) : undefined
          }
        />
      }
    >
      {id === null ? (
        <EmptyState
          title="Экзамен не найден"
          description="В адресе нет номера экзамена."
          action={<Link to="/ratings">К рейтингу</Link>}
        />
      ) : exam.isPending ? (
        <LoadingState rows={4} text="загрузка экзамена…" />
      ) : exam.isError ? (
        <ErrorState error={exam.error} title="Не удалось загрузить экзамен:" onRetry={() => void exam.refetch()} />
      ) : (
        <ExamView exam={exam.data} />
      )}
      <ConfirmDialog
        open={stopping}
        title="Остановить экзамен?"
        text="Задача, которая идёт сейчас, прервётся, остальные не запустятся. Уже полученные итоги останутся."
        confirmLabel="Остановить"
        danger
        busy={stop.isPending}
        error={stop.error}
        onConfirm={() => stop.mutate()}
        onClose={() => {
          setStopping(false);
          stop.reset();
        }}
      />
    </Page>
  );
}
