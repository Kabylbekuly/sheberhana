import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlertIcon, CircleCheckIcon } from "lucide-react";
import type { EngineInfo, EnginePingResult } from "@sheberhana/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { notifyError, notifyInfo, notifyOk } from "@/components/app";
import { language, t } from "@/i18n";
import { createDemoProject, listEngines, pingEngine, qk } from "../../api.ts";

/** Имена движков для людей: команда → чем она работает. */
const ENGINE_LABEL: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Gemini (Antigravity)",
  qwen: "Qwen",
};

/** Движки, которые видит человек на первом экране: остальные (ключ API, подделки) — в «Движках». */
const SHOWN = Object.keys(ENGINE_LABEL);

function EngineLine({ e }: { e: EngineInfo }) {
  const Icon = e.installed ? CircleCheckIcon : CircleAlertIcon;
  return (
    <li className="m-0 flex min-w-0 items-start gap-2 p-0 text-sm" data-testid={`engine-${e.name}`}>
      <Icon aria-hidden className={e.installed ? "mt-0.5 size-4 shrink-0 text-emerald-600" : "mt-0.5 size-4 shrink-0 text-muted-foreground"} />
      <span className="min-w-0 break-words">
        <span className="font-medium">{ENGINE_LABEL[e.name] ?? e.name}</span>{" "}
        <span className="text-muted-foreground">
          {e.installed ? (e.version ?? t("установлен")) : t("не установлен")}
        </span>
      </span>
    </li>
  );
}

/** Что есть на машине: движки и проверка входа в Claude (одна короткая просьба к модели). */
function MachineCard() {
  const engines = useQuery({ queryKey: qk.engines(), queryFn: listEngines });
  const [ping, setPing] = useState<EnginePingResult | null>(null);
  const check = useMutation({
    mutationFn: () => pingEngine("claude"),
    onSuccess: setPing,
    onError: (e) => notifyError(e, t("Не удалось проверить вход")),
  });
  const shown = (engines.data ?? []).filter((e) => SHOWN.includes(e.name));
  const claude = shown.find((e) => e.name === "claude");
  const any = shown.some((e) => e.installed);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-ui">{t("Чем будут работать агенты")}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {engines.isError ? (
          <p className="m-0 text-sm text-muted-foreground">{t("Не удалось узнать, какие движки установлены")}</p>
        ) : !engines.data ? (
          <p className="m-0 text-sm text-muted-foreground">{t("Проверяю движки…")}</p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0" aria-label={t("Движки")}>
            {shown.map((e) => (
              <EngineLine key={e.name} e={e} />
            ))}
          </ul>
        )}
        {engines.data && claude && !claude.installed ? (
          <p className="m-0 text-sm" data-testid="claude-missing">
            {any
              ? t("Claude Code не найден: агенты возьмут другие движки. Чтобы работал и Claude, поставьте его и войдите.")
              : t("Агентам нечем работать: поставьте Claude Code (npm i -g @anthropic-ai/claude-code), запустите claude и войдите, затем обновите страницу.")}
          </p>
        ) : null}
        {claude?.installed ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => check.mutate()} disabled={check.isPending}>
              {check.isPending ? <Spinner /> : null}
              {t("Проверить вход в Claude")}
            </Button>
            {ping ? (
              <span className="text-sm" data-testid="claude-ping" role="status">
                {ping.ok ? t("Claude отвечает — можно начинать") : t("Claude не ответил: {why}", { why: ping.message })}
              </span>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

/**
 * Первый запуск на пустой главной: попробовать на демо-проекте (репозиторий в ~/sheberhana-demo, пробная задача,
 * агент берёт её сразу) или подключить свой проект; рядом — какие движки есть на машине.
 */
export function FirstRun() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const demo = useMutation({
    mutationFn: () => createDemoProject({ lang: language() }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: qk.dashboard() });
      void qc.invalidateQueries({ queryKey: qk.projects() });
      if (r.warning) notifyInfo(t("Демо-проект готов, но агент не запущен: {why}", { why: r.warning }));
      else if (r.created) notifyOk(t("Демо-проект готов: агент взял пробную задачу"));
      navigate(`/p/${r.project.id}/tasks/${r.task_id}`);
    },
    onError: (e) => notifyError(e, t("Не удалось создать демо-проект")),
  });

  return (
    <div className="flex w-full min-w-0 flex-col gap-4" data-testid="first-run">
      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-ui">{t("Попробовать на демо-проекте")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <p className="m-0 text-sm text-muted-foreground">
              {t(
                "Sheberhana создаст маленький учебный репозиторий в домашней папке (sheberhana-demo) и одну лёгкую задачу. Агент возьмёт её сразу: за несколько минут вы увидите путь «задача → агент → проверка → влито», не рискуя своим проектом.",
              )}
            </p>
            <div>
              <Button onClick={() => demo.mutate()} disabled={demo.isPending}>
                {demo.isPending ? <Spinner /> : null}
                {t("Попробовать на демо-проекте")}
              </Button>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-ui">{t("Подключите первый проект")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <p className="m-0 text-sm text-muted-foreground">
              {t("Подключите папку с git-репозиторием — здесь появятся проекты, агенты и решения.")}
            </p>
            <div>
              <Button asChild variant="outline">
                <Link to="/projects/new" className="text-foreground! no-underline">
                  {t("Подключить проект")}
                </Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
      <MachineCard />
    </div>
  );
}
