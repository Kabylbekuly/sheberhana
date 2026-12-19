import { useEffect, useRef, useState, type ReactNode } from "react";
import type { FormEvent } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ColumnsIcon, TriangleAlertIcon } from "lucide-react";
import { TaskIdSchema, cardIncomplete, isHumanTask } from "@sheberhana/shared";
import type { ComplexityEstimateRequest, Task, TaskDetail, UpdateTask } from "@sheberhana/shared";
import { assignTask, createTask, estimateComplexity, getProject, getTask, listEngines, listTasks, qk, readyTasks, startTask, updateTask } from "../../api.ts";
import type { CreateTaskInput } from "../../api.ts";
import { t, tNodes } from "@/i18n";
import { Markdown } from "../../markdown/Markdown.tsx";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Alert } from "@/components/ui/alert";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  CheckboxField,
  COMPLEXITY_OPTIONS,
  ComplexityBadge,
  ConfirmDialog,
  ErrorState,
  InlineError,
  LoadingState,
  Page,
  PageHeader,
  SelectField,
  TextAreaField,
  TextField,
  errorText,
  incompleteInfo,
  incompleteText,
  isMac,
  notifyOk,
  useHotkey,
} from "@/components/app";
import { DEFAULT_BODY } from "./defaultBody.ts";
import { WhoDoes, type WhoKind } from "./WhoDoes.tsx";
import { useTaskFiles } from "../../attachments/useTaskFiles.ts";
import { Attachments, attachmentLink, filesOf } from "../../attachments/Attachments.tsx";
import { VariantDialog } from "../../attachments/VariantDialog.tsx";
import { addVariant, chooseVariant } from "../../markdown/variants.ts";

const MODELS = [
  { value: "", label: t("по умолчанию") },
  { value: "haiku", label: "haiku" },
  { value: "sonnet", label: "sonnet" },
  { value: "opus", label: "opus" },
];
const COMPLEXITIES = [{ value: "", label: t("Не выбрано — оценит сервис") }, ...COMPLEXITY_OPTIONS];
const PRIORITIES = ["P0", "P1", "P2", "P3"].map((p) => ({ value: p, label: p }));

const lines = (s: string): string[] =>
  s
    .split("\n")
    .map((x) => x.trim())
    .filter(Boolean);
const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Начальный список файлов из `?scope=` (поддерживает повторные параметры и разделение запятой или переносом строки). */
function initialScope(search: URLSearchParams): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of search.getAll("scope")) {
    for (const part of raw.split(/[\n,]+/)) {
      const p = part.trim();
      if (p && !seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
  }
  return out.join("\n");
}

/** Есть ли под «## Критерии готовности» хотя бы один пункт с текстом. */
export function hasCriteria(body: string): boolean {
  let inside = false;
  for (const line of body.split("\n")) {
    if (/^##\s/.test(line)) {
      inside = /^##\s+Критерии готовности\s*$/.test(line);
      continue;
    }
    if (inside && /^\s*-\s+\[[ xX]\]\s+\S/.test(line)) return true;
  }
  return false;
}

interface Values {
  sprint: string;
  area: string;
  what: string;
  draft: boolean;
  title: string;
  priority: string;
  complexity: string;
  estimate: string;
  scope: string;
  dependsOn: string;
  check: string;
  engine: string;
  model: string;
  maxTurns: string;
  body: string;
  /** Кто делает: исполнитель-агент или человек. */
  kind: WhoKind;
  /** Исполнитель-человек (id строкой); пусто — не назначена. */
  assignee: string;
  /** Галочки строгости: без них задача на доверии. «Проверка другим агентом» ставится сама при сложности hard. */
  strictTests: boolean;
  strictSecurity: boolean;
  verifyAgent: boolean;
}

function fromTask(task: TaskDetail): Values {
  return {
    sprint: String(task.sprint),
    area: task.area,
    what: "",
    draft: task.status === "draft",
    title: task.title,
    priority: task.priority,
    complexity: task.complexity ?? "",
    estimate: task.estimate_min === undefined ? "" : String(task.estimate_min),
    scope: task.scope.join("\n"),
    dependsOn: task.depends_on.join("\n"),
    check: task.check,
    engine: task.engine ?? "",
    model: task.model ?? "",
    maxTurns: task.max_turns === undefined ? "" : String(task.max_turns),
    body: task.body,
    kind: isHumanTask(task) ? "human" : "ai",
    assignee: task.assignee_user_id === undefined ? "" : String(task.assignee_user_id),
    strictTests: task.strict_tests === true,
    strictSecurity: task.strict_security === true,
    verifyAgent: task.verify_agent === true,
  };
}

/** Только изменённые поля (для `updateTask`). */
function diff(v: Values, task: TaskDetail): UpdateTask {
  const o = fromTask(task);
  const p: UpdateTask = {};
  if (v.title !== o.title) p.title = v.title.trim();
  if (v.priority !== o.priority) p.priority = v.priority as UpdateTask["priority"];
  if (v.complexity !== o.complexity) p.complexity = v.complexity === "" ? null : (v.complexity as UpdateTask["complexity"]);
  if (v.estimate.trim() !== o.estimate) p.estimate_min = v.estimate.trim() === "" ? null : Number(v.estimate);
  if (!same(lines(v.scope), lines(o.scope))) p.scope = lines(v.scope);
  if (!same(lines(v.dependsOn), lines(o.dependsOn))) p.depends_on = lines(v.dependsOn);
  if (v.check !== o.check) p.check = v.check;
  if (v.engine !== o.engine) p.engine = v.engine;
  if (v.model !== o.model) p.model = v.model;
  if (v.maxTurns !== o.maxTurns && v.maxTurns.trim() !== "") p.max_turns = Number(v.maxTurns);
  if (v.body !== o.body) p.body = v.body;
  if (v.strictTests !== o.strictTests) p.strict_tests = v.strictTests;
  if (v.strictSecurity !== o.strictSecurity) p.strict_security = v.strictSecurity;
  if (v.verifyAgent !== o.verifyAgent) p.verify_agent = v.verifyAgent;
  return p;
}

export function TaskFormPage() {
  const params = useParams();
  const pid = Number(params.pid);
  const id = params.id;
  const tasks = useQuery({ queryKey: qk.tasks(pid), queryFn: () => listTasks(pid) });
  const task = useQuery({ queryKey: qk.task(pid, id ?? ""), queryFn: () => getTask(pid, id ?? ""), enabled: !!id });

  // шапка есть и при загрузке, и при ошибке
  const shell = (body: ReactNode) => <Page header={<PageHeader />}>{body}</Page>;
  if (id) {
    if (task.isError) return shell(<ErrorState error={task.error} onRetry={() => void task.refetch()} />);
    if (!task.data || (!tasks.data && !tasks.isError)) return shell(<LoadingState />);
    return <Form key={task.data.id} pid={pid} existing={task.data} tasks={tasks.data ?? []} />;
  }
  if (tasks.isError) return shell(<ErrorState error={tasks.error} onRetry={() => void tasks.refetch()} />);
  if (!tasks.data) return shell(<LoadingState />);
  return <Form pid={pid} tasks={tasks.data} />;
}

function Form({ pid, existing, tasks }: { pid: number; existing?: TaskDetail; tasks: Task[] }) {
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const qc = useQueryClient();
  const project = useQuery({ queryKey: qk.project(pid), queryFn: () => getProject(pid) });
  const engines = useQuery({ queryKey: qk.engines(), queryFn: listEngines });
  const maxSprint = tasks.reduce((m, x) => Math.max(m, x.sprint), 0) || 1;
  const [v, setV] = useState<Values>(() =>
    existing
      ? fromTask(existing)
      : {
          sprint: String(maxSprint),
          area: "",
          what: "",
          draft: true,
          title: "",
          priority: "P2",
          complexity: "",
          estimate: "",
          scope: initialScope(search),
          dependsOn: "",
          check: "",
          engine: "",
          model: "",
          maxTurns: "",
          body: DEFAULT_BODY,
          kind: search.get("kind") === "human" ? "human" : "ai",
          assignee: "",
          strictTests: false,
          strictSecurity: false,
          verifyAgent: false,
        },
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [confirm, setConfirm] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [idTouched, setIdTouched] = useState(false);
  const [dep, setDep] = useState("");
  const [needScope, setNeedScope] = useState(false);
  const [estimateBody, setEstimateBody] = useState<ComplexityEstimateRequest | null>(null);
  const set = <K extends keyof Values>(k: K, val: Values[K]) => setV((s) => ({ ...s, [k]: val }));
  const files = useTaskFiles(pid, existing?.id);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const [variantOpen, setVariantOpen] = useState(false);

  /** Вставляет текст в тело задачи на место курсора (поле не в фокусе — в конец). */
  function insertBody(text: string) {
    const el = bodyRef.current;
    setV((s) => {
      const at = el && document.activeElement === el ? el.selectionStart : s.body.length;
      const before = s.body.slice(0, at);
      const pad = before === "" || before.endsWith("\n") ? "" : "\n";
      return { ...s, body: `${before}${pad}${text}\n${s.body.slice(at)}` };
    });
  }
  const insertFiles = (names: string[]) => insertBody(names.map(attachmentLink).join("\n\n"));

  const newId = "SPR-" + v.sprint + "-" + v.area + "-" + v.what;
  const idValid = TaskIdSchema.safeParse(newId).success;
  const idTaken = !existing && tasks.some((x) => x.id === newId);
  const idProblem = idTaken
    ? t("Такой ID уже занят")
    : idValid
      ? undefined
      : !v.sprint
        ? t("Не указан спринт")
        : !v.area
          ? t("Не указана область, например WEB")
          : !v.what
            ? t("Не указано действие и объект, например ADD_LOGIN_PAGE")
            : t("Спринт — число, область — латинские буквы, действие и объект — латиница, цифры и «_»");
  const idError = existing || !(submitted || idTouched) ? undefined : idProblem;
  const titleError = submitted && !v.title.trim() ? t("Укажите заголовок") : undefined;
  const turnsError = v.maxTurns.trim() !== "" && !/^\d+$/.test(v.maxTurns.trim()) ? t("Целое число") : undefined;
  const estimateError =
    v.estimate.trim() !== "" && !/^[1-9]\d*$/.test(v.estimate.trim()) ? t("Целое число минут, не меньше 1") : undefined;
  const known = new Set(tasks.map((x) => x.id));
  const unknownDeps = lines(v.dependsOn).filter((d) => !known.has(d));
  const areas = [...new Set(tasks.map((x) => x.area))];
  const projectCheck = project.data?.check ? ": " + project.data.check : "";
  const tech = (name: string) => <code className="font-mono text-xs">{name}</code>;

  // движки — из сервиса; движок задачи, которого в сервисе уже нет, остаётся в списке, чтобы не потеряться при правке
  const engineOptions = [
    { value: "", label: t("по умолчанию") },
    ...(engines.data ?? []).map((e) => ({
      value: e.name,
      label: e.installed ? e.name : `${e.name} — ${e.message ?? t("не установлен")}`,
    })),
  ];
  if (v.engine && !engineOptions.some((o) => o.value === v.engine)) {
    engineOptions.push({ value: v.engine, label: engines.data ? t("{name} (нет в сервисе)", { name: v.engine }) : v.engine });
  }
  const engineHint = engines.isError
    ? t("Список движков не загрузился — обновите страницу")
    : !engines.data
      ? t("Загружаю список движков…")
      : engines.data.length === 0
        ? t("В сервисе нет движков")
        : undefined;

  const inWork = existing?.status === "work";
  const human = v.kind === "human";
  // галочки строгости (не у задачи для человека): без них — задача на доверии, проверок на пути нет
  const strictBoxes = human ? null : (
    <div className="flex flex-col gap-1" data-testid="strict-flags">
      <CheckboxField
        label={t("Тесты")}
        hint={t("закрытие ждёт проверку задачи, слияние — тесты")}
        checked={v.strictTests}
        onCheckedChange={(c) => set("strictTests", c)}
      />
      <CheckboxField
        label={t("Безопасность")}
        hint={t("линза security и строгий профиль песочницы")}
        checked={v.strictSecurity}
        onCheckedChange={(c) => set("strictSecurity", c)}
      />
      <CheckboxField
        label={t("Проверка другим агентом")}
        hint={t("ставится сама при сложности «Сложная»")}
        checked={v.verifyAgent}
        onCheckedChange={(c) => set("verifyAgent", c)}
      />
    </div>
  );
  // сервис делает задачу «для человека» назначением и обратно не переводит; взятую агентом — не переназначить
  const kindLocked = !existing
    ? undefined
    : isHumanTask(existing)
      ? t("задача для человека — агенту её не передать")
      : !["draft", "new", "hold"].includes(existing.status)
        ? t("задачу уже делает исполнитель-агент")
        : undefined;
  const title = v.title.trim();
  useEffect(() => {
    if (!title) {
      setEstimateBody(null);
      return;
    }
    const req: ComplexityEstimateRequest = { title };
    if (v.body.trim()) req.body = v.body;
    const sc = lines(v.scope);
    if (sc.length) req.scope = sc;
    const dp = lines(v.dependsOn);
    if (dp.length) req.depends_on = dp;
    const timer = setTimeout(() => setEstimateBody(req), 400);
    return () => clearTimeout(timer);
  }, [title, v.body, v.scope, v.dependsOn]);
  const estimate = useQuery({
    queryKey: estimateBody ? qk.complexityEstimate(estimateBody) : ["routing", "estimate", "none"],
    queryFn: () => estimateComplexity(estimateBody as ComplexityEstimateRequest),
    enabled: !!estimateBody && !inWork,
    retry: false,
  });

  /** Сохранить; `draft` — создать с таким признаком черновика, а не с тем, что в форме. */
  async function save(draft: boolean = v.draft): Promise<string> {
    // задача для человека: назначение (и смена исполнителя) — отдельным запросом после сохранения
    const who = v.assignee === "" ? null : Number(v.assignee);
    if (existing) {
      const patch = diff(v, existing);
      if (Object.keys(patch).length) await updateTask(pid, existing.id, patch);
      const was = existing.assignee_user_id ?? null;
      if (human && (!isHumanTask(existing) || who !== was)) await assignTask(pid, existing.id, who);
      return existing.id;
    }
    const body: CreateTaskInput = { id: newId, title: v.title.trim(), priority: v.priority as CreateTaskInput["priority"], draft };
    if (!human && lines(v.scope).length) body.scope = lines(v.scope);
    if (lines(v.dependsOn).length) body.depends_on = lines(v.dependsOn);
    if (!human && v.check.trim()) body.check = v.check;
    if (v.complexity) body.complexity = v.complexity as CreateTaskInput["complexity"];
    if (v.estimate.trim()) body.estimate_min = Number(v.estimate);
    if (!human && v.engine) body.engine = v.engine;
    if (!human && v.model) body.model = v.model;
    if (!human && v.maxTurns.trim()) body.max_turns = Number(v.maxTurns);
    if (v.body.trim()) body.body = v.body;
    if (!human) {
      body.strict_tests = v.strictTests;
      body.strict_security = v.strictSecurity;
      body.verify_agent = v.verifyAgent;
    }
    await createTask(pid, body);
    if (human) await assignTask(pid, newId, who);
    await files.flush(newId);
    return newId;
  }

  function valid(): boolean {
    setSubmitted(true);
    return !!v.title.trim() && !turnsError && !estimateError && (!!existing || (idValid && !idTaken));
  }

  async function run(okText: string, after?: (tid: string) => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      const tid = await save();
      if (after) await after(tid);
      await Promise.all([qc.invalidateQueries({ queryKey: qk.tasks(pid) }), qc.invalidateQueries({ queryKey: qk.task(pid, tid) })]);
      notifyOk(okText);
      navigate("/p/" + pid + "/tasks/" + tid);
    } catch (e) {
      setError(e);
      setConfirm(false);
    } finally {
      setBusy(false);
    }
  }

  const saved = existing ? t("Сохранено") : t("Задача создана");

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (busy || !valid()) return;
    void run(saved);
  }

  const missing: string[] = [];
  if (!human && lines(v.scope).length === 0) missing.push(t("не указаны файлы, которые можно менять"));
  if (!hasCriteria(v.body)) missing.push(t("нет ни одного пункта с текстом в «Критерии готовности»"));

  function doReady() {
    void run(t("Отправлена в работу"), async (tid) => {
      await readyTasks(pid, [tid]);
    });
  }
  function ready() {
    if (busy || !valid()) return;
    if (missing.length) setConfirm(true);
    else doReady();
  }

  const scopeError =
    needScope && lines(v.scope).length === 0 ? t("Чтобы запустить сразу, укажите файлы, которые можно менять") : undefined;

  /**
   * «Создать и запустить»: задача создаётся не черновиком, и сервис сразу запускает на неё исполнителя.
   * Задача создана, а запуск отклонён — открывается её страница с причиной рядом с «Запустить сейчас».
   */
  async function createAndStart() {
    if (busy || !valid()) return;
    if (lines(v.scope).length === 0) {
      // без списка файлов сервис в запуске откажет — не создаём задачу, которую придётся дозаполнять
      setNeedScope(true);
      document.getElementById("task-scope")?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const tid = await save(false);
      let runner = "";
      let startError: string | null = null;
      try {
        runner = (await startTask(pid, tid)).runner;
      } catch (e) {
        startError = errorText(e) ?? t("неизвестная ошибка");
      }
      await Promise.all([
        qc.invalidateQueries({ queryKey: qk.tasks(pid) }),
        qc.invalidateQueries({ queryKey: qk.task(pid, tid) }),
        qc.invalidateQueries({ queryKey: qk.runners(pid) }),
      ]);
      if (startError === null) notifyOk(t("Задача создана, исполнитель запущен"), t("{runner} возьмёт {tid}", { runner, tid }));
      else notifyOk(t("Задача создана"));
      navigate("/p/" + pid + "/tasks/" + tid, startError === null ? undefined : { state: { startError } });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  useHotkey(
    "mod+enter",
    () => {
      if (busy || confirm || !valid()) return;
      void run(saved);
    },
    { label: t("Отправить форму") },
  );

  // то же правило, что у сервиса: пустой scope — исполнитель не возьмёт; пустая «Цель» или «Что сделать» — предупреждение
  const cardIssue = human ? null : incompleteInfo(lines(v.scope), cardIncomplete(lines(v.scope), v.body));
  const isDraft = existing?.status === "draft";
  const board = "/p/" + pid;
  const back = existing ? board + "/tasks/" + existing.id : board;
  const group = "m-0 text-xs font-semibold uppercase text-muted-foreground";
  return (
    <Page
      header={
        <PageHeader
          actions={
            <>
              {cardIssue ? (
                // у кнопок — короткая метка (полный текст в подсказке и для экранного чтения), причины целиком — в форме
                <a
                  href="#task-issues"
                  role="status"
                  data-part="incomplete"
                  title={incompleteText(cardIssue)}
                  className={
                    "inline-flex shrink-0 items-center gap-1 text-xs whitespace-nowrap no-underline! hover:underline! " +
                    (cardIssue.blocking ? "text-warning!" : "text-muted-foreground!")
                  }
                >
                  <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
                  {cardIssue.blocking ? t("Исполнитель не возьмёт") : t("Не заполнена")}
                  <span className="sr-only">: {cardIssue.reason}</span>
                </a>
              ) : null}
              <Kbd>{isMac() ? "⌘↵" : "Ctrl+↵"}</Kbd>
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => navigate(back)}>
                {t("Отмена")}
              </Button>
              <Button type="submit" form="task-form" size="sm" disabled={busy} aria-busy={busy || undefined}>
                {existing ? t("Сохранить") : t("Создать")}
              </Button>
              {existing || human ? null : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  aria-busy={busy || undefined}
                  title={t("Создать задачу не черновиком и сразу запустить на неё исполнителя")}
                  onClick={() => void createAndStart()}
                >
                  {t("Создать и запустить")}
                </Button>
              )}
            </>
          }
        />
      }
    >
      <form id="task-form" className="m-0 flex flex-col gap-4" onSubmit={onSubmit} noValidate>
        {isDraft ? (
          <Alert className="flex flex-wrap items-center gap-3 py-2">
            <strong>{t("черновик")}</strong>
            <span>·</span>
            <span>{t("исполнителям пока не достаётся")}</span>
            <Button type="button" size="sm" onClick={ready} disabled={busy}>
              {t("Готово к работе")}
            </Button>
          </Alert>
        ) : null}
        {cardIssue ? (
          <section
            id="task-issues"
            aria-label={t("Что не заполнено")}
            className={
              "flex scroll-mt-20 flex-col gap-1 rounded-lg border px-3.5 py-2.5 " +
              (cardIssue.blocking ? "border-warning/40 bg-warning/8" : "border-border bg-muted/50")
            }
          >
            <p className={"m-0 flex items-center gap-1.5 font-semibold " + (cardIssue.blocking ? "text-warning" : "text-foreground")}>
              <TriangleAlertIcon aria-hidden="true" className="size-4 shrink-0" />
              {cardIssue.blocking ? t("Исполнитель не возьмёт задачу") : t("Исполнитель возьмёт, но может понять задачу не так")}
            </p>
            <ul className="m-0 list-disc pl-[1.6rem] text-muted-foreground">
              {cardIssue.reason.split("; ").map((r) => (
                <li key={r}>
                  {r}
                  {/scope/.test(r) ? (
                    <>
                      {" — "}
                      <button
                        type="button"
                        className="cursor-pointer border-0 bg-transparent p-0 text-primary hover:underline"
                        onClick={() => document.getElementById("task-scope")?.focus()}
                      >
                        {t("указать файлы")}
                      </button>
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div className="flex min-w-0 flex-col gap-3">
            <TextField label={t("Заголовок")} required value={v.title} error={titleError} onChange={(e) => set("title", e.target.value)} />
            <Tabs defaultValue="text">
              <TabsList>
                <TabsTrigger value="text">{t("Текст")}</TabsTrigger>
                <TabsTrigger value="preview">{t("Просмотр")}</TabsTrigger>
              </TabsList>
              <TabsContent value="text">
                <TextAreaField
                  ref={bodyRef}
                  label={t("Тело (Markdown)")}
                  mono
                  className="min-h-[60vh]"
                  rows={24}
                  value={v.body}
                  onChange={(e) => set("body", e.target.value)}
                  onPaste={(e) => {
                    const list = filesOf(e.clipboardData.files);
                    if (!list.length) return;
                    e.preventDefault();
                    insertFiles(files.add(list));
                  }}
                  onDrop={(e) => {
                    const list = filesOf(e.dataTransfer.files);
                    if (!list.length) return;
                    e.preventDefault();
                    e.stopPropagation();
                    insertFiles(files.add(list));
                  }}
                />
              </TabsContent>
              <TabsContent value="preview">
                <div className="max-h-[75vh] min-h-[60vh] overflow-auto rounded-md border border-border p-3">
                  <Markdown text={v.body} files={files.resolve} onChooseVariant={(i) => set("body", chooseVariant(v.body, i))} />
                </div>
              </TabsContent>
            </Tabs>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => setVariantOpen(true)}>
                <ColumnsIcon aria-hidden="true" /> {t("Добавить вариант")}
              </Button>
              <span className="text-xs text-muted-foreground">{t("сравнение на выбор: фото, видео, код, текст или ссылка")}</span>
            </div>
            <Attachments files={files} onInsert={insertFiles} />
            <VariantDialog
              open={variantOpen}
              onClose={() => setVariantOpen(false)}
              files={files}
              onAdd={(nv) => set("body", addVariant(v.body, nv))}
            />
          </div>
          <div className="flex min-w-0 flex-col gap-4">
            {!existing ? (
              <section className="flex flex-col gap-2">
                <h3 className={group}>ID</h3>
                <div className="grid grid-cols-[72px_1fr] gap-2">
                  <TextField
                    label={t("Спринт")}
                    required
                    inputMode="numeric"
                    value={v.sprint}
                    onBlur={() => setIdTouched(true)}
                    onChange={(e) => set("sprint", e.target.value.trim())}
                  />
                  <div>
                    <TextField
                      label={t("Область")}
                      required
                      list="task-areas"
                      hint={t("например WEB, SERVER")}
                      onBlur={() => setIdTouched(true)}
                      value={v.area}
                      onChange={(e) => set("area", e.target.value.toUpperCase().replace(/[^A-Z]/g, ""))}
                    />
                    <datalist id="task-areas">
                      {areas.map((a) => (
                        <option key={a} value={a} />
                      ))}
                    </datalist>
                  </div>
                </div>
                <TextField
                  label={t("Действие и объект")}
                  required
                  hint={<>{tNodes("например {code}", { code: tech("ADD_LOGIN_PAGE") })}</>}
                  value={v.what}
                  error={idError}
                  onBlur={() => setIdTouched(true)}
                  onChange={(e) => set("what", e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, ""))}
                />
                <p className={"m-0 break-all font-mono text-xs " + (idError ? "text-destructive" : "text-muted-foreground")}>ID: {newId}</p>
                <CheckboxField label={t("Черновик — исполнителям пока не достаётся")} checked={v.draft} onCheckedChange={(c) => set("draft", c)} />
                {strictBoxes}
              </section>
            ) : null}
            <section className="flex flex-col gap-2">
              <h3 className={group}>{t("Свойства")}</h3>
              <WhoDoes
                pid={pid}
                kind={v.kind}
                assignee={v.assignee}
                kindLocked={kindLocked}
                onKind={(k) => set("kind", k)}
                onAssignee={(a) => set("assignee", a)}
              />
              {existing ? strictBoxes : null}
              <SelectField label={t("Приоритет")} options={PRIORITIES} value={v.priority} onValueChange={(v) => set("priority", v)} />
              <SelectField
                label={t("Сложность")}
                options={COMPLEXITIES}
                value={v.complexity}
                disabled={inWork}
                hint={
                  inWork
                    ? t("нельзя менять, пока задача в работе")
                    : existing?.complexity_auto && v.complexity === (existing.complexity ?? "")
                      ? t("предложено автоматически")
                      : undefined
                }
                onValueChange={(c) =>
                  // «Проверка другим агентом» сама ставится при hard и снимается при уходе с hard; снять можно руками
                  setV((s) => ({ ...s, complexity: c, verifyAgent: c === "hard" ? true : s.complexity === "hard" ? false : s.verifyAgent }))
                }
              />
              {!inWork && estimate.data ? (
                <p className="m-0 flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="complexity-hint">
                  <span className="inline-flex items-center gap-1">
                    {t("Подсказка:")} <ComplexityBadge level={estimate.data.level} /> — {estimate.data.reason}
                  </span>
                  <Button type="button" variant="outline" size="sm" onClick={() => set("complexity", estimate.data.level)}>
                    {t("Взять")}
                  </Button>
                </p>
              ) : null}
              <TextField
                label={t("Оценка, минут")}
                inputMode="numeric"
                hint={t("сколько минут работы исполнителя")}
                error={estimateError}
                value={v.estimate}
                onChange={(e) => set("estimate", e.target.value)}
              />
              {human ? null : (
                <>
                  <SelectField label={t("Движок")} options={engineOptions} hint={engineHint} value={v.engine} onValueChange={(v) => set("engine", v)} />
                  <SelectField label={t("Модель")} options={MODELS} value={v.model} onValueChange={(v) => set("model", v)} />
                  <TextField
                    label={t("Потолок ходов")}
                    inputMode="numeric"
                    placeholder="80"
                    hint={t("Сколько шагов может сделать исполнитель. Пусто — 80")}
                    error={turnsError}
                    value={v.maxTurns}
                    onChange={(e) => set("maxTurns", e.target.value)}
                  />
                </>
              )}
            </section>
            <section className="flex flex-col gap-2">
              <h3 className={group}>{t("Зависимости")}</h3>
              <TextAreaField
                label={t("Ждёт задач")}
                hint={
                  unknownDeps.length ? (
                    t("Предупреждение: неизвестные задачи — {ids}", { ids: unknownDeps.join(", ") })
                  ) : (
                    t("Задачи, которые должны быть готовы раньше. По одной в строке")
                  )
                }
                mono
                rows={2}
                value={v.dependsOn}
                onChange={(e) => set("dependsOn", e.target.value)}
              />
              <TextField
                label={t("Добавить зависимость")}
                list="task-ids"
                hint={t("начните вводить ID задачи проекта")}
                value={dep}
                onChange={(e) => {
                  const val = e.target.value;
                  if (known.has(val) && !lines(v.dependsOn).includes(val)) {
                    set("dependsOn", lines(v.dependsOn).concat(val).join("\n"));
                    setDep("");
                  } else setDep(val);
                }}
              />
              <datalist id="task-ids">
                {tasks.map((x) => (
                  <option key={x.id} value={x.id} />
                ))}
              </datalist>
            </section>
            {human ? null : (
              <>
                <section className="flex flex-col gap-2">
                  <h3 className={group}>{t("Файлы")}</h3>
                  <TextAreaField id="task-scope" label={t("Какие файлы можно менять")} error={scopeError} hint={t("Папки и файлы, которые исполнитель может менять. По одному пути в строке")} mono rows={3} value={v.scope} onChange={(e) => set("scope", e.target.value)} />
                </section>
                <section className="flex flex-col gap-2">
                  <h3 className={group}>{t("Закрытие")}</h3>
                  <TextAreaField
                    label={t("Проверка")}
                    mono
                    rows={2}
                    hint={
                      <>
                        {t("Команда, которая должна пройти перед закрытием")}
                        <br />
                        {t("пусто — команда проекта") + projectCheck}
                      </>
                    }
                    value={v.check}
                    onChange={(e) => set("check", e.target.value)}
                  />
                </section>
              </>
            )}
          </div>
        </div>
        <InlineError error={confirm ? null : error} />
      </form>
      <ConfirmDialog
        open={confirm}
        title={t("Задача заполнена не полностью")}
        text={
          <>
            {t("Всё равно перевести в работу?")}
            <span className="mt-2 block">{missing.join("; ")}</span>
          </>
        }
        confirmLabel={t("Всё равно готово")}
        busy={busy}
        onConfirm={doReady}
        onClose={() => setConfirm(false)}
      />
    </Page>
  );
}
