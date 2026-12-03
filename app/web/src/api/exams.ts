import { ExamSchema } from "@sheberhana/shared";
import type { Exam, StartExam } from "@sheberhana/shared";
import { P, list, request } from "./client.ts";

// --- экзамены моделей на своих задачах

export const listExams = (pid: number): Promise<Exam[]> => request(list(ExamSchema), "GET", `${P(pid)}/exams`);
export const getExam = (id: number): Promise<Exam> => request(ExamSchema, "GET", `/api/exams/${id}`);
export const startExam = (pid: number, body: StartExam): Promise<Exam> =>
  request(ExamSchema, "POST", `${P(pid)}/exams`, body);
export const stopExam = (id: number): Promise<Exam> => request(ExamSchema, "POST", `/api/exams/${id}/stop`);

export const examsKeys = {
  /** Все ключи экзаменов начинаются с `exams` — после запуска и остановки сбрасываются целиком. */
  exams: (pid: number) => ["exams", "project", pid] as const,
  exam: (id: number) => ["exams", "one", id] as const,
};
