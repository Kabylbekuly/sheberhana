import { expect, test } from "vitest";
import { orchestra, orchestraDetail, orchestraMessage, orchestraRole } from "../../../test/fixtures.ts";
import { messageQuorumVerdict, parseQuorumVerdict, quorumOf } from "./quorum.ts";

const ROLES = [
  orchestraRole({ id: 21, key: "analyst", title: "Аналитик", phase: "need" }),
  orchestraRole({ id: 22, key: "ux", title: "Дизайнер", phase: "need" }),
  orchestraRole({ id: 23, key: "backend", title: "Бэкенд-разработчик", phase: "build" }),
];

test("parseQuorumVerdict: только отдельный ACK и OBJECTION с известным разделом", () => {
  expect(parseQuorumVerdict(" ACK \n")).toEqual({ kind: "ACK" });
  expect(parseQuorumVerdict("OBJECTION: contract: POST /api/login")).toEqual({
    kind: "OBJECTION",
    section: "contract",
    text: "POST /api/login",
  });
  expect(parseQuorumVerdict("OBJECTION: ТЗ: Добавить поиск")).toEqual({
    kind: "OBJECTION",
    section: "spec",
    text: "Добавить поиск",
  });
  expect(parseQuorumVerdict("OBJECTION: задачи: Разбить миграцию")).toEqual({
    kind: "OBJECTION",
    section: "tasks",
    text: "Разбить миграцию",
  });
  for (const text of ["ACK, но есть вопрос", "не ACK", "OBJECTION: contract:", "OBJECTION: unknown: x"]) {
    expect(parseQuorumVerdict(text)).toBeNull();
  }
});

test("messageQuorumVerdict: только сообщения ролей (не владелец, не система, не decision)", () => {
  expect(messageQuorumVerdict(orchestraMessage({ author: "analyst", kind: "message", text: "ACK" }))).toEqual({
    kind: "ACK",
  });
  expect(messageQuorumVerdict(orchestraMessage({ author: "owner", kind: "message", text: "ACK" }))).toBeNull();
  expect(messageQuorumVerdict(orchestraMessage({ author: "orchestrator", kind: "system", text: "ACK" }))).toBeNull();
  expect(messageQuorumVerdict(orchestraMessage({ author: "analyst", kind: "decision", text: "ACK" }))).toBeNull();
});

test("quorumOf: ACK в чистом раунде сохраняется; OBJECTION в том же раунде сбрасывает ACK соседа", () => {
  const clean = quorumOf(
    orchestraDetail({
      roles: ROLES,
      stage: "need",
      messages: [
        orchestraMessage({ id: 1, author: "analyst", text: "ACK", round: 1 }),
      ],
    }),
  );
  expect(clean.phase).toBe("need");
  expect(clean.byRole.analyst).toEqual({ status: "ACK" });
  expect(clean.byRole.ux).toEqual({ status: "pending" });
  expect(clean.ackCount).toBe(1);
  expect(clean.activeRoles.map((r) => r.key)).toEqual(["analyst", "ux"]);

  const objected = quorumOf(
    orchestraDetail({
      roles: ROLES,
      stage: "need",
      messages: [
        orchestraMessage({ id: 1, author: "analyst", text: "ACK", round: 1 }),
        orchestraMessage({ id: 2, author: "ux", text: "OBJECTION: spec: Нужен поиск по ленте", round: 1 }),
      ],
    }),
  );
  expect(objected.byRole.analyst).toEqual({ status: "pending" });
  expect(objected.byRole.ux).toEqual({ status: "OBJECTION", section: "spec", text: "Нужен поиск по ленте" });
  expect(objected.ackCount).toBe(0);
  expect(objected.objectionCount).toBe(1);

  const resolved = quorumOf(
    orchestraDetail({
      roles: ROLES,
      stage: "need",
      messages: [
        orchestraMessage({ id: 1, author: "analyst", text: "ACK", round: 1 }),
        orchestraMessage({ id: 2, author: "ux", text: "OBJECTION: spec: Нужен поиск по ленте", round: 1 }),
        orchestraMessage({ id: 3, author: "analyst", text: "ACK", round: 2 }),
        orchestraMessage({ id: 4, author: "ux", text: "ACK", round: 2 }),
      ],
    }),
  );
  expect(resolved.byRole.analyst).toEqual({ status: "ACK" });
  expect(resolved.byRole.ux).toEqual({ status: "ACK" });
  expect(resolved.ackCount).toBe(2);
  expect(resolved.objectionCount).toBe(0);
});

test("quorumOf: переход фазы «Заходят:» и чат идеи сбрасывают кворум", () => {
  const buildPhase = quorumOf(
    orchestraDetail({
      roles: ROLES,
      stage: "build",
      messages: [
        orchestraMessage({ id: 1, author: "analyst", text: "ACK", round: 1 }),
        orchestraMessage({ id: 2, author: "ux", text: "ACK", round: 1 }),
        orchestraMessage({ id: 3, author: "orchestrator", kind: "system", text: "Заходят: Бэкенд-разработчик", round: 1 }),
        orchestraMessage({ id: 4, author: "backend", text: "OBJECTION: contract: GET /api/feed", round: 2 }),
      ],
    }),
  );
  expect(buildPhase.phase).toBe("build");
  expect(buildPhase.byRole.analyst).toEqual({ status: "pending" });
  expect(buildPhase.byRole.backend).toEqual({ status: "OBJECTION", section: "contract", text: "GET /api/feed" });
  expect(buildPhase.activeRoles.map((r) => r.key)).toEqual(["backend"]);

  const idea = quorumOf(
    orchestraDetail({
      orchestra: orchestra({ kind: "idea" }),
      roles: ROLES,
      messages: [orchestraMessage({ id: 1, author: "analyst", text: "ACK", round: 1 })],
    }),
  );
  expect(idea.byRole.analyst).toEqual({ status: "pending" });
  expect(idea.activeRoles).toEqual([]);
});
