import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CreateDecisionSchema,
  DecisionSchema,
  SupersedeDecisionSchema,
  UpdateDecisionSchema,
  decisionLabel,
} from "../src/index.ts";

test("decisionLabel: ADR-N", () => {
  assert.equal(decisionLabel({ num: 7 }), "ADR-7");
});

test("CreateDecisionSchema: заголовок обязателен; статус, источник и автора клиент не задаёт", () => {
  assert.equal(CreateDecisionSchema.safeParse({ title: " " }).success, false);
  const ok = CreateDecisionSchema.parse({ title: " Храним в SQLite ", scope: ["app/server/"] });
  assert.equal(ok.title, "Храним в SQLite");
  assert.deepEqual(ok.scope, ["app/server/"]);
  // status/source_kind/source_ref/author из тела отбрасываются
  const forged = CreateDecisionSchema.parse({ title: "X", status: "accepted", source_kind: "plan", source_ref: "plan:1#abc", author: "owner" });
  assert.deepEqual(Object.keys(forged), ["title"]);
});

test("UpdateDecisionSchema: пустая правка — ошибка", () => {
  assert.equal(UpdateDecisionSchema.safeParse({}).success, false);
  assert.equal(UpdateDecisionSchema.safeParse({ decision: "так" }).success, true);
});

test("SupersedeDecisionSchema: by — положительный номер", () => {
  assert.equal(SupersedeDecisionSchema.safeParse({ by: 0 }).success, false);
  assert.deepEqual(SupersedeDecisionSchema.parse({ by: 3 }), { by: 3 });
});

test("DecisionSchema: полная запись", () => {
  const d = DecisionSchema.parse({
    id: 1,
    project_id: 1,
    num: 1,
    title: "t",
    status: "accepted",
    context: "",
    decision: "",
    alternatives: "",
    consequences: "",
    scope: [],
    source_kind: "question",
    source_ref: "SPR-1-A-X#5",
    superseded_by: null,
    author: "owner",
    created: "2026-11-30 10:00:00",
    decided: null,
  });
  assert.equal(d.status, "accepted");
});
