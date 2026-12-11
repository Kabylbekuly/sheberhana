import { ExamSeriesSchema } from "@sheberhana/shared";
import type { ExamSeries, StartExamSeries } from "@sheberhana/shared";
import { list, request } from "../../api/client.ts";

export const startExamSeries = (project: number, body: StartExamSeries): Promise<ExamSeries> =>
  request(ExamSeriesSchema, "POST", `/api/projects/${project}/exam-series`, body);

export const listExamSeries = (project: number): Promise<ExamSeries[]> =>
  request(list(ExamSeriesSchema), "GET", `/api/projects/${project}/exam-series`);

export const stopExamSeries = (id: number): Promise<ExamSeries> =>
  request(ExamSeriesSchema, "POST", `/api/exam-series/${id}/stop`);
