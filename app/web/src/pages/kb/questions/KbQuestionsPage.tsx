import { useEffect, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import { Link, useLocation, useParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { KbQuestion, KbQuestionStatus } from "@sheberhana/shared";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  EmptyState,
  ErrorState,
  LoadingState,
  Page,
  PageHeader,
  errorText,
  notifyError,
  notifyOk,
} from "@/components/app";
import { t, tNodes } from "@/i18n";
import { answerKbQuestion, createKbQuestion, getKbTree, listKbQuestions, qk } from "../../../api.ts";
import { ago } from "../../../format.ts";
import { planUrl } from "../../plans/labels.tsx";
import { kbPageUrl } from "../labels.tsx";

type Filter = "open" | "answered" | "all";

const FILTERS: { value: Filter; label: string }[] = [
  { value: "open", label: t("Открытые") },
  { value: "answered", label: t("Отвеченные") },
  { value: "all", label: t("Все") },
];

function asker(name: string): string {
  return name === "owner" ? t("владелец") : name;
}

function QuestionItem({
  q,
  pid,
  pageTitle,
  focusAnswer,
}: {
  q: KbQuestion;
  pid: number;
  pageTitle: string | undefined;
  focusAnswer: boolean;
}) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(q.answer);
  const area = useRef<HTMLTextAreaElement>(null);
  const showForm = q.status === "open" || editing;

  useEffect(() => {
    if (focusAnswer) area.current?.focus();
  }, [focusAnswer, showForm]);

  const answer = useMutation({
    mutationFn: (value: string) => answerKbQuestion(pid, q.id, { answer: value }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: qk.kb(pid) });
      notifyOk(t("Ответ сохранён"));
      setEditing(false);
    },
    onError: (e) => notifyError(t("Не удалось ответить"), errorText(e) ?? undefined),
  });

  const submit = () => {
    const value = text.trim();
    if (!value) return;
    answer.mutate(value);
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <li
      id={`q-${q.id}`}
      data-question={q.id}
      data-status={q.status}
      className="flex flex-col gap-2 rounded-md border border-border p-4"
    >
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant={q.status === "open" ? "default" : "secondary"}>
          {q.status === "open" ? t("открыт") : t("отвечен")}
        </Badge>
        <span>
          {tNodes("спросил {who} · {time}", {
            who: asker(q.asked_by),
            time: <time key="time" title={q.created}>{ago(q.created)}</time>,
          })}
        </span>
        {q.page_id !== null ? (
          <span>
            {tNodes("к странице «{page}»", {
              page: (
                <Link key="page" to={kbPageUrl(pid, q.page_id)} className="underline">
                  {pageTitle ?? `№${q.page_id}`}
                </Link>
              ),
            })}
          </span>
        ) : null}
        {q.plan_id !== null ? (
          <span>
            {tNodes("из плана {plan}", {
              plan: (
                <Link key="plan" to={planUrl(pid, q.plan_id)} className="underline">
                  №{q.plan_id}
                </Link>
              ),
            })}
          </span>
        ) : null}
      </div>
      <p className="m-0 whitespace-pre-wrap text-sm">{q.text}</p>
      {q.status === "answered" && !editing ? (
        <div className="flex flex-col gap-1 border-l-2 border-border pl-3">
          <p className="m-0 whitespace-pre-wrap text-sm">{q.answer}</p>
          <span className="text-xs text-muted-foreground">
            {q.answered
              ? tNodes("ответил {who} · {time}", {
                  who: q.answered_by ? asker(q.answered_by) : "—",
                  time: <time key="time" title={q.answered}>{ago(q.answered)}</time>,
                })
              : t("ответил {who}", { who: q.answered_by ? asker(q.answered_by) : "—" })}
          </span>
          <div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setText(q.answer);
                setEditing(true);
              }}
            >
              {t("Изменить ответ")}
            </Button>
          </div>
        </div>
      ) : null}
      {showForm ? (
        <div className="flex flex-col gap-2">
          <Textarea
            ref={area}
            aria-label={t("Ответ на вопрос {id}", { id: q.id })}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKey}
            placeholder={t("Ответ (Ctrl/Cmd+Enter — отправить)")}
            rows={3}
          />
          <div className="flex gap-2">
            <Button type="button" size="sm" onClick={submit} disabled={answer.isPending || !text.trim()}>
              {t("Ответить")}
            </Button>
            {editing ? (
              <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
                {t("Отмена")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </li>
  );
}

function NewQuestion({ pid, pages }: { pid: number; pages: { id: number; title: string }[] }) {
  const qc = useQueryClient();
  const [text, setText] = useState("");
  const [pageId, setPageId] = useState("");
  const create = useMutation({
    mutationFn: () => createKbQuestion(pid, { text: text.trim(), ...(pageId ? { page_id: Number(pageId) } : {}) }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: qk.kb(pid) });
      notifyOk(t("Вопрос добавлен"));
      setText("");
      setPageId("");
    },
    onError: (e) => notifyError(t("Не удалось задать вопрос"), errorText(e) ?? undefined),
  });
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    create.mutate();
  };
  return (
    <form
      onSubmit={onSubmit}
      aria-label={t("Новый вопрос")}
      className="mb-6 flex flex-col gap-2 rounded-md border border-border p-4"
    >
      <Textarea
        aria-label={t("Текст вопроса")}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={t("Вопрос или заметка себе и агентам")}
        rows={2}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Select
          aria-label={t("Страница")}
          value={pageId}
          onValueChange={setPageId}
          options={[{ value: "", label: t("Без страницы") }, ...pages.map((p) => ({ value: String(p.id), label: p.title }))]}
        />
        <Button type="submit" size="sm" disabled={create.isPending || !text.trim()}>
          {t("Задать вопрос")}
        </Button>
      </div>
    </form>
  );
}

export function KbQuestionsPage() {
  const pid = Number(useParams().pid);
  const { hash } = useLocation();
  const [filter, setFilter] = useState<Filter>("open");
  const status: KbQuestionStatus | undefined = filter === "all" ? undefined : filter;
  const questions = useQuery({
    queryKey: [...qk.kbQuestions(pid), filter],
    queryFn: () => listKbQuestions(pid, status),
  });
  const tree = useQuery({ queryKey: qk.kbTree(pid), queryFn: () => getKbTree(pid) });

  const anchor = /^#q-(\d+)$/.exec(hash)?.[1];
  const anchorId = anchor ? Number(anchor) : null;
  const loaded = questions.data !== undefined;
  useEffect(() => {
    if (anchorId === null || !loaded) return;
    document.getElementById(`q-${anchorId}`)?.scrollIntoView?.({ block: "center" });
  }, [anchorId, loaded]);

  const pages = (tree.data?.pages ?? []).map((p) => ({ id: p.id, title: p.title }));
  const titles = new Map(pages.map((p) => [p.id, p.title]));

  return (
    <Page header={<PageHeader />}>
      <NewQuestion pid={pid} pages={pages} />
      <ToggleGroup
        type="single"
        variant="outline"
        value={filter}
        onValueChange={(v) => {
          if (v) setFilter(v as Filter);
        }}
        aria-label={t("Фильтр вопросов")}
        className="mb-4"
      >
        {FILTERS.map((f) => (
          <ToggleGroupItem key={f.value} value={f.value}>
            {f.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      {questions.isError ? (
        <ErrorState error={questions.error} />
      ) : !questions.data ? (
        <LoadingState />
      ) : questions.data.length === 0 ? (
        <EmptyState title={t("Вопросов нет")} description={t("В этом списке пока пусто.")} />
      ) : (
        <ul aria-label={t("Вопросы")} className="m-0 flex list-none flex-col gap-3 p-0">
          {questions.data.map((q) => (
            <QuestionItem
              key={q.id}
              q={q}
              pid={pid}
              pageTitle={q.page_id === null ? undefined : titles.get(q.page_id)}
              focusAnswer={q.id === anchorId}
            />
          ))}
        </ul>
      )}
    </Page>
  );
}
