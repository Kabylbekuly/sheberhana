import { expect, test } from "vitest";
import { topicNumOf } from "./CaseActions.tsx";
import { authorInfo, caseActions, mentionAt, messageText, parseVerdict, suggestRoles } from "./labels.ts";

test("действия обращения по статусу — как в rooms/case.ts", () => {
  expect(caseActions({ kind: "case", status: "signal" })).toEqual(["take"]);
  expect(caseActions({ kind: "case", status: "triage" })).toEqual(["task", "duplicate", "not_a_bug", "need_info"]);
  expect(caseActions({ kind: "case", status: "fixing" })).toEqual(["task"]);
  expect(caseActions({ kind: "case", status: "retest" })).toEqual(["retest_ok", "retest_fail"]);
  expect(caseActions({ kind: "case", status: "closed" })).toEqual(["reopen"]);
  expect(caseActions({ kind: "case", status: "waiting" })).toEqual([]);
  expect(caseActions({ kind: "discussion", status: "open" })).toEqual([]);
});

test("предложение агента: разбор первой строки, причина — вторая; не action — не предложение", () => {
  const text = "предложение разбора: duplicate BUG-3\nПредлагаю закрыть как дубликат\nСамо не применится.";
  expect(parseVerdict({ kind: "action", text })).toEqual({ verdict: "duplicate", of: 3, reason: "Предлагаю закрыть как дубликат" });
  expect(parseVerdict({ kind: "action", text: "предложение разбора: not_a_bug" })).toEqual({ verdict: "not_a_bug", reason: "по предложению агента" });
  expect(parseVerdict({ kind: "message", text })).toBeNull();
  expect(parseVerdict({ kind: "action", text: "создаю задачу: X" })).toBeNull();
  expect(messageText({ kind: "action", text })).toBe("Предлагаю закрыть как дубликат\nСамо не применится.");
});

test("номер темы из ввода «Дубликат…»", () => {
  expect(topicNumOf("BUG-12")).toBe(12);
  expect(topicNumOf(" t-3 ")).toBe(3);
  expect(topicNumOf("#7")).toBe(7);
  expect(topicNumOf("7")).toBe(7);
  expect(topicNumOf("0")).toBeNull();
  expect(topicNumOf("баг")).toBeNull();
});

test("подсказка @роль: слово под курсором, роли участников без владельца", () => {
  expect(mentionAt("привет @ана", 11)).toEqual({ start: 7, query: "ана" });
  expect(mentionAt("a@b", 3)).toBeNull();
  expect(mentionAt("@", 1)).toEqual({ start: 0, query: "" });
  const members = [
    { id: 1, room_id: 1, kind: "human" as const, agent_id: null, name: "owner", role: "owner" as const, on_duty: false, agent_name: null },
    { id: 2, room_id: 1, kind: "agent" as const, agent_id: 5, name: "", role: "analyst" as const, on_duty: true, agent_name: "ann" },
    { id: 3, room_id: 1, kind: "agent" as const, agent_id: 6, name: "", role: "techlead" as const, on_duty: true, agent_name: "tom" },
  ];
  expect(suggestRoles("", members)).toEqual(["analyst", "techlead"]);
  expect(suggestRoles("тех", members)).toEqual(["techlead"]);
  expect(authorInfo({ author: "agent:6", author_role: "techlead" }, members, [])).toEqual({ name: "tom", sub: "техлид", agent: true });
  expect(authorInfo({ author: "system", author_role: null }, members, []).name).toBe("Система");
});
