import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2Icon, CircleDashedIcon, CircleMinusIcon, ExternalLinkIcon, XCircleIcon } from "lucide-react";
import type { CiState, DoneCheckState, Task, TaskPanel, VerifyState } from "@sheberhana/shared";
import { cn } from "@/lib/utils";
import { EmptyState, InlineError, LoadingState } from "@/components/app";
import { t } from "@/i18n";
import { getTaskCi, qk } from "../../../api.ts";
import { LENS_LABEL } from "../diff/findings.ts";

type Tone = "ok" | "bad" | "wait" | "off";

const TONE: Record<Tone, { icon: typeof CheckCircle2Icon; cls: string }> = {
  ok: { icon: CheckCircle2Icon, cls: "text-success" },
  bad: { icon: XCircleIcon, cls: "text-destructive" },
  wait: { icon: CircleDashedIcon, cls: "text-warning" },
  off: { icon: CircleMinusIcon, cls: "text-muted-foreground" },
};

const DONE: Record<DoneCheckState, { text: string; tone: Tone }> = {
  passed: { text: "check прошёл", tone: "ok" },
  failed: { text: "check не прошёл", tone: "bad" },
  forced: { text: "закрыта без проверки (FORCE)", tone: "wait" },
  trusted: { text: "на доверии: check не запускался", tone: "off" },
  none: { text: "не запускалась", tone: "off" },
};

const VERIFY: Record<VerifyState, { text: string; tone: Tone }> = {
  off: { text: "выключена", tone: "off" },
  pending: { text: "ждёт проверяющего", tone: "wait" },
  approved: { text: "одобрено", tone: "ok" },
  rejected: { text: "возвращено", tone: "bad" },
  unverified: { text: "не проверена: проверяющего не нашлось", tone: "wait" },
};

const CI: Record<CiState, Tone> = { success: "ok", failure: "bad", pending: "wait", neutral: "off" };

function Row({ title, tone, status, children }: { title: string; tone: Tone; status: string; children?: ReactNode }) {
  const { icon: Icon, cls } = TONE[tone];
  return (
    <li data-check-row={title} data-tone={tone} className="flex min-w-0 flex-col gap-1 px-3 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <Icon aria-hidden="true" className={cn("size-4 shrink-0", cls)} />
        <span className="font-medium">{title}</span>
        <span className={cn("ml-auto text-xs", cls)}>{status}</span>
      </div>
      {children ? <div className="min-w-0 pl-6 text-xs text-muted-foreground">{children}</div> : null}
    </li>
  );
}

/** CI по PR на GitHub: статус PR и каждая проверка со ссылкой. */
function CiRows({ pid, task }: { pid: number; task: Task }) {
  const q = useQuery({ queryKey: qk.taskCi(pid, task.id), queryFn: () => getTaskCi(pid, task.id), enabled: !!task.pr_number });
  if (!task.pr_number) return null;
  if (q.isPending) return <li className="px-3 py-2"><LoadingState /></li>;
  if (q.isError) return <li className="px-3 py-2"><InlineError error={q.error} /></li>;
  const ci = q.data;
  const failed = ci.checks.some((c) => c.state === "failure");
  const pending = ci.checks.some((c) => c.state === "pending");
  const tone: Tone = ci.error ? "wait" : failed ? "bad" : pending || ci.checks.length === 0 ? "wait" : "ok";
  const status = ci.error
    ? t("нет данных")
    : failed
      ? t("упал")
      : pending
        ? t("идёт")
        : ci.checks.length === 0
          ? t("проверок нет")
          : t("зелёный");
  return (
    <Row title={t("CI на GitHub")} tone={tone} status={status}>
      <a href={ci.pr?.url || task.pr_url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1">
        {t("PR #{n}", { n: task.pr_number })}
        {ci.pr?.state ? ` · ${ci.pr.state}` : ""}
        <ExternalLinkIcon aria-hidden="true" className="size-3" />
      </a>
      {ci.error ? <p className="m-0 mt-1 break-words">{ci.error}</p> : null}
      {ci.checks.length ? (
        <ul className="m-0 mt-1 flex list-none flex-col gap-0.5 p-0">
          {ci.checks.map((c, i) => {
            const { icon: Icon, cls } = TONE[CI[c.state]];
            return (
              <li key={`${c.name}:${i}`} data-ci={c.state} className="flex min-w-0 items-center gap-1.5">
                <Icon aria-hidden="true" className={cn("size-3.5 shrink-0", cls)} />
                {c.url ? (
                  <a href={c.url} target="_blank" rel="noreferrer" className="min-w-0 truncate">
                    {c.name}
                  </a>
                ) : (
                  <span className="min-w-0 truncate text-foreground">{c.name}</span>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </Row>
  );
}

/**
 * Вкладка «Проверки»: check при закрытии, линзы, проверка другим агентом и CI по PR — что было на самом деле.
 * Задача на доверии, у которой ничего из этого не было, получает одну строку: проверок нет.
 */
export function ChecksTab({ pid, task, panel }: { pid: number; task: Task; panel: TaskPanel | undefined }) {
  if (!panel) return <LoadingState />;
  const c = panel.checks;
  const nothing =
    (c.done_check.state === "none" || c.done_check.state === "trusted") &&
    !c.lenses.pending &&
    c.lenses.rounds.length === 0 &&
    c.verify.state === "off" &&
    !task.pr_number;
  if (nothing) {
    return (
      <div data-part="no-checks">
        <EmptyState
          title={c.trusted ? t("Задача на доверии — проверок нет") : t("Проверок пока не было")}
          description={c.trusted ? t("Строгость включают галочки задачи: «Тесты», «Безопасность», «Проверка другим агентом».") : undefined}
        />
      </div>
    );
  }
  const lensTone: Tone = c.lenses.pending ? "wait" : c.lenses.rounds.some((r) => r.findings > 0) ? "bad" : c.lenses.rounds.length ? "ok" : "off";
  const last = c.lenses.rounds.at(-1);
  return (
    <section aria-label={t("Проверки")} className="flex flex-col gap-2 text-ui">
      {c.trusted ? <p className="m-0 text-xs text-muted-foreground">{t("Задача на доверии: строгих проверок у неё нет.")}</p> : null}
      <ul className="m-0 list-none divide-y divide-border rounded-md border p-0">
        <Row title={t("Проверка при закрытии")} tone={DONE[c.done_check.state].tone} status={t(DONE[c.done_check.state].text)}>
          {c.done_check.text ? <span className="break-words whitespace-pre-wrap">{c.done_check.text}</span> : null}
        </Row>
        {c.lenses.pending || c.lenses.rounds.length ? (
          <Row
            title={t("Линзы")}
            tone={lensTone}
            status={
              c.lenses.pending
                ? t("смотрят")
                : last && last.findings > 0
                  ? t("находок: {n}", { n: last.findings })
                  : t("без находок")
            }
          >
            {c.lenses.rounds.map((r, i) => (
              <div key={`${r.head}:${i}`}>
                {t("круг {n}", { n: i + 1 })}: {r.lenses.map((l) => t(LENS_LABEL[l])).join(", ") || "—"} · {t("находок: {n}", { n: r.findings })} ·{" "}
                <code className="font-mono">{r.head.slice(0, 7)}</code>
              </div>
            ))}
          </Row>
        ) : null}
        {c.verify.state !== "off" ? (
          <Row title={t("Проверка другим агентом")} tone={VERIFY[c.verify.state].tone} status={t(VERIFY[c.verify.state].text)}>
            {c.verify.who || c.verify.text ? (
              <span className="break-words whitespace-pre-wrap">
                {c.verify.who ? `${c.verify.who}: ` : ""}
                {c.verify.text ?? ""}
              </span>
            ) : null}
          </Row>
        ) : null}
        <CiRows pid={pid} task={task} />
      </ul>
    </section>
  );
}
