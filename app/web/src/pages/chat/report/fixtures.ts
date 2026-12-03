import type { RoomMetrics, RoomTopic } from "@sheberhana/shared";

// Данные тестов отчёта чата и блока на обзоре проекта.

const D0 = { count: 0, median_s: null, p90_s: null, mean_s: null };

/** Ответ `GET …/room/metrics` владельцу: неделя, 14 обращений, среднее 6 ч, 2 возврата, $3.10. */
export function roomMetrics(over: Partial<RoomMetrics> = {}): RoomMetrics {
  return {
    period: {
      from: "2026-11-25 00:00:00",
      to: "2026-12-02 00:00:00",
      prev_from: "2026-11-18 00:00:00",
      prev_to: "2026-11-25 00:00:00",
      now: "2026-12-01 12:00:00",
      working_hours: false,
    },
    headline: {
      cases_opened: { was: 10, now: 14 },
      cases_closed: { was: 9, now: 11 },
      close_mean_s: { was: 8 * 3600, now: 6 * 3600 },
      close_median_s: { was: 5 * 3600, now: 4 * 3600 },
      returns: { was: 1, now: 2 },
      escalations: { was: 0, now: 0 },
      discussions_opened: { was: 2, now: 3 },
      discussions_accepted: { was: 1, now: 2 },
      cost: { was: 4.5, now: 3.1 },
    },
    cases: {
      opened: 14,
      closed: 11,
      closed_by: { fixed: 9, duplicate: 1, not_a_bug: 1 },
      open_now: { total: 3, by_status: [], by_severity: [] },
      to_triage: D0,
      to_task: D0,
      to_retest: D0,
      to_closed: { count: 11, median_s: 4 * 3600, p90_s: 20 * 3600, mean_s: 6 * 3600 },
      active: 16,
      returns: 2,
      returns_share: 0.125,
      escalated: 0,
      escalated_share: 0,
      reopened: 0,
    },
    stuck: {
      by_status: [
        { kind: "case", status: "triage", topics: 4, total_s: 4 * 3600, median_s: 3600 },
        { kind: "case", status: "fixing", topics: 2, total_s: 10 * 3600, median_s: 5 * 3600 },
        { kind: "case", status: "retest", topics: 2, total_s: 2 * 3600, median_s: 3600 },
      ],
      waiting: [
        {
          topic_id: 31,
          num: 7,
          code: "BUG-7",
          kind: "case",
          title: "Падает вход",
          status: "retest",
          since: "2026-11-29 10:00:00",
          waiting_s: 2 * 86400 + 2 * 3600,
          waiting_for: { kind: "role", key: "tester", name: "тестировщик" },
        },
      ],
    },
    discussions: {
      opened: 3,
      accepted: 2,
      dropped: 1,
      to_conclusion: { count: 2, median_s: 26 * 3600, p90_s: null, mean_s: null },
      proposals_per_topic: 2,
      rework_share: 0,
      participants: [],
      by_kind: [],
    },
    cost: {
      total: 3.1,
      chat: 1.1,
      tasks: 2,
      by_kind: [{ kind: "case", cost: 3.1 }],
      top: [{ topic_id: 31, code: "BUG-7", kind: "case", title: "Падает вход", cost: 2.4 }],
    },
    people: [
      {
        key: "owner",
        name: "Владелец",
        kind: "human",
        roles: ["owner"],
        signals: 3,
        triages: 0,
        retests_ok: 2,
        retests_fail: 1,
        reaction: D0,
        human_tasks_closed: 1,
        cost: 0,
      },
      {
        key: "agent:5",
        name: "ann",
        kind: "agent",
        roles: ["analyst"],
        signals: 0,
        triages: 6,
        retests_ok: 0,
        retests_fail: 0,
        reaction: { count: 3, median_s: 600, p90_s: 900, mean_s: 700 },
        human_tasks_closed: 0,
        cost: 1.25,
      },
    ],
    ...over,
  };
}

/** Тот же ответ участнику без права видеть цену. */
export function roomMetricsNoCost(): RoomMetrics {
  const m = roomMetrics();
  return {
    ...m,
    headline: { ...m.headline, cost: null },
    cost: null,
    people: m.people.map((p) => ({ ...p, cost: null })),
  };
}

export function roomTopic(over: Partial<RoomTopic> = {}): RoomTopic {
  const kind = over.kind ?? "case";
  const num = over.num ?? 7;
  return {
    id: num,
    room_id: 1,
    num,
    kind,
    title: "Падает вход",
    status: "signal",
    author: "owner",
    owner: null,
    brief: "",
    due: null,
    conclusion: null,
    decision_num: null,
    plan_id: null,
    orchestra_id: null,
    severity: null,
    env: null,
    attempts: 0,
    reopened_from: null,
    created: "2026-11-29 10:00:00",
    updated: "2026-11-29 10:00:00",
    closed: null,
    code: `${kind === "case" ? "BUG" : "T"}-${num}`,
    ...over,
  };
}
