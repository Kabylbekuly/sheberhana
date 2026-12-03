import { expect, test } from "vitest";
import type { ProposalView } from "@sheberhana/shared";
import { acceptedLinks, discussionStep, ownerVote, parseConclusion, proposalStatusText, roundsInPhase } from "./labels.ts";

const prop = (over: Partial<ProposalView> = {}): ProposalView => ({
  id: 1,
  topic_id: 4,
  num: 1,
  author: "owner",
  title: "Онбординг",
  body: "",
  pros: "",
  cons: "",
  status: "open",
  merged_into: null,
  reason: null,
  created: "2026-12-01 10:00:00",
  votes: [],
  score: { for: 0, against: 0 },
  agent_score: { for: 0, against: 0 },
  ...over,
});

test("вывод по блокам шаблона; «—» — пусто; без заголовков — всё в «Решили»", () => {
  expect(parseConclusion("**Решили:** три шага\n\n**Отбросили:** тур\n\n**Открыто:** —\n\n**Дальше:** задачи")).toEqual({
    decided: "три шага",
    rejected: "тур",
    open: "",
    next: "задачи",
  });
  expect(parseConclusion("просто текст")).toEqual({ decided: "просто текст", rejected: "", open: "", next: "" });
});

test("раунды считаются в текущей фазе «идеи»", () => {
  const sys = (text: string) => ({ kind: "system" as const, author: "system", text });
  expect(
    roundsInPhase([
      sys("статус: open → ideas"),
      sys("раунд 1 · слово: @аналитик · предложений: 0"),
      sys("раунд 2 · слово: @лид · предложений: 1"),
      { kind: "message" as const, author: "owner", text: "раунд 3 · слово: шутка" },
      sys("статус: conclusion → ideas · доработать"),
      sys("раунд 3 · слово: @техлид · предложений: 2"),
    ]),
  ).toBe(1);
});

test("шаги хода, статус предложения и голос владельца", () => {
  expect(discussionStep("open")).toBe("ideas");
  expect(discussionStep("accepted")).toBe("conclusion");
  expect(discussionStep("dropped")).toBeNull();
  const five = prop({ id: 7, num: 5 });
  expect(proposalStatusText(prop({ status: "merged", merged_into: 7 }), [five])).toBe("объединено в П-5");
  expect(proposalStatusText(prop({ status: "rejected", reason: "дорого" }), [])).toBe("отброшено: дорого");
  expect(proposalStatusText(prop({ status: "chosen" }), [])).toBe("выбрано");
  expect(ownerVote(prop({ votes: [{ proposal_id: 1, voter: "agent:5", value: 1, reason: null, voter_kind: "agent" }] }))).toBeNull();
  expect(ownerVote(prop({ votes: [{ proposal_id: 1, voter: "owner", value: -1, reason: "нет", voter_kind: "human" }] }))).toBe(-1);
});

test("ссылки после «Принять»: решение, план, оркестр", () => {
  expect(acceptedLinks(1, { decision_num: 3, plan_id: 9, orchestra_id: null }).map((l) => l.to)).toEqual(["/p/1/kb/decisions/3", "/p/1/plans/9"]);
  expect(acceptedLinks(1, { decision_num: null, plan_id: null, orchestra_id: null })).toEqual([]);
});
