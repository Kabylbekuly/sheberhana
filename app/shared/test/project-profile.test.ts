import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CreateProjectSchema,
  ProjectLinkSchema,
  ProjectReadinessSchema,
  ProjectSchema,
  UpdateProjectSchema,
  projectProfile,
  projectReadiness,
} from "../src/index.ts";

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.ok(schema.safeParse(v).success, JSON.stringify(v));
const bad = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.ok(!schema.safeParse(v).success, JSON.stringify(v));

const old = {
  id: 1,
  name: "p",
  path: "/r",
  main_branch: "main",
  check: "",
  setup: "",
  conflict_zones: [],
  commands: [],
  review: false,
  auto_merge: false,
  created: "2026-11-26 10:00",
};

test("ProjectSchema: проект без паспорта читается, разбор его не меняет; projectProfile подставляет умолчания", () => {
  const parsed = ProjectSchema.parse(old);
  assert.deepEqual(parsed, old);
  const p = projectProfile(parsed);
  assert.equal(p.description, "");
  assert.deepEqual(p.stack, []);
  assert.equal(p.goal, "");
  assert.equal(p.rules, "");
  assert.deepEqual(p.links, []);
  assert.equal(p.max_runners, 5);
  assert.equal(p.default_budget_usd, undefined);
  const c = CreateProjectSchema.parse({ name: "p", path: "/p" });
  assert.equal(c.max_runners, 5);
  assert.deepEqual(c.stack, []);
  assert.deepEqual(c.links, []);
  assert.equal(c.description, "");
  // заполненный паспорт проходит ProjectSchema; неверные значения — нет
  const full = { ...old, description: "d", stack: ["TS"], goal: "g", rules: "r", links: [{ label: "a", url: "https://a.b" }], max_runners: 3, default_budget_usd: 1 };
  ok(ProjectSchema, full);
  assert.deepEqual(projectProfile(full).default_budget_usd, 1);
  bad(ProjectSchema, { ...old, max_runners: 11 });
  bad(ProjectSchema, { ...old, links: [{ label: "x", url: "javascript:alert(1)" }] });
});

test("ссылки: только http и https", () => {
  ok(ProjectLinkSchema, { label: "x", url: "https://example.com" });
  ok(ProjectLinkSchema, { label: "x", url: "HTTP://example.com/a?b=1" });
  bad(ProjectLinkSchema, { label: "x", url: "javascript:alert(1)" });
  bad(ProjectLinkSchema, { label: "x", url: "ftp://example.com" });
  bad(ProjectLinkSchema, { label: "x", url: "https://" });
  bad(ProjectLinkSchema, { label: "x", url: "https://a b" });
  bad(ProjectLinkSchema, { label: "", url: "https://example.com" });
  bad(UpdateProjectSchema, { links: [{ label: "x", url: "javascript:alert(1)" }] });
  bad(UpdateProjectSchema, { links: Array.from({ length: 11 }, () => ({ label: "a", url: "https://a.b" })) });
  ok(UpdateProjectSchema, { links: Array.from({ length: 10 }, () => ({ label: "a", url: "https://a.b" })) });
});

test("max_runners 1–10, потолок положительный, длины полей", () => {
  for (const n of [0, 11, 1.5, -1]) {
    bad(UpdateProjectSchema, { max_runners: n });
    bad(CreateProjectSchema, { name: "p", path: "/p", max_runners: n });
  }
  for (const n of [1, 8, 10]) ok(UpdateProjectSchema, { max_runners: n });
  bad(UpdateProjectSchema, { default_budget_usd: 0 });
  ok(UpdateProjectSchema, { default_budget_usd: 0.5 });
  ok(UpdateProjectSchema, { default_budget_usd: null });
  bad(CreateProjectSchema, { name: "p", path: "/p", default_budget_usd: null });
  ok(UpdateProjectSchema, { description: "x".repeat(2000), goal: "x".repeat(1000), rules: "x".repeat(4000) });
  bad(UpdateProjectSchema, { description: "x".repeat(2001) });
  bad(UpdateProjectSchema, { goal: "x".repeat(1001) });
  bad(UpdateProjectSchema, { rules: "x".repeat(4001) });
  ok(UpdateProjectSchema, { stack: Array.from({ length: 20 }, (_, i) => `s${i}`) });
  bad(UpdateProjectSchema, { stack: Array.from({ length: 21 }, (_, i) => `s${i}`) });
});

test("projectReadiness: без описания и без агентов — эти пункты не выполнены", () => {
  const r = projectReadiness({ ...old, check: "npm test", goal: "g", rules: "r" }, { kb_pages: 3, agents: 0 });
  ok(ProjectReadinessSchema, r);
  const done = Object.fromEntries(r.items.map((i) => [i.key, i.done]));
  assert.deepEqual(done, { description: false, goal: true, check: true, rules: true, kb: true, agents: false });
  assert.equal(r.done, 4);
  assert.equal(r.total, 6);
  for (const i of r.items) assert.ok(i.label.length > 0);
});

test("projectReadiness: пробелы — не заполнено; всё задано — всё выполнено", () => {
  const empty = projectReadiness({ check: " ", description: "  ", goal: "\n", rules: "" }, { kb_pages: 0, agents: 0 });
  assert.equal(empty.done, 0);
  const full = projectReadiness({ check: "c", description: "d", goal: "g", rules: "r" }, { kb_pages: 1, agents: 1 });
  assert.equal(full.done, full.total);
});

test("agent_pick и area_roles: необязательны, режим из трёх, область и ключ роли по формату", () => {
  ok(ProjectSchema, { ...old, agent_pick: "rotate", area_roles: { WEB: "frontend", ENGINES_2: "backend" } });
  for (const m of ["off", "role", "rotate"]) ok(UpdateProjectSchema, { agent_pick: m });
  bad(UpdateProjectSchema, { agent_pick: "auto" });
  ok(UpdateProjectSchema, { area_roles: null });
  ok(UpdateProjectSchema, { area_roles: {} });
  bad(UpdateProjectSchema, { area_roles: { web: "frontend" } });
  bad(UpdateProjectSchema, { area_roles: { "1WEB": "frontend" } });
  bad(UpdateProjectSchema, { area_roles: { WEB: "Front end" } });
  bad(UpdateProjectSchema, { area_roles: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`A${i}`, "backend"])) });
  ok(UpdateProjectSchema, { area_roles: Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`A${i}`, "backend"])) });
  // в схеме создания полей нет: новый проект получает умолчания сервиса
  assert.equal("agent_pick" in CreateProjectSchema.parse({ name: "p", path: "/p" }), false);
});
