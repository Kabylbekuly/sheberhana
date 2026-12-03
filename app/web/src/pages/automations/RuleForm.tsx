import { useMemo, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CreateAutomationSchema, parseCron, type AutomationWhenKind } from "@sheberhana/shared";
import {
  CheckboxField,
  ErrorState,
  InlineError,
  LoadingState,
  SelectField,
  TextAreaField,
  TextField,
} from "@/components/app";
import { Button } from "@/components/ui/button";
import { createAutomation, listTasks, qk, type CreateAutomationInput } from "../../api.ts";
import { STATUS_LABEL } from "../../format.ts";
import { nextCron } from "./describe.ts";

const ACTIONS: Record<AutomationWhenKind, string> = {
  "task.status": "Запустить роль",
  "task.merged": "Перевести черновик в «Новые»",
  "task.returned": "Попросить техлида разрезать или дополнить",
  cron: "Создать задачу по шаблону",
};

const AREA_RE = /^[A-Z]+$/;

export function RuleForm({ pid, onClose }: { pid: number; onClose: () => void }) {
  const client = useQueryClient();
  const [kind, setKind] = useState<AutomationWhenKind>("task.status");
  const [status, setStatus] = useState("review");
  const [area, setArea] = useState("");
  const [role, setRole] = useState("reviewer");
  const [source, setSource] = useState("");
  const [target, setTarget] = useState("");
  const [times, setTimes] = useState("2");
  const [note, setNote] = useState("");
  const [expr, setExpr] = useState("0 3 * * *");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [scope, setScope] = useState("");
  const [taskArea, setTaskArea] = useState("ALL");
  const [draft, setDraft] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const tasks = useQuery({
    queryKey: qk.tasks(pid),
    queryFn: () => listTasks(pid),
    enabled: kind === "task.merged",
  });
  const cron = useMemo(() => parseCron(expr), [expr]);
  const next = useMemo(() => (kind === "cron" ? nextCron(expr) : null), [expr, kind]);

  const save = useMutation({
    mutationFn: (data: CreateAutomationInput) => createAutomation(pid, data),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: qk.automations(pid) });
      onClose();
    },
  });

  const options = (draftOnly: boolean) => [
    { value: "", label: "Выберите задачу" },
    ...(tasks.data ?? [])
      .filter((t) => !draftOnly || (t.status === "draft" && t.id !== source))
      .map((t) => ({ value: t.id, label: `${t.id} — ${t.title}` })),
  ];

  function submit(e: FormEvent) {
    e.preventDefault();
    if (save.isPending) return;

    const trimmedArea = area.trim();
    if ((kind === "task.status" || kind === "task.returned") && trimmedArea && !AREA_RE.test(trimmedArea)) {
      setError(new Error("Область — только латинские заглавные буквы (например, WEB или SERVER)"));
      return;
    }
    if (kind === "task.merged") {
      if (
        !tasks.data?.some((t) => t.id === source) ||
        !tasks.data.some((t) => t.id === target && t.status === "draft") ||
        source === target
      ) {
        setError(new Error("Выберите задачу A и другой черновик B из этого проекта"));
        return;
      }
    }
    if (kind === "task.returned") {
      const n = Number(times);
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        setError(new Error("Число возвратов должно быть целым от 1 до 100"));
        return;
      }
    }
    if (kind === "cron") {
      if (!cron.ok) {
        setError(new Error(`Неверное расписание cron: ${cron.error}`));
        return;
      }
      if (!title.trim()) {
        setError(new Error("Укажите название задачи"));
        return;
      }
      if (!AREA_RE.test(taskArea.trim())) {
        setError(new Error("Область задачи — только латинские заглавные буквы (например, ALL или WEB)"));
        return;
      }
    }

    const filter = trimmedArea ? { area: trimmedArea } : {};
    const when =
      kind === "task.status"
        ? { kind, status, ...filter }
        : kind === "task.merged"
          ? { kind, task_id: source }
          : kind === "task.returned"
            ? { kind, times: Number(times), ...filter }
            : { kind, expr: expr.trim() };
    const then =
      kind === "task.status"
        ? { kind: "start_role", role }
        : kind === "task.merged"
          ? { kind: "ready_task", task_id: target }
          : kind === "task.returned"
            ? { kind: "lead_split", note }
            : {
                kind: "create_task",
                title,
                body,
                scope: scope
                  .split("\n")
                  .map((s) => s.trim())
                  .filter(Boolean),
                area: taskArea.trim(),
                draft,
              };

    const parsed = CreateAutomationSchema.safeParse({ when, then });
    if (!parsed.success) {
      setError(new Error(parsed.error.issues.map((i) => i.message).join("; ")));
      return;
    }
    setError(null);
    save.mutate(parsed.data);
  }

  return (
    <form
      onSubmit={submit}
      noValidate
      className="flex max-w-2xl flex-col gap-4 rounded-lg border border-border p-4"
      aria-label="Новое правило"
    >
      <h3 className="m-0 font-medium">Новое правило</h3>
      <fieldset disabled={save.isPending} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
        <SelectField
          label="Когда"
          value={kind}
          onChange={(e) => {
            setKind(e.target.value as AutomationWhenKind);
            setError(null);
            save.reset();
          }}
          options={[
            { value: "task.status", label: "Задача переходит в статус" },
            { value: "task.merged", label: "Задача A влита" },
            { value: "task.returned", label: "Задача возвращена несколько раз" },
            { value: "cron", label: "По расписанию" },
          ]}
        />
        {kind === "task.status" && (
          <SelectField
            label="Статус"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            options={Object.entries(STATUS_LABEL).map(([value, label]) => ({ value, label }))}
          />
        )}
        {(kind === "task.status" || kind === "task.returned") && (
          <TextField
            label="Область"
            hint="Например WEB или SERVER; пусто — все области"
            value={area}
            onChange={(e) => setArea(e.target.value.toUpperCase())}
            pattern="[A-Z]*"
          />
        )}
        {kind === "task.returned" && (
          <TextField
            label="Число возвратов"
            type="number"
            required
            min={1}
            max={100}
            value={times}
            onChange={(e) => setTimes(e.target.value)}
          />
        )}
        {kind === "task.merged" &&
          (tasks.isPending ? (
            <LoadingState text="Загрузка задач…" rows={2} />
          ) : tasks.isError ? (
            <ErrorState error={tasks.error} onRetry={() => void tasks.refetch()} />
          ) : (
            <>
              {tasks.data.length === 0 && <p className="m-0 text-sm text-muted-foreground">В проекте пока нет задач.</p>}
              <SelectField
                label="Задача A"
                required
                value={source}
                onChange={(e) => {
                  setSource(e.target.value);
                  if (e.target.value === target) setTarget("");
                }}
                options={options(false)}
              />
            </>
          ))}
        {kind === "cron" && (
          <TextField
            label="Cron"
            required
            value={expr}
            onChange={(e) => setExpr(e.target.value)}
            error={!cron.ok ? cron.error : undefined}
            hint={
              <>
                <span>Минуты, часы, день месяца, месяц, день недели. Например: 0 3 * * * — ежедневно в 03:00.</span>
                <br />
                {cron.ok && (
                  <span>
                    Следующий запуск: {next ? next.toLocaleString("ru-RU") : "нет даты в ближайшие 8 лет"}. Расчёт в
                    часовом поясе браузера ({Intl.DateTimeFormat().resolvedOptions().timeZone}); сервис использует свой
                    местный часовой пояс.
                  </span>
                )}
              </>
            }
          />
        )}
        <SelectField
          label="То"
          value={kind}
          options={[{ value: kind, label: ACTIONS[kind] }]}
          disabled
          hint="Для каждого события доступно своё действие."
        />
        {kind === "task.status" && (
          <SelectField
            label="Роль"
            value={role}
            onChange={(e) => setRole(e.target.value)}
            options={[
              { value: "worker", label: "Исполнитель" },
              { value: "reviewer", label: "Проверяющий" },
            ]}
            hint="Исполнитель берёт задачи из «Новые», проверяющий — из «На проверке»."
          />
        )}
        {kind === "task.merged" && tasks.data && (
          <>
            <SelectField
              label="Черновик B"
              required
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              options={options(true)}
            />
            {options(true).length === 1 && (
              <p className="m-0 text-sm text-muted-foreground">
                Нет доступных черновиков. Сначала создайте черновик B в проекте.
              </p>
            )}
          </>
        )}
        {kind === "task.returned" && (
          <TextAreaField label="Указание техлиду" maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
        )}
        {kind === "cron" && (
          <>
            <TextField
              label="Название задачи"
              required
              maxLength={300}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
            <TextAreaField
              label="Описание задачи"
              maxLength={20000}
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
            <TextField
              label="Область задачи"
              required
              pattern="[A-Z]+"
              value={taskArea}
              onChange={(e) => setTaskArea(e.target.value.toUpperCase())}
            />
            <TextAreaField
              label="Пути задачи"
              hint="По одному пути на строку"
              mono
              value={scope}
              onChange={(e) => setScope(e.target.value)}
            />
            <CheckboxField
              label="Создавать черновиком"
              checked={draft}
              onCheckedChange={setDraft}
              hint="Без отметки задача попадёт сразу в «Новые»."
            />
          </>
        )}
      </fieldset>
      <InlineError error={error ?? save.error} />
      <div className="flex gap-2">
        <Button
          type="submit"
          disabled={save.isPending || (kind === "task.merged" && (!tasks.data || tasks.isError))}
          aria-busy={save.isPending}
        >
          {save.isPending ? "Сохранение…" : "Создать правило"}
        </Button>
        <Button type="button" variant="outline" disabled={save.isPending} onClick={onClose}>
          Отмена
        </Button>
      </div>
    </form>
  );
}
