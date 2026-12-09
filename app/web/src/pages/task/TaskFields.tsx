import { useId, type ReactNode } from "react";
import { Link } from "react-router";
import { CopyIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Complexity, Task } from "@sheberhana/shared";
import { isHumanTask } from "@sheberhana/shared";
import {
  AreaBadge,
  COMPLEXITY_OPTIONS,
  ComplexityBadge,
  PersonBadge,
  PriorityBadge,
  StatusBadge,
  notifyError,
  notifyOk,
} from "@/components/app";
import { t } from "@/i18n";
import { qk, updateTask } from "../../api.ts";
import { money, tokens } from "../../format.ts";
import { EstimateFact } from "../plans/labels.tsx";
import { TaskMilestone } from "../roadmap/TaskMilestone.tsx";
import { HumanRows } from "./human/HumanFields.tsx";

const enc = encodeURIComponent;
const MONO = "font-mono text-xs break-all";
const LABEL = "py-1 text-xs text-muted-foreground";

/** Длинное значение: переносится только по дефису или «/», полный текст — в подсказке, рядом «Скопировать». */
export function Copyable({ value, what }: { value: string; what: string }) {
  const copy = () => {
    try {
      Promise.resolve(navigator.clipboard.writeText(value))
        .then(() => notifyOk(t("Скопировано"), value))
        .catch((e: unknown) => notifyError(e));
    } catch (e: unknown) {
      notifyError(e);
    }
  };
  const label = t("Скопировать {what}", { what });
  return (
    <span className="inline-flex max-w-full items-center gap-1">
      <code title={value} className="min-w-0 font-mono text-xs [overflow-wrap:normal] [word-break:normal]">
        {value}
      </code>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={label} title={label} onClick={copy}>
        <CopyIcon aria-hidden="true" />
      </Button>
    </span>
  );
}
const DASH = <span className="text-muted-foreground">—</span>;

function Row({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <>
      <dt className={LABEL}>{label}</dt>
      <dd className="m-0 min-w-0 py-1">{children}</dd>
    </>
  );
}

const text = (v: string | undefined) => (v ? v : DASH);
const person = (v: string | undefined) => (v ? <PersonBadge name={v} /> : DASH);

const NONE = "";

/**
 * Сложность — одно поле: пока задачу можно менять, это список с подписью строки;
 * в работе и в архиве — только значение.
 */
function ComplexityRow({ pid, task }: { pid: number; task: Task }) {
  const client = useQueryClient();
  const selectId = useId();
  const choices = [{ value: NONE, label: t("не задана") }, ...COMPLEXITY_OPTIONS];
  const change = useMutation({
    mutationFn: (value: string) => updateTask(pid, task.id, { complexity: value === NONE ? null : (value as Complexity) }),
    onSuccess: async () => {
      notifyOk(t("Сложность изменена"), task.id);
      await Promise.all([
        client.invalidateQueries({ queryKey: qk.task(pid, task.id) }),
        client.invalidateQueries({ queryKey: qk.tasks(pid) }),
      ]);
    },
    onError: (e) => notifyError(e),
  });
  const editable = task.status !== "work" && task.status !== "old";
  if (!editable) {
    return (
      <Row label={t("Сложность")}>
        {task.complexity ? (
          <ComplexityBadge level={task.complexity} auto={task.complexity_auto} />
        ) : (
          <span className="text-muted-foreground">{t("обычная (не задана)")}</span>
        )}
      </Row>
    );
  }
  return (
    <Row label={<label htmlFor={selectId}>{t("Сложность")}</label>}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Select
          id={selectId}
          size="sm"
          value={task.complexity ?? NONE}
          disabled={change.isPending}
          onValueChange={(v) => change.mutate(v)}
          options={choices}
        />
        {task.complexity && task.complexity_auto ? (
          <span className="text-xs text-muted-foreground">{t("предложена автоматически")}</span>
        ) : null}
        {task.complexity ? null : <span className="text-xs text-muted-foreground">{t("считается обычной")}</span>}
      </div>
    </Row>
  );
}

/** Галочки строгости задачи: без них задача на доверии — агент работает без проверок на пути. */
function StrictFlags({ task }: { task: Task }) {
  const on = [
    task.strict_tests ? t("Тесты") : null,
    task.strict_security ? t("Безопасность") : null,
    task.verify_agent ? t("Проверка другим агентом") : null,
  ].filter((x): x is string => x !== null);
  if (on.length === 0) return <span className="text-muted-foreground" data-testid="strict-flags">{t("на доверии — без проверок")}</span>;
  return <span data-testid="strict-flags">{on.join(", ")}</span>;
}

/**
 * Свойства задачи. Статус, ID, исполнитель и название стоят в сводке под заголовком страницы — здесь остальное.
 * `tasks` — список задач проекта (для статусов зависимостей), пока не загружен — `undefined`.
 */
export function TaskFields({ pid, task, tasks }: { pid: number; task: Task; tasks?: Task[] }) {
  const byId = new Map((tasks ?? []).map((item) => [item.id, item]));
  // у задачи для человека нет движка, ветки, слияния, файлов и проверки — вместо них исполнитель-человек
  const human = isHumanTask(task);
  return (
    <section className="rounded-lg border border-border p-3 text-ui" aria-label={t("Поля задачи")}>
      <dl className="m-0 grid grid-cols-[7.5rem_minmax(0,1fr)] items-baseline gap-x-3">
        <Row label={t("Приоритет")}>
          <PriorityBadge priority={task.priority} />
        </Row>
        <ComplexityRow pid={pid} task={task} />
        {human ? null : (
          <Row label={t("Строгость")}>
            <StrictFlags task={task} />
          </Row>
        )}
        <Row label={t("Область")}>
          <AreaBadge area={task.area} />
        </Row>
        <Row label={t("Веха")}>
          <TaskMilestone key={task.id} pid={pid} taskId={task.id} />
        </Row>
        {human ? <HumanRows pid={pid} task={task} /> : null}
        {human ? null : <Row label={t("Проверяющий")}>{person(task.reviewer)}</Row>}
        {human ? null : <Row label={t("Модель")}>{text(task.model)}</Row>}
        {human ? null : <Row label={t("Движок")}>{text(task.engine)}</Row>}
        <Row label={t("Расход")}>
          {money(task.cost)} · {t("{n} ток.", { n: tokens(task.tokens) })}
        </Row>
        <Row label={t("Время")}>
          {task.estimate_min === undefined && task.actual_min === undefined ? (
            <span className="text-muted-foreground">{t("оценки нет")}</span>
          ) : (
            <EstimateFact estimate={task.estimate_min} actual={task.actual_min} flagOverrun />
          )}
        </Row>
        <Row label={t("Возвраты")}>{task.returns}</Row>
        {human ? null : (
          <Row label={t("Ветка")}>
            <Copyable value={task.branch} what={t("имя ветки")} />
          </Row>
        )}
        {human ? null : <Row label={t("Влита")}>{task.merged ? <code className={MONO}>{task.merged}</code> : DASH}</Row>}
        <Row label={t("Создана")}>{task.created}</Row>
        <Row label={t("Обновлена")}>{task.updated}</Row>
        {human ? null : (
          <Row label={t("Какие файлы можно менять")}>
            {task.scope.length ? (
              <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                {task.scope.map((p) => (
                  <li key={p}>
                    <code className={MONO}>{p}</code>
                  </li>
                ))}
              </ul>
            ) : (
              DASH
            )}
          </Row>
        )}
        <Row label={t("Ждёт задач")}>
          {task.depends_on.length ? (
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {task.depends_on.map((d) => {
                const dep = byId.get(d);
                return (
                  <li key={d} className="flex flex-wrap items-center gap-x-2">
                    <Link to={`/p/${pid}/tasks/${enc(d)}`} className={MONO}>
                      {d}
                    </Link>
                    <span data-testid={`dep-${d}`} className="text-xs text-muted-foreground">
                      {tasks === undefined ? "…" : dep ? <StatusBadge status={dep.status} /> : t("нет на доске")}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            DASH
          )}
        </Row>
      </dl>
      {/* команда проверки длинная: на всю ширину блока, свёрнута, прокручивается вбок и не рвётся по символу */}
      {human ? null : task.check ? (
        <details data-part="check" className="mt-1 border-t border-border pt-2">
          <summary className="cursor-pointer text-xs text-muted-foreground">{t("Проверка")}</summary>
          <pre className="task-check m-0 mt-1.5 overflow-x-auto rounded-md border border-border bg-muted/40 px-2 py-1.5 font-mono text-xs whitespace-pre">
            {task.check}
          </pre>
        </details>
      ) : (
        <dl className="m-0 grid grid-cols-[7.5rem_minmax(0,1fr)] items-baseline gap-x-3">
          <Row label={t("Проверка")}>{DASH}</Row>
        </dl>
      )}
    </section>
  );
}
