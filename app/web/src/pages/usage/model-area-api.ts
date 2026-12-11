import { ModelAreaReportSchema, ProjectRoutingViewSchema, RuleProposalSchema } from "@sheberhana/shared";
import type { ApplyRuleProposal, ModelAreaReport, ProjectRoutingView, RuleProposal } from "@sheberhana/shared";
import { list, request } from "../../api/client.ts";

export const getExamReport = (project: number): Promise<ModelAreaReport> =>
  request(ModelAreaReportSchema, "GET", `/api/projects/${project}/exam-report`);

export const getRuleProposals = (project: number): Promise<RuleProposal[]> =>
  request(list(RuleProposalSchema), "GET", `/api/projects/${project}/rule-proposals`);

export const applyRuleProposal = (project: number, body: ApplyRuleProposal): Promise<ProjectRoutingView> =>
  request(ProjectRoutingViewSchema, "POST", `/api/projects/${project}/rule-proposals/apply`, body);
