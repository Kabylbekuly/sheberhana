import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  HistoryIcon,
  NetworkIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SparklesIcon,
  Trash2Icon,
} from "lucide-react";
import { KB_MAX_DEPTH, kbBodyIsBlank } from "@sheberhana/shared";
import type { KbFillSectionKey, KbPage as KbPageData, KbTreeItem } from "@sheberhana/shared";

import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  Page,
  PageHeader,
  notifyError,
  notifyOk,
} from "@/components/app";
import { t, tNodes } from "@/i18n";
import {
  ApiError,
  createKbStarter,
  deleteKbPage,
  getKbPage,
  getKbTree,
  listDecisions,
  qk,
  searchKb,
} from "../../../api.ts";
import { ago } from "../../../format.ts";
import {
  KbKindBadge,
  KbRoleBadge,
  KbStaleBadge,
  kbRoleLabel,
  kbEditUrl,
  kbHistoryUrl,
  kbNewUrl,
  kbPageUrl,
  kbQuestionsUrl,
  kbTrashUrl,
  kbUrl,
} from "../labels.tsx";
import { decisionsUrl } from "../../decisions/labels.tsx";
import { KbFillCall, KbFillDialog, fillSectionFor } from "./KbFill.tsx";
import { KbIdeaForm } from "./KbIdeaForm.tsx";
import { KbMarkdown } from "./KbMarkdown.tsx";
import { Backlinks, OutLinks } from "./KbLinks.tsx";
import { kbGraphUrl } from "../../kb-graph/url.ts";
import { LocalGraph } from "../../kb-graph/LocalGraph.tsx";

/** Старый styles.css красит все `<a>` акцентом и стоит вне слоёв — у ссылок-кнопок перебиваем `!`. */
const LINK_BTN = "text-foreground! no-underline";

/** Пауза перед запросом поиска, мс. */
const SEARCH_DELAY = 250;

type Node = { page: KbTreeItem; depth: number; children: Node[] };

/** Дерево из плоского списка: по `parent_id`, внутри уровня — по `position`, затем `id`. */
export function buildTree(pages: readonly KbTreeItem[]): Node[] {
  const ids = new Set(pages.map((p) => p.id));
  const byParent = new Map<number | null, KbTreeItem[]>();
  for (const p of pages) {
    // родителя нет среди живых — показываем страницу в корне, чтобы она не пропала
    const parent = p.parent_id !== null && ids.has(p.parent_id) ? p.parent_id : null;
    const list = byParent.get(parent) ?? [];
    list.push(p);
    byParent.set(parent, list);
  }
  const seen = new Set<number>();
  const build = (parent: number | null, depth: number): Node[] =>
    (byParent.get(parent) ?? [])
      .slice()
      .sort((a, b) => a.position - b.position || a.id - b.id)
      .filter((p) => !seen.has(p.id) && seen.add(p.id))
      .map((p) => ({ page: p, depth, children: build(p.id, depth + 1) }));
  return build(null, 1);
}

function flatten(nodes: Node[], out: Node[] = []): Node[] {
  for (const n of nodes) {
    out.push(n);
    flatten(n.children, out);
  }
  return out;
}

/** Подсказка стартовой страницы: текст из HTML-комментариев тела. */
function hintOf(body: string): string {
  return [...body.matchAll(/<!--([\s\S]*?)-->/g)]
    .map((m) => m[1]!.trim())
    .filter(Boolean)
    .join("\n");
}

function authorLabel(p: Pick<KbPageData, "updated_by" | "updated_by_kind">): string {
  return p.updated_by_kind === "owner" ? t("владелец") : p.updated_by;
}

// --- дерево

function TreeList({ pid, nodes, current }: { pid: number; nodes: Node[]; current: number | null }) {
  return (
    <ul className="m-0 flex list-none flex-col gap-px p-0">
      {nodes.map((n) => {
        const active = n.page.id === current;
        return (
          <li key={n.page.id} data-page={n.page.id}>
            <Link
              to={kbPageUrl(pid, n.page.id)}
              aria-current={active ? "page" : undefined}
              title={n.page.title}
              style={{ paddingLeft: `${0.5 + (n.depth - 1) * 0.875}rem` }}
              className={cn(
                LINK_BTN,
                "block truncate rounded-md py-1 pr-2 text-sm hover:bg-accent",
                active && "bg-accent font-medium",
              )}
            >
              {n.page.title}
              {n.page.stale_by ? (
                <span data-part="stale" className="ml-1.5 text-xs text-warning">
                  {t("устарела")}
                </span>
              ) : null}
              {n.page.role ? (
                <span data-part="role" className="ml-1.5 text-xs text-muted-foreground" title={t("Ведёт роль: {role}", { role: kbRoleLabel(n.page.role) })}>
                  · {kbRoleLabel(n.page.role)}
                </span>
              ) : null}
            </Link>
            {n.children.length ? <TreeList pid={pid} nodes={n.children} current={current} /> : null}
          </li>
        );
      })}
    </ul>
  );
}

function SearchResults({ pid, q }: { pid: number; q: string }) {
  const res = useQuery({ queryKey: qk.kbSearch(pid, q), queryFn: () => searchKb(pid, q) });
  if (res.isPending) return <LoadingState rows={2} text={t("ищем…")} />;
  if (res.isError) return <ErrorState error={res.error} title={t("Поиск не удался")} />;
  if (res.data.length === 0) return <p className="m-0 px-2 py-1 text-sm text-muted-foreground">{t("Ничего не нашлось")}</p>;
  return (
    <ul aria-label={t("Результаты поиска")} className="m-0 flex list-none flex-col gap-1 p-0">
      {res.data.map((r) => (
        <li key={r.page_id} data-page={r.page_id}>
          <Link
            to={kbPageUrl(pid, r.page_id)}
            className={cn(LINK_BTN, "flex flex-col gap-0.5 rounded-md px-2 py-1.5 hover:bg-accent")}
          >
            <span className="flex items-center gap-2">
              <span className="min-w-0 truncate text-sm font-medium">{r.title}</span>
              <KbKindBadge kind={r.kind} />
            </span>
            {r.snippet ? (
              <span className="line-clamp-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">{r.snippet}</span>
            ) : null}
          </Link>
        </li>
      ))}
    </ul>
  );
}

function Sidebar({
  pid,
  nodes,
  current,
  openQuestions,
  journalId,
  onFill,
}: {
  pid: number;
  nodes: Node[];
  current: number | null;
  openQuestions: number;
  journalId: number | null;
  onFill: () => void;
}) {
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  // сколько решений предложено и ждёт разбора; не загрузилось — без счётчика, ссылка остаётся
  const proposals = useQuery({
    queryKey: qk.decisionList(pid, { status: ["proposed"] }),
    queryFn: () => listDecisions(pid, { status: ["proposed"] }),
  });
  const proposedCount = proposals.data?.length ?? 0;
  useEffect(() => {
    const timer = setTimeout(() => setQ(text.trim()), SEARCH_DELAY);
    return () => clearTimeout(timer);
  }, [text]);
  const searching = text.trim() !== "";

  return (
    <aside
      aria-label={t("Страницы базы знаний")}
      className="flex shrink-0 flex-col gap-2 border-b border-border p-3 md:w-[260px] md:border-r md:border-b-0"
    >
      <div className="relative">
        <SearchIcon
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          type="search"
          aria-label={t("Поиск по базе знаний")}
          placeholder={t("Поиск")}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              setText("");
              setQ("");
            }
          }}
          className="h-7 pl-7 text-sm"
        />
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <Button asChild size="sm" variant="outline" className={LINK_BTN}>
          <Link to={kbNewUrl(pid)}>
            <PlusIcon aria-hidden="true" />
            {t("Новая страница")}
          </Link>
        </Button>
        <Button asChild size="sm" variant="ghost" className={LINK_BTN}>
          <Link to={kbQuestionsUrl(pid)}>
            {t("Вопросы")}
            {openQuestions > 0 ? (
              <Badge variant="secondary" aria-label={t("открытых: {n}", { n: openQuestions })}>
                {openQuestions}
              </Badge>
            ) : null}
          </Link>
        </Button>
        <Button asChild size="sm" variant="ghost" className={LINK_BTN}>
          <Link to={decisionsUrl(pid)}>
            {t("Решения")}
            {proposedCount > 0 ? (
              <Badge variant="secondary" aria-label={t("предложено: {n}", { n: proposedCount })}>
                {proposedCount}
              </Badge>
            ) : null}
          </Link>
        </Button>
        <Button size="sm" variant="outline" onClick={onFill}>
          <SparklesIcon aria-hidden="true" />
          {t("Наполнить базу")}
        </Button>
        {journalId !== null ? (
          <Button asChild size="sm" variant="ghost" className={LINK_BTN}>
            <Link to={kbPageUrl(pid, journalId)}>{t("Журнал задач")}</Link>
          </Button>
        ) : null}
        <Button asChild size="sm" variant="ghost" className={LINK_BTN}>
          <Link to={kbTrashUrl(pid)}>{t("Корзина")}</Link>
        </Button>
      </div>
      <ScrollArea className="min-h-0 md:flex-1">
        {searching ? (
          q ? (
            <SearchResults pid={pid} q={q} />
          ) : (
            <LoadingState rows={0} text={t("ищем…")} />
          )
        ) : (
          <nav aria-label={t("Дерево страниц")}>
            <TreeList pid={pid} nodes={nodes} current={current} />
          </nav>
        )}
      </ScrollArea>
    </aside>
  );
}

// --- страница

function PageView({
  pid,
  id,
  tree,
  onFill,
}: {
  pid: number;
  id: number;
  tree: Node[];
  onFill: (sections: KbFillSectionKey[]) => void;
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const page = useQuery({ queryKey: qk.kbPage(pid, id), queryFn: () => getKbPage(pid, id) });
  const flat = useMemo(() => flatten(tree), [tree]);
  const node = flat.find((n) => n.page.id === id);
  const pages = useMemo(() => flat.map((n) => n.page), [flat]);
  const subCount = node ? flatten(node.children).length : 0;

  const remove = useMutation({
    mutationFn: () => deleteKbPage(pid, id),
    onSuccess: () => {
      setConfirm(false);
      notifyOk(t("Страница в корзине"));
      void navigate(kbUrl(pid));
      qc.removeQueries({ queryKey: qk.kbPage(pid, id), exact: true });
      void qc.invalidateQueries({ queryKey: qk.kbTree(pid) });
      void qc.invalidateQueries({ queryKey: qk.kbTrash(pid) });
      void qc.invalidateQueries({ queryKey: ["kb", pid, "search"] });
    },
  });

  if (page.isPending) return <LoadingState />;
  if (page.isError) {
    if (page.error instanceof ApiError && page.error.status === 404) {
      return <EmptyState title={t("Страница не найдена")} description={t("Возможно, её удалили в корзину.")} />;
    }
    return <ErrorState error={page.error} onRetry={() => void page.refetch()} />;
  }
  const p = page.data;
  const depth = node?.depth ?? 1;
  const blank = kbBodyIsBlank(p.body);
  const hint = blank ? hintOf(p.body) : "";

  return (
    <article data-page={p.id} className="flex min-w-0 flex-col gap-3">
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {/* единственный <h1> страницы — в шапке; здесь — заголовок статьи */}
          <h2 className="m-0 min-w-0 text-lg font-semibold [overflow-wrap:anywhere]">{p.title}</h2>
          <KbKindBadge kind={p.kind} />
          {p.role ? <KbRoleBadge role={p.role} /> : null}
          {p.stale_by ? <KbStaleBadge by={p.stale_by} /> : null}
        </div>
        <p className="m-0 text-xs text-muted-foreground">
          {tNodes("изменено: {who}, {time} · версия {n}", {
            who: authorLabel(p),
            time: <time key="time" title={p.updated}>{ago(p.updated)}</time>,
            n: p.version,
          })}
        </p>
        {p.kind === "decisions" ? (
          <p data-part="adr-note" className="m-0 rounded-md border border-border px-3 py-2 text-xs text-muted-foreground">
            {tNodes("Решения со статусом, областью и заменой ведутся в {link}; эта страница — прежний свободный текст.", {
              link: (
                <Link key="link" to={decisionsUrl(pid)} className="text-foreground underline">
                  {t("журнале решений")}
                </Link>
              ),
            })}
          </p>
        ) : null}
        {p.sources && p.sources.length > 0 ? (
          <p data-part="sources" className="m-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {t("источники: {list}", { list: p.sources.join(", ") })}
          </p>
        ) : null}
        {p.stale_by ? (
          <div
            role="status"
            data-part="stale-note"
            className="flex flex-wrap items-center gap-2 rounded-md border border-warning px-3 py-2 text-xs"
          >
            <span>
              {tNodes("Страница устарела: задача {task} изменила её источники, а страницу не поправила.", {
                task: (
                  <Link key="task" to={`/p/${pid}/tasks/${encodeURIComponent(p.stale_by)}`} className="text-foreground! underline">
                    {p.stale_by}
                  </Link>
                ),
              })}
            </span>
            {fillSectionFor(p) !== null ? (
              <Button size="sm" variant="outline" onClick={() => onFill([fillSectionFor(p)!])}>
                <RefreshCwIcon aria-hidden="true" />
                {t("Обновить")}
              </Button>
            ) : (
              <Button asChild size="sm" variant="outline" className={LINK_BTN}>
                <Link to={kbEditUrl(pid, p.id)}>{t("Править вручную")}</Link>
              </Button>
            )}
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-1">
          <Button asChild size="sm" variant="outline" className={LINK_BTN}>
            <Link to={kbEditUrl(pid, p.id)}>
              <PencilIcon aria-hidden="true" />
              {t("Править")}
            </Link>
          </Button>
          <Button asChild size="sm" variant="ghost" className={LINK_BTN}>
            <Link to={kbHistoryUrl(pid, p.id)}>
              <HistoryIcon aria-hidden="true" />
              {t("История")}
            </Link>
          </Button>
          {depth < KB_MAX_DEPTH ? (
            <Button asChild size="sm" variant="ghost" className={LINK_BTN}>
              <Link to={kbNewUrl(pid, p.id)}>
                <PlusIcon aria-hidden="true" />
                {t("Подстраница")}
              </Link>
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" onClick={() => setConfirm(true)}>
            <Trash2Icon aria-hidden="true" />
            {t("В корзину")}
          </Button>
        </div>
      </header>
      <div className="min-w-0 text-sm">
        {blank ? (
          <div data-part="hint" className="flex flex-col items-start gap-3">
            {hint ? <p className="m-0 whitespace-pre-line text-muted-foreground">{hint}</p> : null}
            {!hint ? <p className="m-0 text-muted-foreground">{t("Страница пока пустая.")}</p> : null}
            <Button asChild size="sm" className="text-primary-foreground! no-underline">
              <Link to={kbEditUrl(pid, p.id)}>{t("Написать")}</Link>
            </Button>
          </div>
        ) : (
          <KbMarkdown pid={pid} text={p.body} pages={pages} />
        )}
      </div>
      <Backlinks pid={pid} items={p.backlinks} />
      <OutLinks pid={pid} items={p.links} />
      <LocalGraph pid={pid} center={`page:${p.id}`} />
      <ConfirmDialog
        open={confirm}
        title={t("Убрать страницу в корзину?")}
        text={
          subCount > 0
            ? t("Страница «{title}» уйдёт в корзину вместе с подстраницами ({n}). Вернуть можно из корзины.", {
                title: p.title,
                n: subCount,
              })
            : t("Страница «{title}» уйдёт в корзину. Вернуть можно из корзины.", { title: p.title })
        }
        confirmLabel={t("В корзину")}
        danger
        busy={remove.isPending}
        error={remove.error}
        onConfirm={() => remove.mutate()}
        onClose={() => {
          setConfirm(false);
          remove.reset();
        }}
      />
    </article>
  );
}

// --- пустая база

function EmptyBase({ pid, onFill }: { pid: number; onFill: () => void }) {
  const qc = useQueryClient();
  const starter = useMutation({
    mutationFn: () => createKbStarter(pid),
    onSuccess: () => {
      notifyOk(t("Стартовые страницы созданы"));
      void qc.invalidateQueries({ queryKey: qk.kbTree(pid) });
    },
    onError: (e) => notifyError(e, t("Не удалось создать страницы")),
  });
  const stepNo =
    "flex size-6 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground";
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 p-4">
      <KbIntro />
      <KbFillCall onOpen={onFill} />
      <ol aria-label={t("Первые шаги")} className="m-0 flex list-none flex-col gap-4 p-0">
        <li className="flex gap-3">
          <span aria-hidden="true" className={stepNo}>
            1
          </span>
          <KbIdeaForm pid={pid} embedded />
        </li>
        <li className="flex gap-3">
          <span aria-hidden="true" className={stepNo}>
            2
          </span>
          <div className="flex min-w-0 flex-col gap-1">
            <h2 className="m-0 text-sm font-medium">{t("Проверьте черновик")}</h2>
            <p className="m-0 text-xs text-muted-foreground">
              {t(
                "Lead предложит страницы и вопросы к вам — они придут на страницу плана. Каждую правку можно принять или отклонить, вопросы собираются в разделе «Вопросы».",
              )}
            </p>
          </div>
        </li>
        <li className="flex gap-3">
          <span aria-hidden="true" className={stepNo}>
            3
          </span>
          <div className="flex min-w-0 flex-col gap-1">
            <h2 className="m-0 text-sm font-medium">{t("Дальше агенты работают по базе")}</h2>
            <p className="m-0 text-xs text-muted-foreground">
              {t("Перед каждой задачей страницы выгружаются в папку рядом с заданием, и lead с исполнителями читают их.")}
            </p>
          </div>
        </li>
      </ol>
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        <span className="text-xs text-muted-foreground">{t("Или без черновика:")}</span>
        <Button size="sm" variant="outline" disabled={starter.isPending} onClick={() => starter.mutate()}>
          {t("Создать стартовые страницы")}
        </Button>
        <Button asChild size="sm" variant="outline" className={LINK_BTN}>
          <Link to={kbNewUrl(pid)}>{t("Новая страница")}</Link>
        </Button>
      </div>
      <KbWriteHint />
    </div>
  );
}

// --- пояснения

const HINT_KEY = "sheberhana.kb.hint.hidden";

function loadHintHidden(): boolean {
  try {
    return localStorage.getItem(HINT_KEY) === "1";
  } catch {
    return false;
  }
}

function saveHintHidden(hidden: boolean): void {
  try {
    localStorage.setItem(HINT_KEY, hidden ? "1" : "0");
  } catch {
    // хранилище недоступно — не страшно
  }
}

/** Что это за раздел и чья эта база. */
function KbIntro() {
  return (
    <p className="m-0 text-sm text-muted-foreground">
      {t("Своя у каждого проекта. Её читают lead и исполнители перед каждой задачей.")}
    </p>
  );
}

/** Сворачиваемая подсказка: что писать в базу; «скрыта» запоминается. */
function KbWriteHint() {
  const [hidden, setHidden] = useState(loadHintHidden);
  const toggle = () => {
    saveHintHidden(!hidden);
    setHidden(!hidden);
  };
  return (
    <section aria-label={t("Что сюда писать")} className="rounded-lg border border-border text-sm">
      <button
        type="button"
        aria-expanded={!hidden}
        aria-controls="kb-write-hint"
        onClick={toggle}
        className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left font-medium hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        {hidden ? (
          <ChevronRightIcon aria-hidden="true" className="size-4" />
        ) : (
          <ChevronDownIcon aria-hidden="true" className="size-4" />
        )}
        {t("Что сюда писать")}
      </button>
      {hidden ? null : (
        <div id="kb-write-hint" className="flex flex-col gap-2 px-3 pb-3 text-muted-foreground">
          <ul className="m-0 flex list-disc flex-col gap-1 pl-5">
            <li>
              {tNodes("{name} — для кого продукт и зачем он нужен.", {
                name: <b key="name" className="font-medium text-foreground">{t("Что строим")}</b>,
              })}
            </li>
            <li>
              {tNodes("{name} — что система обязана уметь.", {
                name: <b key="name" className="font-medium text-foreground">{t("Требования")}</b>,
              })}
            </li>
            <li>
              {tNodes("{name} — что выбрали и почему.", {
                name: <b key="name" className="font-medium text-foreground">{t("Решения")}</b>,
              })}
            </li>
            <li>
              {tNodes("{name} — что ещё не решено.", {
                name: <b key="name" className="font-medium text-foreground">{t("Открытые вопросы")}</b>,
              })}
            </li>
          </ul>
          <p className="m-0 text-xs">{t("Не нужно переписывать то, что уже есть в коде: его агенты прочитают сами.")}</p>
        </div>
      )}
    </section>
  );
}

/** Строка состояния непустой базы: страниц, вопросы, последняя правка. */
function KbStatusLine({ pid, pages, openQuestions }: { pid: number; pages: readonly KbTreeItem[]; openQuestions: number }) {
  const last = pages.reduce<KbTreeItem | null>((a, p) => (a === null || p.updated > a.updated ? p : a), null);
  return (
    <p data-part="status" className="m-0 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
      <span>{t("страниц: {n}", { n: pages.length })}</span>
      <span aria-hidden="true">·</span>
      <Link to={kbQuestionsUrl(pid)} className="text-foreground! underline-offset-2 hover:underline">
        {t("вопросов: {n}", { n: openQuestions })}
      </Link>
      {last ? (
        <>
          <span aria-hidden="true">·</span>
          <span>
            {tNodes("последняя правка: {time}, {who}", {
              time: <time key="time" title={last.updated}>{ago(last.updated)}</time>,
              who: authorLabel(last),
            })}
          </span>
        </>
      ) : null}
    </p>
  );
}

// --- раздел

/** База знаний проекта: дерево страниц слева, выбранная страница справа (на узком окне — дерево сверху). */
export function KbPage() {
  const params = useParams();
  const pid = Number(params.pid);
  const pageParam = params.page === undefined ? null : Number(params.page);

  const [fillOpen, setFillOpen] = useState(false);
  const [fillInitial, setFillInitial] = useState<KbFillSectionKey[] | undefined>(undefined);
  const tree = useQuery({ queryKey: qk.kbTree(pid), queryFn: () => getKbTree(pid) });
  const nodes = useMemo(() => buildTree(tree.data?.pages ?? []), [tree.data]);
  // `/kb` — «База знаний»; `/kb/<страница>` — «База знаний › <страница>», имя страницы — из дерева
  const header = (
    <PageHeader
      object={pageParam === null ? undefined : tree.data?.pages.find((p) => p.id === pageParam)?.title}
      actions={
        <Button asChild size="sm" variant="outline" className={LINK_BTN}>
          <Link to={kbGraphUrl(pid)}>
            <NetworkIcon aria-hidden="true" />
            {t("Граф проекта")}
          </Link>
        </Button>
      }
    />
  );
  if (tree.isPending) {
    return (
      <Page header={header}>
        <LoadingState />
      </Page>
    );
  }
  if (tree.isError) {
    return (
      <Page header={header}>
        <ErrorState error={tree.error} onRetry={() => void tree.refetch()} />
      </Page>
    );
  }
  const dialog = (
    <KbFillDialog
      key={fillInitial?.join(",") ?? "all"}
      pid={pid}
      open={fillOpen}
      initial={fillInitial}
      onClose={() => setFillOpen(false)}
    />
  );
  const openFill = (sections?: KbFillSectionKey[]) => {
    setFillInitial(sections);
    setFillOpen(true);
  };
  if (tree.data.pages.length === 0) {
    return (
      <Page header={header} className="p-0">
        <EmptyBase pid={pid} onFill={() => openFill()} />
        {dialog}
      </Page>
    );
  }

  const current = pageParam ?? nodes[0]?.page.id ?? null;
  const journalId = tree.data.pages.find((p) => p.title === "Журнал задач" && p.parent_id === null)?.id ?? null;

  return (
    <Page header={header} fill className="gap-0 overflow-auto p-0 md:flex-row md:overflow-hidden">
      <Sidebar
        pid={pid}
        nodes={nodes}
        current={current}
        openQuestions={tree.data.open_questions}
        journalId={journalId}
        onFill={() => openFill()}
      />
      {dialog}
      <section aria-label={t("Страница")} className="flex min-w-0 flex-1 flex-col gap-4 p-4 md:overflow-auto">
        <KbIntro />
        <KbStatusLine pid={pid} pages={tree.data.pages} openQuestions={tree.data.open_questions} />
        <KbWriteHint />
        {/* только стартовые пустые страницы — база ещё пуста: можно начать с идеи */}
        {tree.data.blank ? <KbFillCall onOpen={() => openFill()} /> : null}
        {tree.data.blank ? <KbIdeaForm pid={pid} /> : null}
        {current === null || !Number.isInteger(current) ? (
          <EmptyState title={t("Страница не найдена")} />
        ) : (
          <PageView key={current} pid={pid} id={current} tree={nodes} onFill={openFill} />
        )}
      </section>
    </Page>
  );
}
