import {
  ComplexityEstimateSchema,
  FallbackChainSchema,
  FallbackViewSchema,
  ProjectRoutingViewSchema,
  RoutingSettingsSchema,
} from "@sheberhana/shared";
import type {
  ComplexityEstimate,
  ComplexityEstimateRequest,
  FallbackChain,
  FallbackView,
  ProjectFallback,
  ProjectRouting,
  ProjectRoutingView,
  RoutingSettings,
} from "@sheberhana/shared";
import { P, request } from "./client.ts";

// --- сложность задач и выбор модели

export const getRouting = (): Promise<RoutingSettings> => request(RoutingSettingsSchema, "GET", "/api/routing");
export const updateRouting = (body: RoutingSettings): Promise<RoutingSettings> =>
  request(RoutingSettingsSchema, "PUT", "/api/routing", body);
export const getProjectRouting = (pid: number): Promise<ProjectRoutingView> =>
  request(ProjectRoutingViewSchema, "GET", `${P(pid)}/routing`);
export const updateProjectRouting = (pid: number, body: ProjectRouting): Promise<ProjectRoutingView> =>
  request(ProjectRoutingViewSchema, "PUT", `${P(pid)}/routing`, body);
export const estimateComplexity = (body: ComplexityEstimateRequest): Promise<ComplexityEstimate> =>
  request(ComplexityEstimateSchema, "POST", "/api/routing/estimate", body);

// --- запасная цепочка движков (общая и проекта)

export const getFallback = (): Promise<FallbackChain> => request(FallbackChainSchema, "GET", "/api/fallback");
export const updateFallback = (body: FallbackChain): Promise<FallbackChain> =>
  request(FallbackChainSchema, "PUT", "/api/fallback", body);
export const getProjectFallback = (pid: number): Promise<FallbackView> =>
  request(FallbackViewSchema, "GET", `${P(pid)}/fallback`);
export const updateProjectFallback = (pid: number, body: ProjectFallback): Promise<FallbackView> =>
  request(FallbackViewSchema, "PUT", `${P(pid)}/fallback`, body);

export const routingKeys = {
  routing: () => ["routing"] as const,
  fallback: () => ["routing", "fallback"] as const,
  projectFallback: (pid: number) => ["routing", "fallback", pid] as const,
  projectRouting: (pid: number) => ["routing", pid] as const,
  complexityEstimate: (body: ComplexityEstimateRequest) => ["routing", "estimate", body] as const,
};
