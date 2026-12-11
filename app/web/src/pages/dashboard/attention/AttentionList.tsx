import { plural, t } from "@/i18n";
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import type { AttentionItem, AttentionKind, ReturnTask } from "@sheberhana/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ErrorState, InlineError, LoadingState, PersonBadge, TaskId, TextAreaField, errorText, notifyError, notifyOk } from "@/components/app";
import { ago } from "../../../format.ts";
import {
  answerTask,
  approveMcpRequest,
  archiveTask,
  getAttention,
  getQuota,
  listEngines,
  moveToEngine,
  qk,
  rejectMcpRequest,
  resetFuse,
  resumeTask,
  retryOnOtherEngine,
  stopRunners,
} from "../../../api.ts";
import { ArchiveDialog, splitNumbered } from "./dialogs.tsx";
import { MergeDialog, mergeAndRate, type MergeRating } from "../../task/TaskRating.tsx";
import { useTaskPanelState } from "../../task/panel-navigation.tsx";
import { ReturnDialog } from "./ReturnDialog.tsx";
import { GitGuardCard } from "./GitGuardCard.tsx";
import { CliUpdateButton } from "./CliUpdateButton.tsx";
import { clearDrafts } from "../../task/diff/drafts.ts";
import { returnTask } from "../../task/diff/api.ts";
import { chatUrl } from "../../chats/labels.ts";
import { orchestraUrl } from "../../orchestra/labels.tsx";
import { ATTENTION_KIND_LABEL, projectUrl, taskUrl } from "../labels.tsx";

/** Карточек на странице блока. */
export const PAGE_SIZE = 10;

/** Блоки «Ждёт меня»: что решить, что принять, что сломалось. Порядок видов внутри — как отдал сервис (по важности). */
export type AttentionBlock = "decide" | "accept" | "fails";

const BLOCK_OF: Record<AttentionKind, AttentionBlock> = {
  question: "decide",
  hold: "decide",
  plan_ready: "decide",
  kb_question: "decide",
  idea_waiting: "decide",
  mcp_request: "decide",
  room_waiting: "decide",
  fuse: "decide",
  git_guard: "accept",
  unmerged: "accept",
  review_waiting: "accept",
  stalled: "fails",
  bounced: "fails",
  check_failed: "fails",
  plan_failed: "fails",
  engine_limit: "fails",
  cli_outdated: "fails",
  budget_stop: "fails",
  automation_off: "fails",
  run_silent: "fails",
  cost_drift: "fails",
  backup_failed: "fails",
};

const BLOCK_TITLE: Record<AttentionBlock, string> = { decide: "Решить", accept: "Принять", fails: "Сбои" };

/**
 * Раскладка по блокам; в «Решить» первым — предохранитель очереди (он держит весь проект, 09.12.2026 его карточка
 * оказалась 42-й и владелец её не нашёл), дальше вопросы по убыванию `blocks` (сколько задач держат), дальше остальное.
 */
export function splitBlocks(items: AttentionItem[]): Record<AttentionBlock, AttentionItem[]> {
  const out: Record<AttentionBlock, AttentionItem[]> = { decide: [], accept: [], fails: [] };
  for (const it of items) out[BLOCK_OF[it.kind]].push(it);
  const rank = (it: AttentionItem) => (it.kind === "fuse" ? -1 : it.kind === "question" ? 0 : 1);
  out.decide = out.decide
    .map((it, i) => ({ it, i }))
    .sort((a, b) => rank(a.it) - rank(b.it) || (rank(a.it) === 0 ? (b.it.blocks ?? 0) - (a.it.blocks ?? 0) : 0) || a.i - b.i)
    .map((x) => x.it);
  return out;
}

/** «держит 7 задач». */
export function blocksText(n: number): string {
  const word = plural(n, "задачу", "задачи", "задач");
  return t("держит {n} {word}", { n, word });
}

/** «Claude дважды вышел, не закрыв задачу · 3 файла изменено». */
export function stalledText(item: AttentionItem): string {
  const who = item.engine ? item.engine : t("Исполнитель");
  const n = item.changed_files;
  if (n === null || n === undefined) return t("{who} дважды вышел, не закрыв задачу", { who });
  const word = plural(n, "файл", "файла", "файлов");
  return t("{who} дважды вышел, не закрыв задачу · {n} {word} изменено", { who, n, word });
}

/** Карточка «Ждёт меня»: главный пункт и остальные пункты той же задачи (под «Ещё по задаче»). */
export type AttentionCard = { lead: AttentionItem; rest: AttentionItem[] };

/**
 * Пункты одной задачи (одинаковые `project_id` + `task_id`, не null) — одна карточка: главный пункт — первый
 * в порядке сервера (самый важный), он же решает, в каком блоке карточка. Пункты без задачи — каждый своей карточкой.
 */
export function groupCards(items: AttentionItem[]): Record<AttentionBlock, AttentionCard[]> {
  const byTask = new Map<string, AttentionCard>();
  const cardOf = new Map<AttentionItem, AttentionCard>();
  const leads: AttentionItem[] = [];
  for (const it of items) {
    const key = it.task_id ? `${it.project_id}:${it.task_id}` : null;
    const known = key === null ? undefined : byTask.get(key);
    if (known) {
      known.rest.push(it);
      continue;
    }
    const card: AttentionCard = { lead: it, rest: [] };
    if (key !== null) byTask.set(key, card);
    cardOf.set(it, card);
    leads.push(it);
  }
  const blocks = splitBlocks(leads);
  const cards = (list: AttentionItem[]) => list.map((it) => cardOf.get(it)!);
  return { decide: cards(blocks.decide), accept: cards(blocks.accept), fails: cards(blocks.fails) };
}

/** Действие пункта: занятость, ошибка и перечитывание панели после удачи. */
function useRun() {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function run(fn: () => Promise<void>): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await client.invalidateQueries({ queryKey: ["dashboard"] });
      return true;
    } catch (e) {
      setError(e);
      notifyError(errorText(e));
      return false;
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, setError, run };
}

/** На узком экране (телефон, 375 px) кнопки не ниже 44 px (`min-h-11`); на широком — компактные 32 px. */
const BTN = "h-auto min-h-11 sm:h-8 sm:min-h-8";

function MoreMenu({ busy, children }: { busy: boolean; children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className={`${BTN} min-w-11 sm:min-w-8`}
          aria-label={t("Другие действия")}
          title={t("Другие действия")}
          disabled={busy}
        >
          ⋯
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}

function MenuBtn({ label, busy, onClick }: { label: string; busy: boolean; onClick: () => unknown }) {
  return (
    <DropdownMenuItem className="min-h-11 sm:min-h-8" disabled={busy} onSelect={() => void onClick()}>
      {label}
    </DropdownMenuItem>
  );
}

function MenuLink({ to, label, state }: { to: string; label: string; state?: unknown }) {
  return (
    <DropdownMenuItem className="min-h-11 sm:min-h-8" asChild>
      <Link to={to} state={state}>
        {label}
      </Link>
    </DropdownMenuItem>
  );
}

/** Текст с нумерованными частями «1) … 2) …» — списком. */
function RichText({ text }: { text: string }) {
  const parts = splitNumbered(text);
  if (parts.length === 0) return <p className="m-0 break-words whitespace-pre-line">{text}</p>;
  const leadEnd = text.search(/(?:^|[\s:;])\d{1,2}\)\s+/);
  const lead = text.slice(0, Math.max(leadEnd, 0)).trim();
  return (
    <div className="break-words">
      {lead ? <p className="m-0">{lead}</p> : null}
      <ol className="m-0 list-decimal pl-5">
        {parts.map((p) => (
          <li key={p.n} value={p.n}>
            {p.text}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** «Подробнее»: свёрнутое пояснение агента; `lead` — полный текст строки, которая выше обрезана. */
function More({ text, lead }: { text: string; lead?: string }) {
  return (
    <details className="text-ui text-muted-foreground">
      <summary className="w-fit cursor-pointer text-xs text-primary outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
        {t("Подробнее")}
      </summary>
      <div className="mt-1 flex flex-col gap-1">
        {lead ? <p className="m-0 break-words whitespace-pre-line text-foreground">{lead}</p> : null}
        <RichText text={text} />
      </div>
    </details>
  );
}

/** Шапка карточки: проект, название задачи и мелко ID; справа — кто и когда. */
function CardHead({ item, aside }: { item: AttentionItem; aside?: ReactNode }) {
  const panel = useTaskPanelState();
  const pid = item.project_id;
  const id = item.task_id;
  return (
    <div className="flex w-full min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <Link to={projectUrl(pid)} className="shrink-0 text-muted-foreground">
        {item.project_name}
      </Link>
      {id ? (
        <Link
          to={taskUrl(pid, id)}
          state={panel(taskUrl(pid, id))}
          data-panel-task
          className="flex max-w-full min-w-0 items-baseline gap-1.5 overflow-hidden no-underline"
        >
          {item.title ? <span className="truncate text-sm text-foreground">{item.title}</span> : null}
          <TaskId id={id} />
        </Link>
      ) : null}
      <span className="ml-auto flex max-w-full flex-wrap items-center gap-2">
        {aside}
        {item.who ? <PersonBadge name={item.who} /> : null}
        <span className="whitespace-nowrap">{ago(item.time)}</span>
      </span>
    </div>
  );
}

/** Поле своего ответа: пустой не уходит. */
function AnswerForm({
  busy,
  onSend,
  autoFocus,
  primary,
}: {
  busy: boolean;
  onSend: (text: string) => Promise<boolean>;
  autoFocus?: boolean;
  primary?: boolean;
}) {
  const [text, setText] = useState("");
  const [empty, setEmpty] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (text.trim() === "") {
      setEmpty(true);
      return;
    }
    setEmpty(false);
    if (await onSend(text.trim())) setText("");
  };
  return (
    <form aria-label={t("Свой ответ")} className="flex flex-col gap-1.5" onSubmit={(e) => void submit(e)}>
      <TextAreaField
        label={t("Ваш ответ")}
        rows={2}
        value={text}
        autoFocus={autoFocus}
        disabled={busy}
        error={empty ? t("Заполните поле") : undefined}
        onChange={(e) => setText(e.target.value)}
      />
      <Button
        type="submit"
        size="sm"
        variant={primary ? "default" : "outline"}
        className={`${BTN} w-full sm:w-auto sm:self-start`}
        disabled={busy}
        aria-busy={busy || undefined}
      >
        {t("Ответить")}
      </Button>
    </form>
  );
}

/** Строка длиннее — почти наверняка обрезана, поэтому её полный текст повторяется под «Подробнее». */
const ONE_LINE = 60;

/**
 * «Решить»: вопрос агента или пауза. Вопрос (текст паузы) — одной строкой; варианты — кнопками (клик = ответ),
 * «Свой ответ» открывает поле ниже; пояснение и полный текст — под «Подробнее».
 */
function DecideCard({ item, first, children }: { item: AttentionItem; first: boolean; children?: ReactNode }) {
  const { busy, error, setError, run } = useRun();
  const [own, setOwn] = useState(false);
  const [archive, setArchive] = useState(false);
  const panel = useTaskPanelState();
  const pid = item.project_id;
  const id = item.task_id!;
  const question = item.kind === "question";
  const options = item.options ?? [];
  const hasOptions = options.length > 0;
  const shown = (item.question || item.text).trim();
  // у вопроса под «Подробнее» — пояснение агента, у паузы — весь её текст
  const full = (item.details ?? (question ? "" : item.text)).trim();
  const extra = full !== shown ? full : "";
  const long = shown.length > ONE_LINE || shown.includes("\n");
  const blocks = item.blocks ?? 0;

  const answer = (body: { option?: number; text?: string }, what: string) =>
    run(async () => {
      await answerTask(pid, id, body);
      notifyOk(t("Ответ отправлен"), `${id}: ${what}`);
    });

  const resume = () =>
    run(async () => {
      await resumeTask(pid, id);
      notifyOk(t("Снята с паузы"), id);
    });

  const doArchive = async (reason: string) => {
    const ok = await run(async () => {
      await archiveTask(pid, id, reason);
      notifyOk(t("Закрыта как ненужную"), id);
    });
    if (ok) setArchive(false);
  };

  return (
    <li data-kind={item.kind} className="flex w-full min-w-0 flex-col gap-2 border-b border-border px-3 py-3 last:border-b-0">
      <CardHead
        item={item}
        aside={
          blocks > 0 ? (
            <Badge variant="secondary" data-blocks={blocks}>
              {blocksText(blocks)}
            </Badge>
          ) : !question ? (
            <Badge variant="secondary">{t(ATTENTION_KIND_LABEL[item.kind])}</Badge>
          ) : null
        }
      />
      <p data-question className="m-0 min-w-0 truncate text-base font-medium text-foreground" title={shown}>
        {shown}
      </p>
      {hasOptions ? (
        <div role="group" aria-label={t("Варианты ответа")} className="flex flex-wrap items-center gap-2 sm:gap-1.5">
          {options.map((o, i) => (
            <Button
              key={i}
              size="sm"
              variant={first && i === 0 ? "default" : "outline"}
              className="h-auto min-h-11 py-2 text-left whitespace-normal sm:min-h-8 sm:py-1"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={() => void answer({ option: i + 1 }, o)}
            >
              {o}
            </Button>
          ))}
          <Button size="sm" variant="ghost" className={BTN} aria-expanded={own} disabled={busy} onClick={() => setOwn(!own)}>
            {t("Свой ответ")}
          </Button>
        </div>
      ) : null}
      {(hasOptions && own) || (question && !hasOptions) ? (
        <AnswerForm busy={busy} autoFocus={own} primary={first && !hasOptions} onSend={(text) => answer({ text }, text)} />
      ) : null}
      {extra ? <More text={extra} lead={long && !extra.includes(shown) ? shown : undefined} /> : long ? <More text={shown} /> : null}
      {error && !archive ? <InlineError error={error} /> : null}
      <div className="flex flex-wrap items-center gap-1.5">
        {question || hasOptions ? null : (
          <Button size="sm" className={BTN} variant={first ? "default" : "outline"} disabled={busy} onClick={() => void resume()}>
            {t("Снять с паузы")}
          </Button>
        )}
        <Button asChild size="sm" variant="ghost" className={BTN}>
          <Link to={taskUrl(pid, id)} state={panel(taskUrl(pid, id))} data-panel-task>
            {t("Открыть")}
          </Link>
        </Button>
        <span className="ml-auto">
          <MoreMenu busy={busy}>
            {question || hasOptions ? <MenuBtn label={t("Снять с паузы")} busy={busy} onClick={resume} /> : null}
            <MenuBtn label={t("Закрыть как ненужную")} busy={busy} onClick={() => setArchive(true)} />
            <MenuLink to={`/p/${pid}/tasks/${id}/edit`} label={t("Править карточку")} />
          </MoreMenu>
        </span>
      </div>
      <ArchiveDialog
        open={archive}
        id={id}
        busy={busy}
        error={error}
        onConfirm={(reason) => void doArchive(reason)}
        onClose={() => {
          setError(null);
          setArchive(false);
        }}
      />
      {children}
    </li>
  );
}

/** «Сбои»: исполнитель дважды вышел, не закрыв задачу. Это не пауза — предлагаем повтор на другом движке. */
function StalledCard({ item, first, children }: { item: AttentionItem; first: boolean; children?: ReactNode }) {
  const { busy, error, run } = useRun();
  const panel = useTaskPanelState();
  const pid = item.project_id;
  const id = item.task_id!;
  const details = (item.details ?? item.text).trim();

  const retry = () =>
    run(async () => {
      const next = await retryOnOtherEngine(pid, id, item.engine);
      notifyOk(t("Повтор на {engine}", { engine: next }), id);
    });

  return (
    <li data-kind={item.kind} className="flex w-full min-w-0 flex-col gap-2 border-b border-border px-3 py-3 last:border-b-0">
      <CardHead item={item} aside={<Badge variant="destructive">{t(ATTENTION_KIND_LABEL.stalled)}</Badge>} />
      <p data-stalled className="m-0 font-medium break-words text-foreground">
        {stalledText(item)}
      </p>
      {item.model ? <p className="m-0 text-xs text-muted-foreground">{t("модель: {model}", { model: item.model })}</p> : null}
      {details ? <More text={details} /> : null}
      {error ? <InlineError error={error} /> : null}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          className={BTN}
          variant={first ? "default" : "outline"}
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void retry()}
        >
          {t("Повторить на другом движке")}
        </Button>
        <Button asChild size="sm" variant="outline" className={BTN}>
          <Link to={taskUrl(pid, id)} state={panel(taskUrl(pid, id))} data-panel-task>
            {t("Открыть")}
          </Link>
        </Button>
      </div>
      {children}
    </li>
  );
}

/** «Решить»: внешний ИИ (ключ MCP в режиме «спросить владельца») просит выполнить действие уровня «Управление». */
function McpRequestCard({ item, first }: { item: AttentionItem; first: boolean }) {
  const { busy, error, run } = useRun();
  const id = item.mcp_request_id!;
  const pid = item.project_id;

  const approve = () =>
    run(async () => {
      const r = await approveMcpRequest(id);
      if (r.status === "failed") notifyError(r.result || t("действие не выполнено"), t("Разрешено, но не выполнилось"));
      else notifyOk(t("Разрешено и выполнено"), r.result.slice(0, 200) || item.mcp_tool);
    });
  const reject = () =>
    run(async () => {
      await rejectMcpRequest(id);
      notifyOk(t("Запрос отклонён"), item.mcp_tool);
    });

  return (
    <li data-kind={item.kind} className="flex w-full min-w-0 flex-col gap-2 border-b border-border px-3 py-3 last:border-b-0">
      <div className="flex w-full min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <Badge variant="secondary">{t(ATTENTION_KIND_LABEL.mcp_request)}</Badge>
        {pid > 0 && item.project_name ? (
          <Link to={projectUrl(pid)} className="shrink-0 text-muted-foreground">
            {item.project_name}
          </Link>
        ) : null}
        {item.mcp_tool ? <code className="font-mono break-all">{item.mcp_tool}</code> : null}
        <span className="ml-auto flex max-w-full flex-wrap items-center gap-2">
          {item.who ? <PersonBadge name={item.who} /> : null}
          <span className="whitespace-nowrap">{ago(item.time)}</span>
        </span>
      </div>
      <p className="m-0 text-ui break-words text-foreground">{item.text}</p>
      {error ? <InlineError error={error} /> : null}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          className={BTN}
          variant={first ? "default" : "outline"}
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void approve()}
        >
          {t("Разрешить")}
        </Button>
        <Button size="sm" className={BTN} variant="outline" disabled={busy} onClick={() => void reject()}>
          {t("Отклонить")}
        </Button>
        <Button asChild size="sm" variant="ghost" className={BTN}>
          <Link to="/mcp-keys">{t("Ключи")}</Link>
        </Button>
      </div>
    </li>
  );
}

/** Движок из текста «лимит движка X исчерпан…» — для ответа старого сервиса без поля `engine`. */
function limitedEngine(text: string): string | null {
  return /^лимит движка (\S+)/.exec(text)?.[1] ?? null;
}

/**
 * «Лимит движка»: перенести задачу на другой движок и сразу запустить.
 * В списке — установленные движки, кроме упёршегося; движок со своим активным лимитом показан, но недоступен.
 */
function EngineSwitch({ pid, id, limited, primary }: { pid: number; id: string; limited: string | null; primary: boolean }) {
  const { busy, run } = useRun();
  const [open, setOpen] = useState(false);
  const engines = useQuery({ queryKey: qk.engines(), queryFn: listEngines, enabled: open, staleTime: 60_000 });
  const quota = useQuery({ queryKey: qk.quota(), queryFn: getQuota, enabled: open });
  const hitUntil = (name: string): string | null => {
    const q = quota.data?.engines.find((e) => e.engine === name);
    return q?.hit && q.level === "over" ? q.hit.until : null;
  };
  const options = (engines.data ?? []).filter((e) => e.installed && e.name !== "fake" && e.name !== limited);

  const move = (engine: string) =>
    run(async () => {
      const r = await moveToEngine(pid, id, engine);
      if (r.runner) notifyOk(t("Перенесена на {engine}, исполнитель запущен", { engine }), t("{runner} возьмёт {id}", { runner: r.runner, id }));
      else notifyOk(t("Перенесена на {engine}", { engine }), t("запуск отложен: {reason} — задача ждёт в «Новых»", { reason: errorText(r.startError) ?? t("причина неизвестна") }));
    });

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button size="sm" className={BTN} variant={primary ? "default" : "outline"} disabled={busy} aria-busy={busy || undefined}>
          {t("Запустить на другом движке")}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-60">
        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
          {t("Модель возьмётся по правилам нового движка")}
        </DropdownMenuLabel>
        {engines.isPending ? <DropdownMenuItem disabled>{t("загружаю движки…")}</DropdownMenuItem> : null}
        {engines.isError ? <DropdownMenuItem disabled>{t("не удалось получить движки")}</DropdownMenuItem> : null}
        {engines.isSuccess && options.length === 0 ? (
          <DropdownMenuItem disabled>{t("других установленных движков нет")}</DropdownMenuItem>
        ) : null}
        {options.map((e) => {
          const until = hitUntil(e.name);
          return (
            <DropdownMenuItem key={e.name} disabled={until !== null} onSelect={() => void move(e.name)}>
              {e.name}
              {until ? (
                <DropdownMenuShortcut className="tracking-normal">{t("лимит до {time}", { time: until.slice(11, 16) })}</DropdownMenuShortcut>
              ) : e.version ? (
                <DropdownMenuShortcut className="tracking-normal">{e.version}</DropdownMenuShortcut>
              ) : null}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Строка остальных видов: сведения, одно основное действие и меню «⋯». */
function AttentionRow({ item, first, children }: { item: AttentionItem; first: boolean; children?: ReactNode }) {
  const { busy, error, setError, run } = useRun();
  const [open, setOpen] = useState(false);
  const [returning, setReturning] = useState(false);
  const [merging, setMerging] = useState(false);
  const panel = useTaskPanelState();
  const pid = item.project_id;
  const id = item.task_id;

  const doMerge = async (rating: MergeRating): Promise<boolean> => {
    if (!id) return false;
    // не влито (ветка вернулась исполнителю) — итог уже показан уведомлением, окно больше не нужно
    let merged = false;
    const ok = await run(async () => {
      merged = (await mergeAndRate(pid, id, rating)).result === "merged";
    });
    if (ok) setMerging(false);
    return ok && merged;
  };

  const doReturn = async (body: ReturnTask) => {
    if (!id) return;
    const ok = await run(async () => {
      await returnTask(pid, id, body);
      clearDrafts(pid, id);
      notifyOk(t("Возвращена исполнителю"), id);
    });
    if (ok) setReturning(false);
  };

  const link = (to: string, label: string, state?: unknown): ReactNode => (
    <Button asChild variant="outline" size="sm" className={BTN}>
      <Link to={to} state={state}>
        {label}
      </Link>
    </Button>
  );
  // синяя — только у верхнего пункта блока
  const btn = (label: string, onClick: () => unknown, primary = false): ReactNode => (
    <Button
      size="sm"
      className={BTN}
      variant={primary && first ? "default" : "outline"}
      disabled={busy}
      aria-busy={busy || undefined}
      onClick={() => void onClick()}
    >
      {label}
    </Button>
  );

  let actions: ReactNode = null;
  let more: ReactNode = null;
  const isPrReady = item.kind === "unmerged" && item.text === "PR готов к слиянию";
  switch (item.kind) {
    case "unmerged":
      if (id) {
        actions = (
          <>
            {btn(isPrReady ? t("Влить") : t("Принять"), () => setMerging(true), true)}
            {btn(t("Вернуть"), () => setReturning(true))}
          </>
        );
        more = <MenuLink to={taskUrl(pid, id)} label={t("Изменения")} state={panel(taskUrl(pid, id))} />;
      }
      break;
    case "engine_limit":
      actions = (
        <>
          {id ? <EngineSwitch pid={pid} id={id} limited={item.engine ?? limitedEngine(item.text)} primary={first} /> : null}
          {link("/limits", t("К лимитам"))}
        </>
      );
      break;
    case "automation_off":
      actions = link(projectUrl(pid), t("К проекту"));
      break;
    case "fuse":
      // предохранитель очереди: один ответ владельца снимает с паузы все задачи, упавшие по его причине
      actions = (
        <>
          {btn(
            t("Продолжить"),
            () =>
              run(async () => {
                const r = await resetFuse(pid);
                notifyOk(
                  t("Очередь продолжена"),
                  r.resumed.length > 0 ? t("сняты с паузы: {ids}", { ids: r.resumed.join(", ") }) : t("задачи уже сняты с паузы"),
                );
              }),
            true,
          )}
          {link(projectUrl(pid), t("К проекту"))}
        </>
      );
      break;
    case "run_silent": {
      // без имени исполнителя «Остановить» не показываем: пустое имя остановило бы всех исполнителей проекта
      const who = item.who;
      actions = (
        <>
          {id ? link(taskUrl(pid, id), t("Запуски"), panel(taskUrl(pid, id))) : link(`/p/${pid}/agents`, t("Запуски"))}
          {who
            ? btn(
                t("Остановить"),
                () =>
                  run(async () => {
                    await stopRunners(pid, who);
                    notifyOk(t("{who} остановлен", { who }), id ?? undefined);
                  }),
                true,
              )
            : null}
        </>
      );
      break;
    }
    case "cost_drift":
      actions = link("/usage", t("К расходу"));
      break;
    case "backup_failed":
      actions = link("/backup", t("К копиям"));
      break;
    case "budget_stop":
      actions = link(`/p/${pid}/agents`, t("К запуску"));
      break;
    case "plan_ready":
    case "plan_failed":
      actions = link(item.plan_id !== undefined ? `/p/${pid}/plans/${item.plan_id}` : `/p/${pid}/plans`, t("Открыть план"));
      break;
    case "kb_question":
      actions = link(`/p/${pid}/kb/questions#q-${item.question_id ?? ""}`, t("Ответить"));
      break;
    case "idea_waiting": {
      const l = item.idea_links;
      actions = link(
        l?.orchestra != null ? orchestraUrl(pid, l.orchestra) : l?.chat != null ? chatUrl(pid, l.chat) : projectUrl(pid),
        t("Ответить"),
      );
      break;
    }
    default:
      actions = id ? link(taskUrl(pid, id), t("Открыть"), panel(taskUrl(pid, id))) : link(projectUrl(pid), t("Открыть"));
      break;
  }

  const parts = splitNumbered(item.text);
  const long = item.text.length > 110 || parts.length > 0;

  return (
    <li
      data-kind={item.kind}
      className="flex w-full min-w-0 flex-col gap-2 border-b border-border px-3 py-3 text-ui last:border-b-0 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-3 sm:gap-y-1 sm:py-2"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 sm:contents">
        <Badge variant={item.kind === "plan_ready" || item.kind === "kb_question" ? "default" : "secondary"} className="shrink-0">
          {isPrReady ? t("PR готов") : t(ATTENTION_KIND_LABEL[item.kind])}
        </Badge>
        {pid > 0 && item.project_name ? (
          <Link to={projectUrl(pid)} className="min-w-0 truncate text-xs text-muted-foreground sm:shrink-0">
            {item.project_name}
          </Link>
        ) : null}
      </div>
      {id ? (
        <Link
          to={taskUrl(pid, id)}
          state={panel(taskUrl(pid, id))}
          data-panel-task
          className="flex max-w-full min-w-0 items-baseline gap-1.5 overflow-hidden no-underline"
        >
          <TaskId id={id} />
          {item.title ? <span className="truncate text-foreground">{item.title}</span> : null}
        </Link>
      ) : null}
      <div className="w-full min-w-0 text-muted-foreground sm:w-auto sm:flex-1 sm:basis-48">
        {open ? <RichText text={item.text} /> : <p className="m-0 line-clamp-2 break-words">{item.text}</p>}
        {long ? (
          <button
            type="button"
            className="min-h-11 cursor-pointer border-0 bg-transparent p-0 text-xs text-primary outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:h-8 sm:min-h-8"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open ? t("Свернуть") : t("Показать полностью")}
          </button>
        ) : null}
        {item.kind === "run_silent" && item.last_output ? (
          <p data-last-output className="m-0 text-xs">
            {t("последний вывод {time}", { time: ago(item.last_output) })}
          </p>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 sm:contents">
        {item.who ? <PersonBadge name={item.who} /> : null}
        <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground">{ago(item.time)}</span>
      </div>
      <span className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:shrink-0 sm:flex-nowrap sm:gap-1.5">
        {actions}
        {more ? <MoreMenu busy={busy}>{more}</MoreMenu> : null}
      </span>
      {id && item.kind === "unmerged" ? (
        <MergeDialog
          open={merging}
          text={isPrReady ? t("Влить PR задачи {id}?", { id }) : t("Влить ветку задачи {id}?", { id })}
          busy={busy}
          error={error}
          onConfirm={doMerge}
          onClose={() => {
            setError(null);
            setMerging(false);
          }}
        />
      ) : null}
      {id && item.kind === "unmerged" ? (
        <ReturnDialog
          open={returning}
          pid={pid}
          id={id}
          busy={busy}
          error={error}
          onConfirm={(body) => void doReturn(body)}
          onClose={() => {
            setError(null);
            setReturning(false);
          }}
        />
      ) : null}
      {children}
    </li>
  );
}

/** Пункт своей карточкой; `children` — подвал карточки («Ещё по задаче»), он есть только у пунктов с задачей. */
function ItemView({ item, first, children }: { item: AttentionItem; first: boolean; children?: ReactNode }) {
  if (item.task_id && (item.kind === "question" || item.kind === "hold")) {
    return (
      <DecideCard item={item} first={first}>
        {children}
      </DecideCard>
    );
  }
  if (item.task_id && item.kind === "stalled") {
    return (
      <StalledCard item={item} first={first}>
        {children}
      </StalledCard>
    );
  }
  if (item.kind === "git_guard") return <GitGuardCard item={item} />;
  if (item.kind === "cli_outdated") return <CliUpdateButton item={item} />;
  if (item.kind === "mcp_request" && item.mcp_request_id !== undefined) return <McpRequestCard item={item} first={first} />;
  return (
    <AttentionRow item={item} first={first}>
      {children}
    </AttentionRow>
  );
}

const itemKey = (it: AttentionItem, i: number) =>
  `${it.kind}:${it.project_id}:${it.task_id ?? ""}:${it.plan_id ?? ""}:${it.question_id ?? ""}:${it.mcp_request_id ?? ""}:${i}`;

/** «Ещё по задаче: N»: остальные пункты той же задачи, свёрнуты; у каждого свои действия. */
function TaskRest({ items }: { items: AttentionItem[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-task-rest className="flex w-full min-w-0 basis-full flex-col gap-1">
      <button
        type="button"
        className="min-h-11 w-fit cursor-pointer border-0 bg-transparent p-0 text-left text-xs text-primary outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:h-8 sm:min-h-8"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {t("Ещё по задаче: {n}", { n: items.length })}
      </button>
      {open ? (
        <ul className="m-0 w-full min-w-0 list-none rounded-md border border-border p-0">
          {items.map((it, i) => (
            <ItemView first={false} key={itemKey(it, i)} item={it} />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Страницы блока: «←», «2 из 3», «→». */
function Pager({ page, pages, onPage }: { page: number; pages: number; onPage: (page: number) => void }) {
  const arrow = `${BTN} min-w-11 sm:min-w-8`;
  return (
    <nav aria-label={t("Страницы")} className="flex items-center gap-2 self-start">
      <Button
        variant="outline"
        size="sm"
        className={arrow}
        aria-label={t("Предыдущая страница")}
        title={t("Предыдущая страница")}
        disabled={page === 0}
        onClick={() => onPage(page - 1)}
      >
        ←
      </Button>
      <span data-page className="text-xs whitespace-nowrap text-muted-foreground" aria-live="polite">
        {t("{page} из {pages}", { page: page + 1, pages })}
      </span>
      <Button
        variant="outline"
        size="sm"
        className={arrow}
        aria-label={t("Следующая страница")}
        title={t("Следующая страница")}
        disabled={page >= pages - 1}
        onClick={() => onPage(page + 1)}
      >
        →
      </Button>
    </nav>
  );
}

/** Один блок: заголовок с числом карточек, страница из PAGE_SIZE карточек и листание. Пустой блок не показывается. */
function Block({ block, cards }: { block: AttentionBlock; cards: AttentionCard[] }) {
  const [page, setPage] = useState(0);
  const ref = useRef<HTMLElement>(null);
  if (cards.length === 0) return null;
  const pages = Math.ceil(cards.length / PAGE_SIZE);
  // карточки ушли (ответили, приняли) — последняя страница могла исчезнуть
  const cur = Math.min(page, pages - 1);
  const start = cur * PAGE_SIZE;
  const titleId = `attention-${block}-title`;
  const turn = (next: number) => {
    setPage(Math.max(0, Math.min(next, pages - 1)));
    // новая страница читается с начала блока; в тестовом DOM прокрутки нет
    ref.current?.scrollIntoView?.({ block: "nearest" });
  };
  return (
    <section ref={ref} aria-labelledby={titleId} data-block={block} className="flex w-full min-w-0 flex-col gap-2">
      <h2 id={titleId} className="m-0 flex items-center gap-2 text-sm font-semibold">
        {t(BLOCK_TITLE[block])}
        <span className="text-xs font-normal text-muted-foreground">{cards.length}</span>
      </h2>
      <ul className="m-0 w-full min-w-0 list-none rounded-md border border-border p-0">
        {cards.slice(start, start + PAGE_SIZE).map((card, i) => (
          <ItemView first={start + i === 0} key={itemKey(card.lead, start + i)} item={card.lead}>
            {card.rest.length > 0 ? <TaskRest items={card.rest} /> : null}
          </ItemView>
        ))}
      </ul>
      {pages > 1 ? <Pager page={cur} pages={pages} onPage={turn} /> : null}
    </section>
  );
}

/**
 * «Ждёт меня»: блоки «Решить», «Принять», «Сбои». Пустые блоки не показываются;
 * когда всё пусто — одна строка `empty` (её даёт страница: там же видно, что делается сейчас).
 * Листание и раскрытие идут по уже полученному списку: запрос один.
 */
export function AttentionList({ empty }: { empty?: ReactNode }) {
  const q = useQuery({ queryKey: qk.attention(), queryFn: () => getAttention() });

  if (q.isPending) return <LoadingState text={t("загружаю…")} rows={2} />;
  if (q.isError) return <ErrorState error={q.error} title={t("Не удалось загрузить «Ждёт меня»")} onRetry={() => void q.refetch()} />;
  const items = q.data.items;
  if (items.length === 0) return <>{empty ?? <p className="m-0 text-sm text-muted-foreground">{t("Ничего не ждёт вас")}</p>}</>;
  const blocks = groupCards(items);
  return (
    <div className="flex w-full min-w-0 flex-col gap-6 overflow-x-hidden">
      {(["decide", "accept", "fails"] as const).map((b) => (
        <Block key={b} block={b} cards={blocks[b]} />
      ))}
    </div>
  );
}
