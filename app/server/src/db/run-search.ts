import type { DatabaseSync } from "node:sqlite";
import { RunSearchHitSchema } from "@sheberhana/shared";
import type { RunSearchHit, RunSearchKind } from "@sheberhana/shared";
import { withTx } from "./tx.ts";

export interface RunDoc {
  projectId: number;
  kind: RunSearchKind;
  /** Номер запуска или ID задачи. */
  ref: string;
  taskId: string | null;
  title: string;
  status: string;
  files: string[];
  body: string;
  outcome: string;
  at: string;
  sourceMtime: number;
}

/** Запись или замена документа по (project, kind, ref): строка и FTS — в одной транзакции. */
export function upsertRunDoc(db: DatabaseSync, doc: RunDoc): void {
  withTx(db, () => {
    const filesJson = JSON.stringify(doc.files);
    const row = db
      .prepare("SELECT id FROM run_docs WHERE project_id = ? AND kind = ? AND ref = ?")
      .get(doc.projectId, doc.kind, doc.ref) as { id: number } | undefined;
    let id: number;
    if (row) {
      id = row.id;
      db.prepare(
        "UPDATE run_docs SET task_id = ?, title = ?, status = ?, files = ?, outcome = ?, at = ?, source_mtime = ? WHERE id = ?",
      ).run(doc.taskId, doc.title, doc.status, filesJson, doc.outcome, doc.at, doc.sourceMtime, id);
      db.prepare("DELETE FROM run_docs_fts WHERE rowid = ?").run(id);
    } else {
      const r = db
        .prepare(
          "INSERT INTO run_docs (project_id, kind, ref, task_id, title, status, files, outcome, at, source_mtime) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(doc.projectId, doc.kind, doc.ref, doc.taskId, doc.title, doc.status, filesJson, doc.outcome, doc.at, doc.sourceMtime);
      id = Number(r.lastInsertRowid);
    }
    db.prepare("INSERT INTO run_docs_fts (rowid, title, body, files, outcome) VALUES (?, ?, ?, ?, ?)").run(
      id,
      doc.title,
      doc.body,
      doc.files.join(" "),
      doc.outcome,
    );
  });
}

export function deleteProjectDocs(db: DatabaseSync, projectId: number): void {
  withTx(db, () => {
    db.prepare("DELETE FROM run_docs_fts WHERE rowid IN (SELECT id FROM run_docs WHERE project_id = ?)").run(projectId);
    db.prepare("DELETE FROM run_docs WHERE project_id = ?").run(projectId);
  });
}

export function hasRunDoc(db: DatabaseSync, projectId: number, kind: RunSearchKind, ref: string): boolean {
  return (
    db.prepare("SELECT 1 FROM run_docs WHERE project_id = ? AND kind = ? AND ref = ?").get(projectId, kind, ref) !==
    undefined
  );
}

export function indexStats(db: DatabaseSync, projectId: number): { indexed: number } {
  const r = db.prepare("SELECT COUNT(*) AS n FROM run_docs WHERE project_id = ?").get(projectId) as { n: number };
  return { indexed: r.n };
}

/** Слова запроса в кавычках через AND; всё, что не буква/цифра, отбрасывается. */
export function buildMatch(q: string): string {
  const words = q.match(/[\p{L}\p{N}_]+/gu) ?? [];
  return words.map((w) => `"${w}"`).join(" AND ");
}

interface HitRow {
  kind: RunSearchKind;
  ref: string;
  task_id: string | null;
  title: string;
  status: string;
  files: string;
  outcome: string;
  at: string;
  snip: string;
}

export function searchRunDocs(
  db: DatabaseSync,
  projectId: number,
  opts: { q: string; limit: number; kind?: RunSearchKind },
): { hits: RunSearchHit[]; total: number } {
  const match = buildMatch(opts.q);
  if (match === "") return { hits: [], total: 0 };
  const kindSql = opts.kind ? "AND d.kind = ?" : "";
  const kindArgs = opts.kind ? [opts.kind] : [];
  const total = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM run_docs_fts JOIN run_docs d ON d.id = run_docs_fts.rowid
         WHERE run_docs_fts MATCH ? AND d.project_id = ? ${kindSql}`,
      )
      .get(match, projectId, ...kindArgs) as { n: number }
  ).n;
  const rows = db
    .prepare(
      `SELECT d.kind, d.ref, d.task_id, d.title, d.status, d.files, d.outcome, d.at,
              snippet(run_docs_fts, -1, '', '', '…', 16) AS snip
       FROM run_docs_fts JOIN run_docs d ON d.id = run_docs_fts.rowid
       WHERE run_docs_fts MATCH ? AND d.project_id = ? ${kindSql}
       ORDER BY bm25(run_docs_fts), d.id
       LIMIT ?`,
    )
    .all(match, projectId, ...kindArgs, opts.limit) as unknown as HitRow[];
  const hits = rows.map((r) =>
    RunSearchHitSchema.parse({
      kind: r.kind,
      taskId: r.task_id,
      runId: r.kind === "run" && /^\d+$/.test(r.ref) ? Number(r.ref) : null,
      title: r.title,
      status: r.status,
      files: (JSON.parse(r.files) as string[]).slice(0, 10),
      snippet: r.snip,
      outcome: r.outcome,
      at: r.at,
    }),
  );
  return { hits, total };
}
