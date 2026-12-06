import { useId, useState } from "react";
import { Link } from "react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Orchestra, OrchestraDetail, UpdateOrchestra } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { ConfirmDialog, notifyError, notifyOk } from "@/components/app";
import { t } from "@/i18n";
import {
  approveOrchestraTeam,
  launchOrchestraSwarm,
  pauseOrchestra,
  qk,
  resumeOrchestra,
  stopOrchestra,
  updateOrchestra,
} from "../../../api.ts";
import { orchestraSummaryUrl } from "../labels.tsx";
import { putOrchestra } from "./use-orchestra.ts";

/** Какие действия доступны на текущей точке оркестра. */
export function toolbarRules(detail: OrchestraDetail, readOnly: boolean) {
  const { status } = detail.orchestra;
  const live = !readOnly;
  // у чата идеи нет роя и пересборки на экране итога: «продолжить» и передача — на самой странице чата
  const idea = detail.orchestra.kind === "idea";
  return {
    approve: live && detail.stage === "team" && detail.roles.length > 0 && status === "running",
    pause: live && status === "running",
    resume: live && status === "paused",
    rebuild: !idea && live && (status === "summary" || status === "failed"),
    swarm: !idea && live && status === "summary" && detail.result.state === "ready",
    stop: live && status !== "stopped" && status !== "done",
    settings: live && status !== "stopped" && status !== "done",
  };
}

/**
 * Панель над колонками: кнопки точек («Одобрить роли», «Пересобрать чат», «Запустить рой»),
 * пауза/продолжение, остановка и переключатели «Автопилот» / «Автопилот роя».
 * Кнопка точки видна всегда, но активна только на своей точке; старая сборка — всё неактивно.
 */
export function OrchestraToolbar({ pid, detail, readOnly }: { pid: number; detail: OrchestraDetail; readOnly: boolean }) {
  const qc = useQueryClient();
  const id = detail.orchestra.id;
  const [dialog, setDialog] = useState<"swarm" | "stop" | null>(null);
  const autoId = useId();
  const swarmAutoId = useId();
  const can = toolbarRules(detail, readOnly);

  const refresh = () => void qc.invalidateQueries({ queryKey: ["orchestra", id] });
  const putDetail = (d: OrchestraDetail) => {
    qc.setQueryData(qk.orchestra(id), d);
    putOrchestra(qc, d.orchestra);
    refresh();
  };
  const putOne = (o: Orchestra) => {
    putOrchestra(qc, o);
    void qc.invalidateQueries({ queryKey: qk.orchestras(pid) });
    refresh();
  };

  const approve = useMutation({
    mutationFn: () => approveOrchestraTeam(id),
    onSuccess: (d) => {
      putDetail(d);
      notifyOk(t("Роли одобрены"));
    },
    onError: (e) => notifyError(e, t("Роли не одобрены")),
  });
  const pause = useMutation({
    mutationFn: () => pauseOrchestra(id),
    onSuccess: putOne,
    onError: (e) => notifyError(e, t("Пауза не поставлена")),
  });
  const resume = useMutation({
    mutationFn: () => resumeOrchestra(id),
    onSuccess: putOne,
    onError: (e) => notifyError(e, t("Оркестр не продолжен")),
  });
  const stop = useMutation({
    mutationFn: () => stopOrchestra(id),
    onSuccess: (o) => {
      setDialog(null);
      putOne(o);
      notifyOk(t("Оркестр остановлен"));
    },
    onError: (e) => notifyError(e, t("Оркестр не остановлен")),
  });
  const swarm = useMutation({
    mutationFn: () => launchOrchestraSwarm(id),
    onSuccess: (d) => {
      setDialog(null);
      putDetail(d);
      notifyOk(t("Рой запущен"));
    },
    onError: (e) => notifyError(e, t("Рой не запущен")),
  });
  const settings = useMutation({
    mutationFn: (body: UpdateOrchestra) => updateOrchestra(id, body),
    // ответ PATCH — полный оркестр: его хватает, перечитывать деталь не нужно
    onSuccess: (o) => putOrchestra(qc, o),
    onError: (e) => notifyError(e, t("Настройка не сохранена")),
  });

  const close = () => {
    setDialog(null);
    stop.reset();
    swarm.reset();
  };

  const { orchestra } = detail;
  const idea = orchestra.kind === "idea";
  return (
    <div
      data-part="toolbar"
      role="toolbar"
      aria-label={idea ? t("Действия чата") : t("Действия оркестра")}
      className="flex flex-col gap-3 rounded-md border border-border p-3 md:flex-row md:flex-wrap md:items-center md:justify-between"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={!can.approve || approve.isPending} aria-busy={approve.isPending || undefined} onClick={() => approve.mutate()}>
          {t("Одобрить роли")}
        </Button>
        {idea ? null : can.rebuild ? (
          <Button asChild variant="outline">
            <Link to={orchestraSummaryUrl(pid, id)}>{t("Пересобрать чат")}</Link>
          </Button>
        ) : (
          <Button variant="outline" disabled>
            {t("Пересобрать чат")}
          </Button>
        )}
        {idea ? null : (
          <Button variant="outline" disabled={!can.swarm || swarm.isPending} onClick={() => setDialog("swarm")}>
            {t("Запустить рой")}
          </Button>
        )}
        {can.pause ? (
          <Button variant="ghost" disabled={pause.isPending} onClick={() => pause.mutate()}>
            {t("Пауза")}
          </Button>
        ) : null}
        {can.resume ? (
          <Button variant="ghost" disabled={resume.isPending} onClick={() => resume.mutate()}>
            {t("Продолжить")}
          </Button>
        ) : null}
        {can.stop ? (
          <Button variant="ghost" className="text-destructive" onClick={() => setDialog("stop")}>
            {t("Остановить")}
          </Button>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <div className="flex items-center gap-2">
          <Switch
            id={autoId}
            checked={orchestra.autopilot}
            disabled={!can.settings || settings.isPending}
            onCheckedChange={(v) => settings.mutate({ autopilot: v })}
          />
          <Label htmlFor={autoId}>{t("Автопилот")}</Label>
        </div>
        {idea ? null : (
          <div className="flex items-center gap-2">
            <Switch
              id={swarmAutoId}
              checked={orchestra.autopilot_swarm}
              disabled={!can.settings || settings.isPending}
              onCheckedChange={(v) => settings.mutate({ autopilot_swarm: v })}
            />
            <Label htmlFor={swarmAutoId}>{t("Автопилот роя")}</Label>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={dialog === "swarm"}
        title={t("Запустить рой?")}
        text={t("По итогу чата будут созданы задачи, и исполнители начнут их делать.")}
        confirmLabel={t("Запустить рой")}
        busy={swarm.isPending}
        error={swarm.error}
        onConfirm={() => swarm.mutate()}
        onClose={close}
      />
      <ConfirmDialog
        open={dialog === "stop"}
        title={idea ? t("Остановить чат?") : t("Остановить оркестр?")}
        text={
          idea
            ? t("Обсуждение будет прервано; продолжить этот чат будет нельзя.")
            : t("Чат и рой будут прерваны; продолжить этот оркестр будет нельзя.")
        }
        confirmLabel={t("Остановить")}
        danger
        busy={stop.isPending}
        error={stop.error}
        onConfirm={() => stop.mutate()}
        onClose={close}
      />
    </div>
  );
}
