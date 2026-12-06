import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { DEFAULT_REVIEW_LENSES, DEFAULT_REVIEW_LENSES_FROM, projectProfile } from "@sheberhana/shared";
import type { KitImportResult, Project, ProjectInspection, UpdateProject } from "@sheberhana/shared";
import { createProject, getProject, importKit, inspectProject, listProjectOverview, qk, updateProject } from "../../api.ts";
import { CheckboxField, ErrorState, InlineError, LoadingState, Page, PageHeader, errorText, notifyError, notifyOk } from "@/components/app";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { CircleAlertIcon, TriangleAlertIcon } from "lucide-react";
import { t, tNodes } from "@/i18n";
import { FolderPicker } from "./FolderPicker.tsx";
import { WorkflowDraft } from "./WorkflowDraft.tsx";
import { GitGuardPanel } from "./GitGuardPanel.tsx";
import { KitImportPanel, KitImportSummary } from "./KitImportPanel.tsx";
import { ProjectRouting } from "./ProjectRouting.tsx";
import { ReadinessBlock } from "./Readiness.tsx";
import {
  EMPTY,
  ProjectFields,
  SectionNav,
  cleanLinks,
  firstError,
  fromProject,
  isSection,
  lines,
  normalizeLenses,
  parseBudget,
  parseRunners,
  previewFromForm,
  sameLinks,
  samePreview,
  sameList,
  validate,
  type FieldErrors,
  type FieldWhy,
  type FormState,
  type SectionId,
} from "./ProjectFields.tsx";

export function ProjectFormPage() {
  const { pid } = useParams();
  return pid === undefined ? <NewProjectWizard /> : <EditProject key={pid} pid={Number(pid)} />;
}

/** Открытый раздел формы; смена с полем — после показа раздела фокус уходит в это поле. */
function useSection(wanted: string | null) {
  const [section, setSec] = useState<SectionId>(isSection(wanted) ? wanted : "about");
  const [focus, setFocus] = useState<string | null>(null);

  useEffect(() => {
    if (isSection(wanted)) setSec(wanted);
  }, [wanted]);

  useEffect(() => {
    if (focus === null) return;
    document.getElementById(focus)?.focus();
    setFocus(null);
  }, [focus, section]);

  const set = (id: SectionId, field?: string) => {
    setSec(id);
    if (field) setFocus(field);
  };
  return [section, set] as const;
}

/** Ошибка проверки режима PR (нет gh / не залогинен): показывается у поля «Слияние», а не общим блоком. */
function mergeModeError(error: unknown): string | null {
  const msg = errorText(error);
  if (!msg) return null;
  if (/Режим PR недоступен|GitHub CLI \(gh\)|\bgh auth login\b/i.test(msg)) {
    return msg.replace(/^Error:\s*/, "");
  }
  return null;
}

/* ---------- правка ---------- */

function EditProject({ pid }: { pid: number }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const existing = useQuery({ queryKey: qk.project(pid), queryFn: () => getProject(pid) });
  const [form, setForm] = useState<FormState>(EMPTY);
  const [loaded, setLoaded] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [params] = useSearchParams();
  const wanted = params.get("section");
  const [section, setSection] = useSection(wanted);
  const overview = useQuery({ queryKey: qk.projectOverview(false), queryFn: () => listProjectOverview(false) });
  const readiness = overview.data?.find((p) => p.id === pid)?.readiness;

  // проект, с которого взята форма: когда он меняется снаружи (помощник применил правку по «Разрешить»),
  // форма берёт новые значения — если владелец её не трогал или уже сохранил то же самое
  const [base, setBase] = useState<Project | null>(null);
  useEffect(() => {
    const data = existing.data;
    if (!data) return;
    if (!loaded) {
      setForm(fromProject(data));
      setBase(data);
      setLoaded(true);
      return;
    }
    if (data === base) return;
    const same = (a: FormState, b: FormState) => JSON.stringify(a) === JSON.stringify(b);
    setForm((now) => (base === null || same(now, fromProject(base)) || same(now, fromProject(data)) ? fromProject(data) : now));
    setBase(data);
  }, [existing.data, loaded, base]);

  const save = useMutation({
    mutationFn: async () => {
      const zones = lines(form.conflict_zones);
      const commands = lines(form.commands);
      const clonePaths = lines(form.clone_paths);
      const old = existing.data as Project;
      const prof = projectProfile(old);
      const patch: UpdateProject = {};
      if (form.description !== prof.description) patch.description = form.description;
      if (!sameList(form.stack, prof.stack)) patch.stack = form.stack;
      if (form.goal !== prof.goal) patch.goal = form.goal;
      if (form.rules !== prof.rules) patch.rules = form.rules;
      const links = cleanLinks(form.links);
      if (!sameLinks(links, prof.links)) patch.links = links;
      const runners = parseRunners(form.max_runners);
      if (runners !== null && runners !== prof.max_runners) patch.max_runners = runners;
      const budget = parseBudget(form.budget);
      if (budget !== prof.default_budget_usd && budget !== null) patch.default_budget_usd = budget ?? null;
      if (form.name.trim() !== old.name) patch.name = form.name.trim();
      if (form.path.trim() !== old.path) patch.path = form.path.trim();
      if (form.main_branch.trim() !== old.main_branch) patch.main_branch = form.main_branch.trim();
      if (form.check !== old.check) patch.check = form.check;
      if (form.check_fast !== (old.check_fast ?? "")) patch.check_fast = form.check_fast;
      if (form.merge_check !== (old.merge_check ?? "")) patch.merge_check = form.merge_check;
      if (form.setup !== old.setup) patch.setup = form.setup;
      if (!sameList(clonePaths, old.clone_paths ?? [])) patch.clone_paths = clonePaths;
      const appendOnly = lines(form.append_only);
      if (!sameList(appendOnly, old.append_only ?? [])) patch.append_only = appendOnly;
      const preview = previewFromForm(form);
      if (!samePreview(preview, old.preview)) patch.preview = preview;
      if (!sameList(zones, old.conflict_zones)) patch.conflict_zones = zones;
      if (!sameList(commands, old.commands)) patch.commands = commands;
      if (form.review !== old.review) patch.review = form.review;
      if (!sameList(form.review_lenses, normalizeLenses(old.review_lenses))) patch.review_lenses = form.review_lenses;
      if (form.review_lenses_from !== (old.review_lenses_from ?? DEFAULT_REVIEW_LENSES_FROM)) {
        patch.review_lenses_from = form.review_lenses_from;
      }
      if (form.merge_mode !== (old.merge_mode ?? "local")) patch.merge_mode = form.merge_mode;
      if (form.auto_merge !== old.auto_merge) patch.auto_merge = form.auto_merge;
      if (form.auto_start !== (old.auto_start ?? false)) patch.auto_start = form.auto_start;
      if (form.push_after_merge !== (old.push_after_merge ?? false)) patch.push_after_merge = form.push_after_merge;
      return updateProject(pid, patch);
    },
    onError: (e) => {
      const msg = mergeModeError(e);
      if (msg) {
        setErrors((prev) => ({ ...prev, merge_mode: msg }));
        setSection("work", "pf-merge_mode");
      }
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: qk.projects() });
      await client.invalidateQueries({ queryKey: qk.project(pid) });
      notifyOk(t("Сохранено"));
      navigate("/projects");
    },
  });

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    if (key === "merge_mode") setErrors((e) => (e.merge_mode ? { ...e, merge_mode: undefined } : e));
  };

  function submit(e: FormEvent) {
    e.preventDefault();
    const next = validate(form);
    setErrors(next);
    const first = firstError(next);
    if (first) return setSection(first.section, first.field);
    save.mutate();
  }

  if (existing.isError) {
    return (
      <Page header={<PageHeader />}>
        <ErrorState error={existing.error} onRetry={() => void existing.refetch()} />
      </Page>
    );
  }
  if (!loaded) {
    return (
      <Page header={<PageHeader />}>
        <LoadingState />
      </Page>
    );
  }

  return (
    <Page header={<PageHeader />}>
      <div className="flex max-w-4xl flex-col gap-4">
        {readiness ? <ReadinessBlock pid={pid} readiness={readiness} /> : null}
        <div className="flex flex-col gap-4 md:flex-row md:items-start md:gap-6">
          <SectionNav
            sections={["about", "repo", "check", "rules", "work", "models"]}
            current={section}
            onSelect={(id) => setSection(id)}
            form={form}
            errors={errors}
          />
          <div className="flex min-w-0 max-w-2xl flex-1 flex-col gap-4">
            <form className="flex flex-col gap-4" onSubmit={submit} noValidate hidden={section === "models"}>
              <ProjectFields form={form} onChange={set} errors={errors} section={section} />
              <InlineError error={mergeModeError(save.error) ? null : save.error} />
              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" disabled={save.isPending}>
                  {save.isPending ? <Spinner /> : null}
                  {t("Сохранить")}
                </Button>
              </div>
            </form>
            {section === "repo" ? (
              <Card>
                <CardHeader>
                  <CardTitle className="text-ui">{t("Сторож git")}</CardTitle>
                </CardHeader>
                <CardContent>
                  <GitGuardPanel pid={pid} />
                </CardContent>
              </Card>
            ) : null}
            {section === "repo" ? (
              <Card>
                <CardHeader>
                  <CardTitle className="text-ui">{t("Доска kit")}</CardTitle>
                </CardHeader>
                <CardContent>
                  <KitImportPanel pid={pid} />
                </CardContent>
              </Card>
            ) : null}
            {section === "models" ? (
              <Card>
                <CardHeader>
                  <CardTitle className="text-ui">{t("Выбор модели")}</CardTitle>
                </CardHeader>
                <CardContent>
                  <ProjectRouting pid={pid} />
                </CardContent>
              </Card>
            ) : null}
          </div>
        </div>
      </div>
    </Page>
  );
}

/* ---------- шаги ---------- */

const STEPS = [t("Папка"), t("Что нашли")];

function Steps({ current }: { current: 1 | 2 }) {
  return (
    <div className="flex flex-col gap-1">
      <ol className="m-0 flex list-none items-center gap-2 p-0 text-xs">
        {STEPS.map((title, i) => {
          const n = i + 1;
          const active = n === current;
          return (
            <li key={title} className="flex items-center gap-2" aria-current={active ? "step" : undefined}>
              {i > 0 ? <span aria-hidden="true" className="text-muted-foreground">→</span> : null}
              <span
                className={
                  active
                    ? "flex items-center gap-1.5 rounded-md bg-primary px-2 py-1 font-medium text-primary-foreground"
                    : "flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-muted-foreground"
                }
              >
                <span aria-hidden="true">{n}</span>
                {title}
              </span>
            </li>
          );
        })}
      </ol>
      <p className="m-0 text-xs text-muted-foreground">
        {t("Шаг {n} из {total} · {title}", { n: current, total: 2, title: STEPS[current - 1]! })}
      </p>
    </div>
  );
}

function wizardHeader() {
  return <PageHeader />;
}

/* ---------- мастер ---------- */

/** Что мешает подключить осмотренную папку; пусто — можно идти дальше. */
function blocker(i: ProjectInspection): string {
  if (!i.exists) return t("Папки {path} нет", { path: i.path });
  if (!i.is_dir) return t("{path} — не папка", { path: i.path });
  if (!i.is_git) return t("{path} — не git-репозиторий", { path: i.path });
  return "";
}

/** Корень из ошибки сервиса «… — подпапка репозитория, подключите корень: /x». */
function rootFromError(error: unknown): string | null {
  const m = /подключите корень:\s*(\/.*?)\s*$/.exec(errorText(error) ?? "");
  return m ? m[1]! : null;
}

function formFromSuggest(i: ProjectInspection): FormState {
  const s = i.suggest;
  return {
    ...EMPTY,
    name: s.name.value,
    path: i.root ?? i.path,
    main_branch: s.main_branch.value || "main",
    check: s.check.value,
    setup: s.setup.value,
    conflict_zones: s.conflict_zones.value.join("\n"),
    commands: s.commands.value.join("\n"),
    stack: [...new Set(i.stacks.map((x) => x.kind))],
  };
}

function whyFromSuggest(i: ProjectInspection): FieldWhy {
  const s = i.suggest;
  return {
    stack: i.stacks.length ? t("по разбору репозитория") : undefined,
    name: s.name.why,
    path: t("корень git-репозитория"),
    main_branch: s.main_branch.why,
    check: s.check.why,
    setup: s.setup.why,
    conflict_zones: s.conflict_zones.why,
    commands: s.commands.why,
  };
}

function kitLabel(c: NonNullable<ProjectInspection["kit"]>["counts"]): string {
  return t(
    "Перенести задачи из доски kit: новые {new}, пауза {hold}, готово {done}, архив {old}; из work и review — как новые ({work})",
    { new: c.new, hold: c.hold, done: c.done, old: c.old, work: c.work + c.review },
  );
}

const DIRTY_SHOWN = 5;

function Found({ i }: { i: ProjectInspection }) {
  const dirty = i.dirty.slice(0, DIRTY_SHOWN);
  const more = i.dirty_count - dirty.length;
  return (
    <div className="flex max-w-2xl flex-col gap-3">
      <Card>
        <CardContent>
          <dl className="m-0 flex flex-col gap-3">
            <Fact label={t("Корень")}>
              <span className="font-mono text-xs break-all">{i.root ?? i.path}</span>
            </Fact>
            <Fact label={t("Текущая ветка")}>
              <span className="font-mono text-xs break-all">{i.current_branch ?? "—"}</span>
            </Fact>
            <Fact label={t("Основная ветка")}>
              <span className="font-mono text-xs break-all">{i.suggest.main_branch.value || "main"}</span>
            </Fact>
            <Fact label={t("Стек")}>
              {i.stacks.length === 0 ? (
                t("не определён")
              ) : (
                <ul className="m-0 flex list-none flex-col gap-1 p-0">
                  {i.stacks.map((s) => (
                    <li key={`${s.dir}:${s.kind}`}>
                      <span className="font-mono text-xs">{s.dir || t("корень")}</span>: {s.kind}{" "}
                      <span className="text-xs text-primary">— {s.why}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Fact>
            <Fact label={t("Доска kit")}>
              {i.kit ? (
                <>
                  <span>
                    {t("новые {new}, в работе {work}, на проверке {review}, пауза {hold}, готово {done}, архив {old}", {
                      new: i.kit.counts.new,
                      work: i.kit.counts.work,
                      review: i.kit.counts.review,
                      hold: i.kit.counts.hold,
                      done: i.kit.counts.done,
                      old: i.kit.counts.old,
                    })}
                  </span>
                  {i.kit.notes.length ? (
                    <ul className="m-0 mt-1 flex list-none flex-col gap-1 p-0 text-xs text-muted-foreground">
                      {i.kit.notes.map((n) => (
                        <li key={n}>{n}</li>
                      ))}
                    </ul>
                  ) : null}
                </>
              ) : (
                t("нет")
              )}
            </Fact>
          </dl>
        </CardContent>
      </Card>
      {i.warnings.length || i.dirty_count ? (
        <Alert role="status" className="border-amber-500/50 text-amber-700 dark:text-amber-400">
          <TriangleAlertIcon aria-hidden="true" />
          <AlertDescription className="text-current">
            {i.warnings.length ? (
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {i.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            ) : null}
            {dirty.length ? (
              <p>
                {tNodes("Незакоммиченные ({n}): {files}", {
                  n: i.dirty_count,
                  files: (
                    <span key="files" className="font-mono text-xs break-all">
                      {dirty.join(", ")}
                    </span>
                  ),
                })}
                {more > 0 ? t(" и ещё {n}", { n: more }) : ""}
              </p>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 sm:grid-cols-[9rem_1fr] sm:gap-3">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="m-0 min-w-0">{children}</dd>
    </div>
  );
}

/** Экран после подключения: что делать дальше. */
function NextSteps(props: { project: Project; imported: KitImportResult | null; kitError: unknown }) {
  const { project: p, imported, kitError } = props;
  const steps = [
    { label: t("Заполнить базу знаний"), to: `/p/${p.id}/kb`, why: t("Агенты читают её перед работой: что строим и как принято.") },
    { label: t("Запустить исполнителей"), to: `/p/${p.id}/agents`, why: t("Без исполнителей некому брать задачи проекта.") },
    { label: t("Составить первый план"), to: `/p/${p.id}/tasks/quick`, why: t("Напишите обычным текстом, что нужно, — техлид разобьёт на задачи.") },
    { label: t("Открыть доску"), to: `/p/${p.id}`, why: t("Сразу к задачам проекта.") },
  ];
  return (
    <div className="flex max-w-2xl flex-col gap-3">
      <h3 className="m-0 text-base font-semibold">{t("Проект «{name}» подключён. Что дальше", { name: p.name })}</h3>
      {kitError ? <InlineError title={t("Проект подключён, но задачи kit не перенесены:")} error={kitError} /> : null}
      {imported ? <KitImportSummary result={imported} /> : null}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {steps.map((s, i) => (
          <li key={s.to} className="m-0 flex flex-wrap items-center gap-3 rounded-lg border border-border bg-card p-3">
            <Button asChild variant={i === 0 ? "default" : "outline"}>
              <Link to={s.to}>{s.label}</Link>
            </Button>
            <span className="text-xs text-muted-foreground">{s.why}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function NewProjectWizard() {
  const navigate = useNavigate();
  const client = useQueryClient();
  const [pick, setPick] = useState("");
  const [found, setFound] = useState<ProjectInspection | null>(null);
  const [problem, setProblem] = useState("");
  const [subRoot, setSubRoot] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY);
  const [why, setWhy] = useState<FieldWhy>({});
  const [errors, setErrors] = useState<FieldErrors>({});
  const [withKit, setWithKit] = useState(true);
  const [created, setCreated] = useState<Project | null>(null);
  const [imported, setImported] = useState<KitImportResult | null>(null);
  const [section, setSection] = useSection(null);

  const inspect = useMutation({
    mutationFn: (path: string) => inspectProject(path),
    onMutate: () => {
      setProblem("");
      setSubRoot(null);
    },
    onSuccess: (i) => {
      const bad = blocker(i);
      if (bad) return setProblem(bad);
      if (!i.is_root && i.root) {
        setProblem(t("{path} — подпапка репозитория, подключите корень: {root}", { path: i.path, root: i.root }));
        setSubRoot(i.root);
        return;
      }
      setFound(i);
      setForm(formFromSuggest(i));
      setWhy(whyFromSuggest(i));
      setErrors({});
      setWithKit(true);
    },
    onError: (e) => setSubRoot(rootFromError(e)),
  });

  const look = (path: string) => {
    const p = path.trim();
    if (!p) return;
    setPick(p);
    inspect.mutate(p);
  };

  const connect = useMutation({
    mutationFn: async () => {
      const budget = parseBudget(form.budget);
      const clonePaths = lines(form.clone_paths);
      const p = await createProject({
        name: form.name.trim(),
        path: form.path.trim(),
        main_branch: form.main_branch.trim() || "main",
        check: form.check,
        check_fast: form.check_fast,
        ...(form.merge_check.trim() ? { merge_check: form.merge_check } : {}),
        setup: form.setup,
        ...(clonePaths.length > 0 ? { clone_paths: clonePaths } : {}),
        ...(lines(form.append_only).length > 0 ? { append_only: lines(form.append_only) } : {}),
        ...(previewFromForm(form) ? { preview: previewFromForm(form) } : {}),
        conflict_zones: lines(form.conflict_zones),
        commands: lines(form.commands),
        review: form.review,
        ...(!sameList(form.review_lenses, DEFAULT_REVIEW_LENSES) ? { review_lenses: form.review_lenses } : {}),
        ...(form.review_lenses_from !== DEFAULT_REVIEW_LENSES_FROM ? { review_lenses_from: form.review_lenses_from } : {}),
        ...(form.merge_mode !== "local" ? { merge_mode: form.merge_mode } : {}),
        auto_merge: form.auto_merge,
        description: form.description,
        stack: form.stack,
        goal: form.goal,
        rules: form.rules,
        links: cleanLinks(form.links),
        max_runners: parseRunners(form.max_runners) ?? 2,
        ...(typeof budget === "number" ? { default_budget_usd: budget } : {}),
      });
      let made = p;
      // при создании сервис автозапуск не принимает — включаем следом; проект при этом уже подключён
      if (form.auto_start) {
        try {
          made = await updateProject(p.id, { auto_start: true });
        } catch (e) {
          notifyError(e, t("Проект подключён, но автозапуск исполнителя не включён — включите его в настройках проекта"));
        }
      }
      if (form.push_after_merge) {
        try {
          made = await updateProject(p.id, { push_after_merge: true });
        } catch (e) {
          notifyError(e, t("Проект подключён, но синхронизация с origin не включена — включите её в настройках проекта"));
        }
      }
      setCreated(made);
      await client.invalidateQueries({ queryKey: qk.projects() });
      return made;
    },
    onError: (e) => {
      const msg = mergeModeError(e);
      if (msg) {
        setErrors((prev) => ({ ...prev, merge_mode: msg }));
        setSection("work", "pf-merge_mode");
      }
    },
    onSuccess: (p) => {
      notifyOk(t("Проект подключён"));
      if (found?.kit && withKit) kit.mutate(p.id);
    },
  });

  const kit = useMutation({
    mutationFn: (id: number) => importKit(id),
    onSuccess: async (r, id) => {
      await client.invalidateQueries({ queryKey: qk.tasks(id) });
      notifyOk(t("Перенесено задач: {n}", { n: r.imported.length }));
      setImported(r);
    },
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    if (created || !found || found.connected) return;
    const next = validate(form);
    setErrors(next);
    const first = firstError(next);
    if (first) return setSection(first.section, first.field);
    connect.mutate();
  }

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    if (key === "merge_mode") setErrors((e) => (e.merge_mode ? { ...e, merge_mode: undefined } : e));
  };

  if (!found) {
    return (
      <Page header={wizardHeader()}>
        <Steps current={1} />
        <p className="m-0 text-muted-foreground">{t("Выберите корень git-репозитория — сервис осмотрит его и предложит настройки.")}</p>
        <FolderPicker value={pick} onChange={setPick} onPick={look} />
        {inspect.isPending ? <LoadingState rows={0} text={t("осмотр папки…")} /> : null}
        <InlineError className="max-w-2xl" error={problem || inspect.error} />
        {subRoot ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" onClick={() => look(subRoot)}>
              {t("Взять корень {root}", { root: subRoot })}
            </Button>
          </div>
        ) : null}
      </Page>
    );
  }

  const busy = connect.isPending || kit.isPending;
  if (created && !busy) {
    return (
      <Page header={wizardHeader()}>
        <NextSteps
          project={created}
          imported={imported}
          kitError={kit.isError ? kit.error : null}
        />
      </Page>
    );
  }
  return (
    <Page header={wizardHeader()}>
      <Steps current={2} />
      <Found i={found} />
      {found.connected ? (
        <Alert variant="destructive" className="max-w-2xl">
          <CircleAlertIcon aria-hidden="true" />
          <AlertDescription>
            <p>
              {tNodes("Папка уже подключена как проект {link}", {
                link: (
                  <Link key="link" className="underline" to={`/p/${found.connected.id}`}>
                    «{found.connected.name}»
                  </Link>
                ),
              })}
              {found.connected.archived ? t(" (отключён — верните его в списке проектов)") : ""}
            </p>
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="flex max-w-4xl flex-col gap-4 md:flex-row md:items-start md:gap-6">
        <SectionNav
          sections={["about", "repo", "check", "rules", "work"]}
          current={section}
          onSelect={(id) => setSection(id)}
          form={form}
          errors={errors}
        />
        <form className="flex min-w-0 max-w-2xl flex-1 flex-col gap-4" onSubmit={submit} noValidate>
          <ProjectFields form={form} onChange={set} errors={errors} why={why} section={section} />
          {section === "rules" && found.workflow_draft !== undefined ? <WorkflowDraft key={found.path} text={found.workflow_draft} /> : null}
          {found.kit ? (
            <CheckboxField
              label={kitLabel(found.kit.counts)}
              checked={withKit}
              disabled={created !== null}
              hint={t("Файлы в папке sheberhana/ репозитория не меняются.")}
              onCheckedChange={setWithKit}
            />
          ) : null}
          <InlineError error={mergeModeError(connect.error) ? null : connect.error} />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" onClick={() => setFound(null)} disabled={busy}>
              {t("Назад")}
            </Button>
            <Button type="submit" disabled={busy || found.connected !== null}>
              {busy ? <Spinner /> : null}
              {t("Подключить")}
            </Button>
          </div>
        </form>
      </div>
    </Page>
  );
}
