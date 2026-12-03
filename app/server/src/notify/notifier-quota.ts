import type { DatabaseSync } from "node:sqlite";
import { QUOTA_WARN_SHARE } from "@sheberhana/shared";
import type { Notification, NotificationKind } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import { buildQuota } from "../db/quota.ts";
import { usageSince } from "../db/runs.ts";

// Уведомления по лимитам движков и запасу квоты (окно, неделя, дневной потолок проекта).

export interface EmitInput {
  kind: NotificationKind;
  project_id: number;
  task_id?: string | undefined;
  title: string;
  text: string;
  url: string;
}

export interface QuotaNotifierDeps {
  db: DatabaseSync;
  now: () => Date;
  emit: (input: EmitInput) => Notification | null;
  markTaskKind: (projectId: number, taskId: string, kind: NotificationKind) => void;
}

export interface QuotaNotifier {
  emitLimitHit(projectId: number, engine: string, untilKey: string, text: string, taskId?: string): void;
  checkQuota(projectId: number, engine: string): void;
}

export function createQuotaNotifier(deps: QuotaNotifierDeps): QuotaNotifier {
  const { db, now, emit, markTaskKind } = deps;

  // Окна квоты, для которых quota_warn уже отправлено (ключ включает границы/сброс окна).
  const warnedQuota = new Set<string>();
  // Отказы по лимиту движка, для которых failed уже отправлено (ключ: движок + until).
  const warnedLimitHits = new Set<string>();

  function emitLimitHit(projectId: number, engine: string, untilKey: string, text: string, taskId?: string): void {
    const hitKey = `${engine}\0${untilKey}`;
    if (warnedLimitHits.has(hitKey)) return;
    warnedLimitHits.add(hitKey);
    if (taskId) markTaskKind(projectId, taskId, "failed");
    emit({
      kind: "failed",
      project_id: projectId,
      ...(taskId ? { task_id: taskId } : {}),
      title: `Лимит движка ${engine} исчерпан`,
      text,
      url: "/limits",
    });
  }

  function checkQuota(projectId: number, engine: string): void {
    const at = now();
    const quota = buildQuota(db, at);
    const eq = quota.engines.find((e) => e.engine === engine);
    if (eq) {
      const periods = [
        { name: "window", label: "Окно", p: eq.window },
        { name: "week", label: "Недельный лимит", p: eq.week },
      ] as const;
      for (const { name, label, p } of periods) {
        if (p.share === null || p.share < QUOTA_WARN_SHARE) continue;
        const winId = p.resets_at ?? p.since ?? "active";
        const key = `engine:${eq.engine}:${name}:${winId}`;
        if (warnedQuota.has(key)) continue;
        warnedQuota.add(key);
        const pct = Math.round(p.share * 100);
        const resetInfo = p.resets_at ? ` (сброс ${p.resets_at.slice(0, 16)})` : "";
        emit({
          kind: "quota_warn",
          project_id: projectId,
          title: `Запас движка ${eq.engine}: ${pct}%`,
          text: `${label} движка ${eq.engine} использован на ${pct}%${resetInfo}`,
          url: "/limits",
        });
      }
    }

    const project = getProject(db, projectId);
    if (project?.default_budget_usd !== undefined && project.default_budget_usd > 0) {
      const today = nowSecond(at).slice(0, 10);
      const spent = usageSince(db, `${today} 00:00:00`, projectId).cost_usd;
      const share = spent / project.default_budget_usd;
      if (share >= QUOTA_WARN_SHARE) {
        const key = `project:${projectId}:day:${today}`;
        if (!warnedQuota.has(key)) {
          warnedQuota.add(key);
          const pct = Math.round(share * 100);
          emit({
            kind: "quota_warn",
            project_id: projectId,
            title: `Потолок проекта ${project.name}: ${pct}%`,
            text: `Сегодня потрачено $${spent.toFixed(2)} из $${project.default_budget_usd.toFixed(2)}`,
            url: `/p/${projectId}/overview`,
          });
        }
      }
    }
  }

  return { emitLimitHit, checkQuota };
}
