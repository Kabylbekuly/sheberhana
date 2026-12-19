import { useRef, useState } from "react";
import type { FormEvent } from "react";
import { useBlocker, useNavigate, useParams, useSearchParams } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { KB_MAX_DEPTH, KB_PAGE_KIND_LABEL, KB_TITLE_MAX } from "@sheberhana/shared";
import type { CreateKbPage, KbPage, KbPageKind, KbTreeItem, UpdateKbPage } from "@sheberhana/shared";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  ConfirmDialog,
  ErrorState,
  InlineError,
  LoadingState,
  Page,
  PageHeader,
  SelectField,
  TextField,
  isMac,
  notifyOk,
  useHotkey,
} from "@/components/app";
import { t } from "@/i18n";
import { ApiError, createKbPage, getKbPage, getKbTree, qk, updateKbPage } from "../../../api.ts";
import { kbPageUrl, kbUrl } from "../labels.tsx";
import { KbMarkdown } from "../view/KbMarkdown.tsx";
import { LinkTextArea } from "./LinkSuggest.tsx";

const KIND_OPTIONS = (Object.keys(KB_PAGE_KIND_LABEL) as KbPageKind[]).map((k) => ({ value: k, label: t(KB_PAGE_KIND_LABEL[k]) }));

interface Values {
  title: string;
  kind: KbPageKind;
  /** Пустая строка — корень. */
  parent: string;
  position: string;
  body: string;
  note: string;
}

/** Наследники страницы `id` (без неё самой). */
export function descendantIds(pages: readonly KbTreeItem[], id: number): Set<number> {
  const out = new Set<number>();
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop() as number;
    for (const p of pages) {
      if (p.parent_id === cur && !out.has(p.id)) {
        out.add(p.id);
        stack.push(p.id);
      }
    }
  }
  return out;
}

/** Уровень страницы в дереве: корень — 1. */
function depthOf(byId: Map<number, KbTreeItem>, id: number): number {
  let d = 1;
  let cur = byId.get(id);
  const seen = new Set<number>();
  while (cur && cur.parent_id !== null && !seen.has(cur.id)) {
    seen.add(cur.id);
    d += 1;
    cur = byId.get(cur.parent_id);
  }
  return d;
}

/** Сколько уровней занимает поддерево страницы `id` вместе с ней (лист — 1). */
function heightOf(pages: readonly KbTreeItem[], id: number): number {
  let h = 1;
  const walk = (cur: number, level: number, seen: Set<number>) => {
    h = Math.max(h, level);
    for (const p of pages) if (p.parent_id === cur && !seen.has(p.id)) walk(p.id, level + 1, new Set(seen).add(p.id));
  };
  walk(id, 1, new Set([id]));
  return h;
}

/** Страницы, которые можно выбрать родителем: живые, не сама страница и не её потомки, глубина не больше `KB_MAX_DEPTH`. */
export function parentChoices(pages: readonly KbTreeItem[], selfId: number | null): KbTreeItem[] {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const banned = selfId === null ? new Set<number>() : descendantIds(pages, selfId);
  if (selfId !== null) banned.add(selfId);
  const height = selfId === null ? 1 : heightOf(pages, selfId);
  return pages.filter((p) => !banned.has(p.id) && depthOf(byId, p.id) + height <= KB_MAX_DEPTH);
}

/** Подпись страницы в списке родителей: отступ по глубине. */
function parentLabel(byId: Map<number, KbTreeItem>, p: KbTreeItem): string {
  return "  ".repeat(depthOf(byId, p.id) - 1) + p.title;
}

export function KbEditPage() {
  const params = useParams();
  const pid = Number(params.pid);
  const pageId = params.page === undefined ? null : Number(params.page);
  const [search] = useSearchParams();
  const tree = useQuery({ queryKey: qk.kbTree(pid), queryFn: () => getKbTree(pid) });
  const page = useQuery({
    queryKey: qk.kbPage(pid, pageId ?? 0),
    queryFn: () => getKbPage(pid, pageId as number),
    enabled: pageId !== null,
  });

  // шапка есть и при загрузке, и при ошибке
  const failed = tree.isError ? tree : pageId !== null && page.isError ? page : null;
  if (failed) {
    return (
      <Page header={<PageHeader object={page.data?.title} />}>
        <ErrorState error={failed.error} onRetry={() => void failed.refetch()} />
      </Page>
    );
  }
  if (!tree.data || (pageId !== null && !page.data)) {
    return (
      <Page header={<PageHeader object={page.data?.title} />}>
        <LoadingState />
      </Page>
    );
  }
  const parentParam = search.get("parent");
  const parent = parentParam !== null && /^\d+$/.test(parentParam) ? Number(parentParam) : null;
  return (
    <Form
      key={page.data ? `${page.data.id}` : "new"}
      pid={pid}
      existing={page.data}
      pages={tree.data.pages}
      initialParent={parent}
      initialTitle={search.get("title") ?? ""}
    />
  );
}

function Form({
  pid,
  existing,
  pages,
  initialParent,
  initialTitle = "",
}: {
  pid: number;
  existing?: KbPage;
  pages: KbTreeItem[];
  initialParent: number | null;
  initialTitle?: string;
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const choices = parentChoices(pages, existing?.id ?? null);
  const byId = new Map(pages.map((p) => [p.id, p]));
  const allowed = new Set(choices.map((p) => p.id));

  const [initial] = useState<Values>(() => {
    if (existing) {
      return {
        title: existing.title,
        kind: existing.kind,
        parent: existing.parent_id === null ? "" : String(existing.parent_id),
        position: String(existing.position),
        body: existing.body,
        note: "",
      };
    }
    return {
      title: initialTitle.slice(0, KB_TITLE_MAX),
      kind: "free",
      parent: initialParent !== null && allowed.has(initialParent) ? String(initialParent) : "",
      position: "",
      body: "",
      note: "",
    };
  });
  const [v, setV] = useState<Values>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const busyRef = useRef(false);
  const doneRef = useRef(false);
  const set = <K extends keyof Values>(k: K, val: Values[K]) => setV((s) => ({ ...s, [k]: val }));

  const dirty = (Object.keys(initial) as (keyof Values)[]).some((k) => v[k] !== initial[k]);
  const blocker = useBlocker(() => dirty && !doneRef.current);

  const titleError = submitted && !v.title.trim() ? t("Укажите заголовок") : undefined;
  const positionError = v.position.trim() !== "" && !/^\d+$/.test(v.position.trim()) ? t("Целое число от 0") : undefined;

  // Соседи по родителю — для кнопок «выше»/«ниже».
  const parentId = v.parent === "" ? null : Number(v.parent);
  const siblings = pages
    .filter((p) => p.parent_id === parentId && p.id !== existing?.id)
    .sort((a, b) => a.position - b.position || a.id - b.id);

  function build(): CreateKbPage | UpdateKbPage {
    if (!existing) {
      const body: CreateKbPage = { title: v.title.trim(), kind: v.kind, parent_id: parentId };
      if (v.body !== "") body.body = v.body;
      if (v.position.trim() !== "") body.position = Number(v.position);
      return body;
    }
    const patch: UpdateKbPage = { base_version: existing.version };
    if (v.title !== initial.title) patch.title = v.title.trim();
    if (v.kind !== initial.kind) patch.kind = v.kind;
    if (v.body !== initial.body) patch.body = v.body;
    if (v.parent !== initial.parent) patch.parent_id = parentId;
    if (v.position !== initial.position && v.position.trim() !== "") patch.position = Number(v.position);
    if (v.note.trim()) patch.note = v.note.trim();
    return patch;
  }

  async function save() {
    setSubmitted(true);
    if (busyRef.current || !v.title.trim() || positionError) return;
    if (existing && v.title === initial.title && v.kind === initial.kind && v.body === initial.body && v.parent === initial.parent && v.position === initial.position) {
      setError(new Error(t("Нечего сохранять: ничего не изменено")));
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setConflict(null);
    try {
      const saved = existing
        ? await updateKbPage(pid, existing.id, build() as UpdateKbPage)
        : await createKbPage(pid, build() as CreateKbPage);
      await Promise.all([
        qc.invalidateQueries({ queryKey: qk.kbTree(pid) }),
        qc.invalidateQueries({ queryKey: qk.kbPage(pid, saved.id) }),
        qc.invalidateQueries({ queryKey: qk.kbVersions(pid, saved.id) }),
      ]);
      notifyOk(existing ? t("Сохранено") : t("Страница создана"));
      doneRef.current = true;
      // busyRef остаётся поднятым: после успеха повторное сохранение не нужно (уходим со страницы)
      navigate(kbPageUrl(pid, saved.id));
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && existing) {
        let n: number | null = null;
        try {
          const cur = await qc.fetchQuery({ queryKey: qk.kbPage(pid, existing.id), queryFn: () => getKbPage(pid, existing.id), staleTime: 0 });
          n = cur.version;
        } catch {
          /* версию назвать не удалось — сообщение без номера */
        }
        setConflict(
          n === null
            ? t("Страницу уже изменили. Скопируйте свой текст и откройте страницу заново")
            : t("Страницу уже изменили (версия {n}). Скопируйте свой текст и откройте страницу заново", { n }),
        );
      } else {
        setError(e);
      }
    } finally {
      if (!doneRef.current) busyRef.current = false;
      setBusy(false);
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    void save();
  }

  useHotkey(
    "mod+enter",
    () => {
      void save();
    },
    { label: t("Отправить форму") },
  );

  const back = existing ? kbPageUrl(pid, existing.id) : kbUrl(pid);
  const bump = (d: number) => set("position", String(Math.max(0, (Number(v.position) || 0) + d)));
  const posNum = Number(v.position) || 0;

  return (
    <Page
      header={
        <PageHeader
          object={existing?.title}
          actions={
            <>
              <Kbd>{isMac() ? "⌘↵" : "Ctrl+↵"}</Kbd>
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => navigate(back)}>
                {t("Отмена")}
              </Button>
              <Button type="submit" form="kb-form" size="sm" disabled={busy} aria-busy={busy || undefined}>
                {existing ? t("Сохранить") : t("Создать")}
              </Button>
            </>
          }
        />
      }
    >
      <form id="kb-form" className="m-0 flex flex-col gap-4" onSubmit={onSubmit} noValidate>
        {conflict ? <Alert role="alert">{conflict}</Alert> : null}
        <InlineError error={error} />
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div className="flex min-w-0 flex-col gap-3">
            <TextField label={t("Заголовок")} required value={v.title} error={titleError} onChange={(e) => set("title", e.target.value)} />
            <Tabs defaultValue="text">
              <TabsList>
                <TabsTrigger value="text">{t("Текст")}</TabsTrigger>
                <TabsTrigger value="preview">{t("Просмотр")}</TabsTrigger>
              </TabsList>
              <TabsContent value="text">
                <LinkTextArea pid={pid} label={t("Текст (Markdown)")} className="min-h-[60vh]" rows={24} value={v.body} onValueChange={(b) => set("body", b)} />
              </TabsContent>
              <TabsContent value="preview">
                <div className="max-h-[75vh] min-h-[60vh] overflow-auto rounded-md border border-border p-3">
                  <KbMarkdown pid={pid} text={v.body} />
                </div>
              </TabsContent>
            </Tabs>
          </div>
          <div className="flex min-w-0 flex-col gap-3">
            <SelectField label={t("Вид", "topic")} options={KIND_OPTIONS} value={v.kind} onValueChange={(v) => set("kind", v as KbPageKind)} />
            <SelectField
              label={t("Родитель")}
              options={[
                { value: "", label: t("— корень —") },
                ...choices.map((p) => ({ value: String(p.id), label: parentLabel(byId, p) })),
              ]}
              hint={t("глубина дерева — до {n}", { n: KB_MAX_DEPTH })}
              value={v.parent}
              onValueChange={(v) => set("parent", v)}
            />
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1">
                <TextField
                  label={t("Порядок")}
                  inputMode="numeric"
                  hint={t("среди соседей: {n}", { n: siblings.length })}
                  error={positionError}
                  value={v.position}
                  onChange={(e) => set("position", e.target.value)}
                />
              </div>
              <Button type="button" variant="outline" size="sm" disabled={posNum <= 0} onClick={() => bump(-1)}>
                {t("выше")}
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={() => bump(1)}>
                {t("ниже")}
              </Button>
            </div>
            {existing ? <TextField label={t("Что изменено")}maxLength={200} value={v.note} onChange={(e) => set("note", e.target.value)} /> : null}
          </div>
        </div>
      </form>
      <ConfirmDialog
        open={blocker.state === "blocked"}
        title={t("Уйти без сохранения?")}
        text={t("Внесённые изменения будут потеряны.")}
        confirmLabel={t("Уйти")}
        danger
        onConfirm={() => blocker.proceed?.()}
        onClose={() => blocker.reset?.()}
      />
    </Page>
  );
}
