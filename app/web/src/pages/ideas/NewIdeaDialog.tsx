import { useEffect, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { engineProvider, ORCHESTRA_GOAL_MAX, ORCHESTRA_MAX_ROUNDS_MAX, ORCHESTRA_MAX_ROUNDS_MIN, type Project } from "@sheberhana/shared";
import { createOrchestra, createPlan, createQuickTask, listEngines, listModels, qk, type CreatePlanInput } from "../../api.ts";
import { InlineError, SelectField, TextAreaField, TextField } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { chatUrl } from "../chats/labels.ts";
import { planUrl } from "../plans/labels.tsx";

/** Глубина новой идеи: обсудить с ролями (чат), сразу план (lead) или одна задача (техлид). */
export type IdeaDepth = "chat" | "plan" | "task";

export const isIdeaDepth = (s: string | null): s is IdeaDepth => s === "chat" || s === "plan" || s === "task";

const DEPTHS: { value: IdeaDepth; label: string; hint: string; max: number }[] = [
  {
    value: "chat",
    label: "Обсудить с ролями",
    hint: "Аналитик, генератор идей и скептик обсудят идею и подготовят итог; итог одной кнопкой уходит в оркестр.",
    max: ORCHESTRA_GOAL_MAX,
  },
  { value: "plan", label: "Сразу план", hint: "lead разобьёт цель на задачи; вы одобрите план, и задачи появятся на доске.", max: 20000 },
  { value: "task", label: "Одна задача", hint: "Техлид перепишет текст в задачу с подзадачами; вы одобрите или отклоните её.", max: 5000 },
];

const PLACEHOLDER = "Например: сделать вход в сайт по коду из письма вместо пароля.";

type Created = { depth: IdeaDepth; pid: number; id: number };

/**
 * Окно «Новая идея»: проект, текст и глубина. Движок, модель и потолки — в «Дополнительно», обычно не нужны.
 * Создаёт чат идеи, план или быструю задачу и открывает созданное.
 */
export function NewIdeaDialog({
  open,
  onClose,
  projects,
  defaultProject,
  defaultDepth = "chat",
}: {
  open: boolean;
  onClose: () => void;
  projects: Project[];
  defaultProject: number | null;
  /** Глубина при открытии (палитра «Новый план» открывает окно сразу на «Сразу план»). */
  defaultDepth?: IdeaDepth;
}) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const engines = useQuery({ queryKey: qk.engines(), queryFn: listEngines, enabled: open });
  const models = useQuery({ queryKey: qk.models(), queryFn: listModels, enabled: open });

  const [pid, setPid] = useState("");
  const [text, setText] = useState("");
  const [depth, setDepth] = useState<IdeaDepth>("chat");
  const [engine, setEngine] = useState("");
  const [model, setModel] = useState("");
  const [turns, setTurns] = useState("");
  const [textError, setTextError] = useState<string | null>(null);
  const [turnsError, setTurnsError] = useState<string | null>(null);

  // при каждом открытии — проект по умолчанию (текущий), остальное с чистого листа
  useEffect(() => {
    if (!open) return;
    const fallback = projects[0]?.id ?? null;
    const start = defaultProject !== null && projects.some((p) => p.id === defaultProject) ? defaultProject : fallback;
    setPid(start === null ? "" : String(start));
    setDepth(defaultDepth);
    setTurns("");
    setTextError(null);
    setTurnsError(null);
  }, [open, defaultProject, defaultDepth, projects]);

  const create = useMutation({
    mutationFn: async (input: { depth: IdeaDepth; pid: number; text: string; extra: { engine?: string; model?: string; turns?: number } }): Promise<Created> => {
      const { depth: d, pid: p, text: t, extra } = input;
      const engineModel = { ...(extra.engine ? { engine: extra.engine } : {}), ...(extra.model ? { model: extra.model } : {}) };
      if (d === "chat") {
        const o = await createOrchestra(p, { kind: "idea", goal: t, ...(extra.turns !== undefined ? { max_rounds: extra.turns } : {}) });
        return { depth: d, pid: p, id: o.id };
      }
      if (d === "plan") {
        const body: CreatePlanInput = { goal: t, ...engineModel, ...(extra.turns !== undefined ? { max_turns: extra.turns } : {}) };
        const plan = await createPlan(p, body);
        return { depth: d, pid: p, id: plan.id };
      }
      const plan = await createQuickTask(p, { text: t, ...engineModel });
      return { depth: d, pid: p, id: plan.id };
    },
    onSuccess: (c) => {
      void client.invalidateQueries({ queryKey: qk.ideas() });
      void client.invalidateQueries({ queryKey: c.depth === "chat" ? qk.orchestras(c.pid) : qk.plans(c.pid) });
      setText("");
      onClose();
      navigate(c.depth === "chat" ? chatUrl(c.pid, c.id) : planUrl(c.pid, c.id));
    },
  });

  const current = DEPTHS.find((d) => d.value === depth)!;
  const busy = create.isPending;
  const provider = engineProvider(engine || "claude");
  const modelOptions = (models.data ?? []).filter((m) => m.connection === "cli" && m.provider === provider);
  const auto = depth === "task" ? "выберет правило по сложности" : "выберет правило «сложная»";
  const engineOptions = [
    { value: "", label: auto },
    ...(engines.data ?? []).map((e) => ({ value: e.name, label: e.installed ? e.name : `${e.name} — ${e.message ?? "не установлен"}` })),
  ];
  const turnsRange = depth === "chat" ? { min: ORCHESTRA_MAX_ROUNDS_MIN, max: ORCHESTRA_MAX_ROUNDS_MAX } : { min: 10, max: 400 };
  const turnsLabel = depth === "chat" ? "Потолок раундов" : "Потолок ходов";

  function submit(e?: FormEvent) {
    e?.preventDefault();
    if (busy) return;
    const t = text.trim();
    let bad = false;
    if (!t) {
      setTextError("Напишите идею");
      bad = true;
    } else if (text.length > current.max) {
      setTextError(`Не больше ${current.max} символов`);
      bad = true;
    } else setTextError(null);
    let n: number | undefined;
    if (depth !== "task" && turns.trim()) {
      n = Number(turns);
      if (!Number.isInteger(n) || n < turnsRange.min || n > turnsRange.max) {
        setTurnsError(`${turnsLabel} — целое число от ${turnsRange.min} до ${turnsRange.max}`);
        bad = true;
      } else setTurnsError(null);
    } else setTurnsError(null);
    const project = Number(pid);
    if (!pid || !Number.isInteger(project)) bad = true;
    if (bad) return;
    const extra = depth === "chat" ? { turns: n } : depth === "plan" ? { engine, model, turns: n } : { engine, model };
    create.mutate({ depth, pid: project, text: t, extra });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent
        className="sm:max-w-xl"
        showCloseButton={!busy}
        onEscapeKeyDown={(e) => {
          if (busy) e.preventDefault();
        }}
        onInteractOutside={(e) => {
          if (busy) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>Новая идея</DialogTitle>
          <DialogDescription>Опишите, что хотите изменить, и выберите, как далеко идти сразу.</DialogDescription>
        </DialogHeader>
        <form
          className="m-0 flex flex-col gap-4"
          onSubmit={submit}
          noValidate
          aria-label="Новая идея"
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              submit();
            }
          }}
        >
          <SelectField
            label="Проект"
            required
            options={projects.map((p) => ({ value: String(p.id), label: p.name }))}
            value={pid}
            disabled={busy}
            onChange={(e) => setPid(e.target.value)}
          />
          <TextAreaField
            label="Ваша идея"
            required
            rows={4}
            autoFocus
            placeholder={PLACEHOLDER}
            hint="Ctrl/Cmd+Enter — начать."
            value={text}
            error={textError}
            disabled={busy}
            onChange={(e) => setText(e.target.value)}
          />
          <fieldset disabled={busy} className="m-0 flex flex-col gap-2 border-0 p-0">
            <legend className="mb-2 text-sm font-medium">Глубина</legend>
            {DEPTHS.map((d) => (
              <label key={d.value} className="flex items-start gap-2 text-sm">
                <input
                  type="radio"
                  name="idea-depth"
                  className="mt-1"
                  value={d.value}
                  checked={depth === d.value}
                  onChange={() => {
                    setDepth(d.value);
                    setTurns("");
                    setTurnsError(null);
                  }}
                />
                <span className="flex flex-col">
                  <span className="font-medium">{d.label}</span>
                  <span className="text-xs text-muted-foreground">{d.hint}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <details className="rounded-md border border-border p-3">
            <summary className="cursor-pointer text-sm font-medium">Дополнительно</summary>
            <div className="mt-3 flex flex-col gap-3">
              <p className="m-0 text-sm text-muted-foreground">
                {depth === "chat"
                  ? "Роли и их модели подберёт оркестр. Пусто — потолок по умолчанию."
                  : `Обычно ничего менять не нужно: если оставить поля пустыми, движок и модель ${auto}.`}
              </p>
              <div className="grid gap-3 sm:grid-cols-3">
                {depth === "chat" ? null : (
                  <>
                    <SelectField
                      label="Движок"
                      options={engineOptions}
                      value={engine}
                      disabled={busy}
                      onChange={(e) => {
                        setEngine(e.target.value);
                        setModel("");
                      }}
                    />
                    <SelectField
                      label="Модель"
                      options={[{ value: "", label: auto }, ...modelOptions.map((m) => ({ value: m.model_id, label: m.model_id }))]}
                      value={model}
                      disabled={busy}
                      onChange={(e) => setModel(e.target.value)}
                    />
                  </>
                )}
                {depth === "task" ? null : (
                  <TextField
                    label={turnsLabel}
                    type="number"
                    min={turnsRange.min}
                    max={turnsRange.max}
                    value={turns}
                    error={turnsError}
                    hint={`${turnsRange.min}–${turnsRange.max}, пусто — по умолчанию`}
                    disabled={busy}
                    onChange={(e) => setTurns(e.target.value)}
                  />
                )}
              </div>
            </div>
          </details>
          <InlineError error={create.error} title="Не удалось начать" />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              Отмена
            </Button>
            <Button type="submit" disabled={busy || projects.length === 0} aria-busy={busy || undefined}>
              {depth === "chat" ? "Начать обсуждение" : depth === "plan" ? "Запустить планирование" : "Отправить техлиду"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
