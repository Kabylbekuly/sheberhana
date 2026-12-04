import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { COMPLEXITY_LABEL, COMPLEXITY_ORDER } from "@sheberhana/shared";
import type { Complexity, Model, Project, ProjectRoutingView, Role, RoutingSettings, RuleFrom } from "@sheberhana/shared";
import {
  getProject,
  getProjectRouting,
  getRouting,
  listEngines,
  listModels,
  listRoles,
  qk,
  updateProject,
  updateProjectRouting,
} from "../../api.ts";
import { ErrorState, InlineError, LoadingState, SelectField, TextField, notifyOk } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { t } from "@/i18n";
import { RulesEditor } from "../routing/RulesEditor.tsx";
import { ProjectFallback } from "./ProjectFallback.tsx";
import { ByAreaEditor, byAreaBody, byAreaError, rowsOfByArea } from "../routing/ByAreaEditor.tsx";

const FROM_LABEL: Record<RuleFrom, string> = {
  project: t("проект"),
  global: t("общее"),
  none: t("по умолчанию движка"),
};

function Form({
  view,
  global,
  engines,
  models,
  pid,
}: {
  view: ProjectRoutingView;
  global: RoutingSettings;
  engines: string[];
  models: Model[];
  pid: number;
}) {
  const client = useQueryClient();
  const [rules, setRules] = useState(view.override.rules);
  const [after, setAfter] = useState(view.override.escalate_after === null ? "" : String(view.override.escalate_after));
  const [error, setError] = useState<string | undefined>();
  const [areaRows, setAreaRows] = useState(() => rowsOfByArea(view.override.by_area));
  const [areaError, setAreaError] = useState<string | undefined>();

  const save = useMutation({
    mutationFn: (body: ProjectRoutingView["override"]) => updateProjectRouting(pid, body),
    onSuccess: async (saved) => {
      client.setQueryData(qk.projectRouting(pid), saved);
      await client.invalidateQueries({ queryKey: qk.projectRouting(pid) });
      notifyOk(t("Правила сохранены"));
    },
  });

  const emptyLabel = (level: Complexity) => {
    const rule = global.rules[level];
    return rule ? t("как в общих: {model}", { model: rule.model }) : t("как в общих: модель движка по умолчанию");
  };

  function submit() {
    const text = after.trim();
    let escalate: number | null = null;
    if (text !== "") {
      const n = Number(text);
      if (!Number.isInteger(n) || n < 1 || n > 10) {
        setError(t("Число от 1 до 10 или пусто"));
        return;
      }
      escalate = n;
    }
    setError(undefined);
    const why = byAreaError(areaRows);
    setAreaError(why ?? undefined);
    if (why) return;
    save.mutate({ rules, escalate_after: escalate, ...byAreaBody(areaRows, view.override.by_area !== undefined) });
  }

  return (
    <div className="flex flex-col gap-4">
      <RulesEditor
        value={rules}
        onChange={setRules}
        engines={engines}
        models={models}
        emptyLabel={emptyLabel}
        disabled={save.isPending}
      />
      <ByAreaEditor
        idPrefix={`project-${pid}`}
        rows={areaRows}
        onChange={setAreaRows}
        engines={engines}
        models={models}
        disabled={save.isPending}
        error={areaError}
      />
      <TextField
        label={t("Повышать после N неудач подряд")}
        inputMode="numeric"
        value={after}
        error={error}
        placeholder={t("как в общих ({n})", { n: global.escalate_after })}
        hint={t("Пусто — как в общих ({n}). От 1 до 10.", { n: global.escalate_after })}
        onChange={(e) => setAfter(e.target.value)}
      />
      <InlineError error={save.error} />
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" disabled={save.isPending} aria-busy={save.isPending || undefined} onClick={submit}>
          {save.isPending ? <Spinner aria-hidden="true" /> : null}
          {t("Сохранить правила")}
        </Button>
        <Link className="text-xs underline" to="/routing">
          {t("Общие правила")}
        </Link>
      </div>
      <Effective view={view} />
    </div>
  );
}

function Effective({ view }: { view: ProjectRoutingView }) {
  const { effective } = view;
  return (
    <section aria-label={t("Сейчас действует")} className="flex flex-col gap-1 text-xs">
      <h4 className="m-0 text-ui">{t("Сейчас действует")}</h4>
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {COMPLEXITY_ORDER.map((level) => {
          const { rule, from } = effective.rules[level];
          return (
            <li key={level}>
              <strong>{t(COMPLEXITY_LABEL[level])}</strong>: {rule ? `${rule.engine} · ${rule.model}` : t("модель движка по умолчанию")}{" "}
              <span className="text-muted-foreground">({FROM_LABEL[from]})</span>
            </li>
          );
        })}
        <li>
          <strong>{t("Порог повышения")}</strong>: {effective.escalate_after}{" "}
          <span className="text-muted-foreground">({FROM_LABEL[effective.escalate_from]})</span>
        </li>
      </ul>
    </section>
  );
}

// --- выбор агента безымянным исполнителем (agent_pick, area_roles)

type AgentPick = NonNullable<Project["agent_pick"]>;
type AreaRoles = NonNullable<Project["area_roles"]>;

const PICK_MODES: { value: AgentPick; label: string; help: string }[] = [
  { value: "off", label: t("Выключено"), help: t("исполнитель работает без агента, модель — по правилам сложности, как раньше") },
  {
    value: "role",
    label: t("Агент по роли"),
    help: t("агент роли по области задачи на той модели, что выбрали правила сложности; такого нет — без агента"),
  },
  {
    value: "rotate",
    label: t("Чередование моделей"),
    help: t(
      "агенты роли по очереди: сначала движок, загруженный меньше (занятые сессии или доля лимита), затем тот, кто дольше всех не брал задачу этой сложности",
    ),
  },
];

const AREA_RE = /^[A-Z][A-Z0-9_]*$/;
const FALLBACK_ROLE = "backend";

interface AreaRow {
  key: number;
  area: string;
  role: string;
}

function rowsOf(map: AreaRoles | undefined): AreaRow[] {
  return Object.entries(map ?? {}).map(([area, role], i) => ({ key: i, area, role }));
}

/** Ошибка таблицы или null; пустая область и повтор — ошибка. */
function rowsError(rows: AreaRow[]): string | null {
  const seen = new Set<string>();
  for (const r of rows) {
    const area = r.area.trim();
    if (!AREA_RE.test(area)) return t("Область «{area}»: латиница в верхнем регистре, цифры и _, начинается с буквы", { area });
    if (seen.has(area)) return t("Область {area} указана дважды", { area });
    if (!r.role) return t("Для области {area} не выбрана роль", { area });
    seen.add(area);
  }
  return null;
}

function AgentPickForm({ project, roles }: { project: Project; roles: Role[] }) {
  const client = useQueryClient();
  const pid = project.id;
  const [mode, setMode] = useState<AgentPick>(project.agent_pick ?? "off");
  const [rows, setRows] = useState<AreaRow[]>(() => rowsOf(project.area_roles));
  const [nextKey, setNextKey] = useState(rows.length);
  const [error, setError] = useState<string | undefined>();

  const save = useMutation({
    mutationFn: (body: { agent_pick: AgentPick; area_roles: AreaRoles | null }) => updateProject(pid, body),
    onSuccess: async (saved) => {
      client.setQueryData(qk.project(pid), saved);
      await client.invalidateQueries({ queryKey: qk.projects() });
      notifyOk(t("Выбор агента сохранён"));
    },
  });

  const roleOptions = (current: string) => {
    const opts = roles.map((r) => ({ value: r.key, label: `${r.title} (${r.key})` }));
    // роль удалена — оставить её в списке, чтобы видеть, что выбрано
    if (current && !roles.some((r) => r.key === current)) opts.push({ value: current, label: t("{role} (нет такой роли)", { role: current }) });
    return [{ value: "", label: t("— выберите роль —") }, ...opts];
  };
  const setRow = (key: number, patch: Partial<AreaRow>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  function submit(reset = false) {
    if (reset) {
      setError(undefined);
      save.mutate({ agent_pick: mode, area_roles: null });
      return;
    }
    const why = rowsError(rows);
    if (why) {
      setError(why);
      return;
    }
    setError(undefined);
    save.mutate({ agent_pick: mode, area_roles: Object.fromEntries(rows.map((r) => [r.area.trim(), r.role])) });
  }

  const busy = save.isPending;
  return (
    <div className="flex flex-col gap-4">
      <fieldset className="m-0 flex flex-col gap-2 border-0 p-0" disabled={busy}>
        <legend className="mb-1 text-ui font-medium">{t("Кто работает над задачей")}</legend>
        {PICK_MODES.map((m) => (
          <label key={m.value} className="flex cursor-pointer items-start gap-2 text-ui">
            <input
              type="radio"
              name={`agent-pick-${pid}`}
              value={m.value}
              checked={mode === m.value}
              onChange={() => setMode(m.value)}
              className="mt-1"
            />
            <span>
              <strong>{m.label}</strong> <span className="text-muted-foreground">— {m.help}</span>
            </span>
          </label>
        ))}
      </fieldset>

      <section aria-label={t("Область → роль")} className="flex flex-col gap-2">
        <h4 className="m-0 text-ui">{t("Область задачи → роль")}</h4>
        <p className="m-0 text-xs text-muted-foreground">
          {t(
            "Исполнитель берёт агентов этой роли. Области, которой нет в таблице, — роль {role}. Проверку берут агенты роли devlead, а нет их — любой проверяющий.",
            { role: FALLBACK_ROLE },
          )}
        </p>
        {rows.length === 0 ? (
          <p className="m-0 text-xs text-muted-foreground">{t("Таблица пуста: все области — {role}.", { role: FALLBACK_ROLE })}</p>
        ) : null}
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {rows.map((r) => (
            <li key={r.key} className="flex flex-wrap items-end gap-2">
              <TextField
                label={t("Область")}
                value={r.area}
                disabled={busy}
                className="w-40"
                onChange={(e) => setRow(r.key, { area: e.target.value.toUpperCase() })}
              />
              <SelectField
                label={r.area ? t("Роль для {area}", { area: r.area }) : t("Роль для области")}
                value={r.role}
                disabled={busy}
                options={roleOptions(r.role)}
                onChange={(e) => setRow(r.key, { role: e.target.value })}
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                aria-label={t("Убрать область {area}", { area: r.area })}
                onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}
              >
                {t("Убрать")}
              </Button>
            </li>
          ))}
        </ul>
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => {
              setRows((rs) => [...rs, { key: nextKey, area: "", role: FALLBACK_ROLE }]);
              setNextKey((k) => k + 1);
            }}
          >
            {t("Добавить область")}
          </Button>
        </div>
      </section>

      {error ? (
        <p role="alert" className="m-0 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <InlineError error={save.error} />
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" disabled={busy} aria-busy={busy || undefined} onClick={() => submit()}>
          {busy ? <Spinner aria-hidden="true" /> : null}
          {t("Сохранить выбор агента")}
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => submit(true)}>
          {t("Таблица по умолчанию")}
        </Button>
      </div>
    </div>
  );
}

/** Блок «Выбор агента»: режим и таблица «область → роль». */
function AgentPickBlock({ pid }: { pid: number }) {
  const project = useQuery({ queryKey: qk.project(pid), queryFn: () => getProject(pid) });
  const roles = useQuery({ queryKey: qk.roles(), queryFn: listRoles });
  const failed = project.error ?? roles.error;
  if (failed) {
    return (
      <ErrorState
        error={failed}
        onRetry={() => {
          void project.refetch();
          void roles.refetch();
        }}
      />
    );
  }
  if (!project.data || !roles.data) return <LoadingState rows={0} />;
  return (
    <AgentPickForm
      // после сохранения форма пересоздаётся из ответа сервиса
      key={JSON.stringify([project.data.agent_pick, project.data.area_roles])}
      project={project.data}
      roles={roles.data}
    />
  );
}

/** Блок «Модель по сложности» в настройках проекта: правила проекта поверх общих, затем выбор агента. */
export function ProjectRouting({ pid }: { pid: number }) {
  const view = useQuery({ queryKey: qk.projectRouting(pid), queryFn: () => getProjectRouting(pid) });
  const global = useQuery({ queryKey: qk.routing(), queryFn: getRouting });
  const engines = useQuery({ queryKey: qk.engines(), queryFn: listEngines });
  const models = useQuery({ queryKey: qk.models(), queryFn: listModels });
  const failed = view.error ?? global.error ?? engines.error ?? models.error;

  let rules;
  if (failed) {
    rules = (
      <ErrorState
        error={failed}
        onRetry={() => {
          void view.refetch();
          void global.refetch();
          void engines.refetch();
          void models.refetch();
        }}
      />
    );
  } else if (!view.data || !global.data || !engines.data || !models.data) {
    rules = <LoadingState rows={0} />;
  } else {
    rules = (
      <Form
        // после сохранения форма пересоздаётся из ответа сервиса
        key={JSON.stringify(view.data.override)}
        view={view.data}
        global={global.data}
        engines={engines.data.map((e) => e.name)}
        models={models.data}
        pid={pid}
      />
    );
  }
  return (
    <div className="flex flex-col gap-6">
      {rules}
      <ProjectFallback pid={pid} />
      <section aria-label={t("Выбор агента")} className="flex flex-col gap-3 border-t pt-4">
        <h3 className="m-0 text-ui font-medium">{t("Выбор агента")}</h3>
        <AgentPickBlock pid={pid} />
      </section>
    </div>
  );
}
