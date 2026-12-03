import {
  DocChooseResultSchema,
  DocEntrySchema,
  DocMarginSchema,
  DocSuggestResultSchema,
  KbPageSchema,
  WorkDocListItemSchema,
  WorkDocSchema,
} from "@sheberhana/shared";
import type {
  CreateWorkDoc,
  DocChooseRequest,
  DocChooseResult,
  DocEntry,
  DocMargin,
  KbPage,
  DocSuggestRequest,
  DocSuggestResult,
  SaveWorkDoc,
  WorkDoc,
  WorkDocListItem,
} from "@sheberhana/shared";
import { P, list, request } from "./client.ts";

// --- рабочие документы (SPR-54-EPIC-WORK_DOC)

const DOCS = (pid: number) => `${P(pid)}/docs`;
const DOC = (pid: number, id: number) => `${DOCS(pid)}/${id}`;

export const listWorkDocs = (pid: number): Promise<WorkDocListItem[]> =>
  request(list(WorkDocListItemSchema), "GET", DOCS(pid));

export const createWorkDoc = (pid: number, body: CreateWorkDoc): Promise<WorkDoc> =>
  request(WorkDocSchema, "POST", DOCS(pid), body);

export const getWorkDoc = (pid: number, id: number): Promise<WorkDoc> =>
  request(WorkDocSchema, "GET", DOC(pid, id));

export const saveWorkDoc = (pid: number, id: number, body: SaveWorkDoc): Promise<WorkDoc> =>
  request(WorkDocSchema, "PUT", DOC(pid, id), body);

export const getDocMargin = (pid: number, id: number): Promise<DocMargin> =>
  request(DocMarginSchema, "GET", `${DOC(pid, id)}/margin`);

export const suggestDoc = (pid: number, id: number, body: DocSuggestRequest): Promise<DocSuggestResult> =>
  request(DocSuggestResultSchema, "POST", `${DOC(pid, id)}/suggest`, body);

export const chooseDocVariant = (pid: number, id: number, body: DocChooseRequest): Promise<DocChooseResult> =>
  request(DocChooseResultSchema, "POST", `${DOC(pid, id)}/choose`, body);

/** «Документы» одним списком: рабочие документы и страницы БЗ (SPR-61). */
export const listDocEntries = (pid: number): Promise<DocEntry[]> =>
  request(list(DocEntrySchema), "GET", `${DOCS(pid)}/entries`);

/** Документ — в корзину БЗ (только владелец). */
export const deleteWorkDoc = (pid: number, id: number): Promise<KbPage> =>
  request(KbPageSchema, "DELETE", DOC(pid, id));

export const workDocsKeys = {
  // начало ["kb", pid] — событие kb.changed сбрасывает список само
  docEntries: (pid: number) => ["kb", pid, "doc-entries"] as const,
  workDocs: (pid: number) => ["docs", pid] as const,
  workDoc: (pid: number, id: number) => ["docs", pid, id] as const,
  docMargin: (pid: number, id: number) => ["docs", pid, id, "margin"] as const,
};
