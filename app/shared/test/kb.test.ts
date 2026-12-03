import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AnswerKbQuestionSchema,
  CreateKbPageSchema,
  CreateKbQuestionSchema,
  KB_MAX_DEPTH,
  KB_OWNER,
  KB_PAGE_KIND_LABEL,
  KB_STARTER_PAGES,
  KbAuthorKindSchema,
  KbDiffLineSchema,
  KbDraftRequestSchema,
  KbPageKindSchema,
  KbPageSchema,
  KbProposalDecisionSchema,
  KbProposalSchema,
  KbProposalStatusSchema,
  KbProposalViewSchema,
  KbQuestionSchema,
  KbUpkeepModeSchema,
  KB_UPKEEP_MODE_LABEL,
  KbQuestionStatusSchema,
  KbSearchResultSchema,
  KbTreeItemSchema,
  KbTreeSchema,
  KbVersionListItemSchema,
  KbVersionSchema,
  ServerEventSchema,
  UpdateKbPageSchema,
  kbBodyIsBlank,
  kbStarterBody,
  KbPageWithLinksSchema,
  kbAgentName,
  kbLinkContext,
  kbTitleKey,
  parseKbLinks,
  KB_FILL_SECTIONS,
  KbAcceptAllResultSchema,
  KbFillEstimateSchema,
  KbFillRequestSchema,
  KbFillSectionKeySchema,
  kbFillSection,
} from "../src/index.ts";
import type { KbPage, KbProposal, KbQuestion, KbVersion } from "../src/index.ts";

const S0 = "2026-11-26 10:00:00";

const page: KbPage = {
  id: 1,
  project_id: 2,
  parent_id: null,
  kind: "overview",
  title: "Что строим",
  body: "Текст",
  position: 0,
  version: 1,
  updated_by: KB_OWNER,
  updated_by_kind: "owner",
  deleted: null,
  created: S0,
  updated: S0,
  role: null,
  sources: [],
};

const version: KbVersion = {
  page_id: 1,
  version: 1,
  title: "Что строим",
  kind: "overview",
  body: "Текст",
  author: "lead",
  author_kind: "agent",
  note: "",
  created: S0,
};

const proposal: KbProposal = {
  id: 3,
  project_id: 2,
  plan_id: 4,
  page_id: null,
  file: "overview.md",
  title: "Что строим",
  kind: "overview",
  parent_id: null,
  body: "Новый текст",
  base_version: null,
  status: "pending",
  created: S0,
  decided: null,
};

const question: KbQuestion = {
  id: 5,
  project_id: 2,
  page_id: 1,
  plan_id: null,
  text: "Для кого?",
  asked_by: "lead",
  status: "open",
  answer: "",
  answered_by: null,
  answered: null,
  created: S0,
};

test("«Наполнить базу»: семь разделов с ролями, запрос, оценка, «Принять всё»", () => {
  assert.deepEqual(
    KB_FILL_SECTIONS.map((s) => [s.key, s.role]),
    [
      ["architecture", "architect"],
      ["data", "architect"],
      ["api", "backend"],
      ["web", "frontend"],
      ["build", "devops"],
      ["decisions", "cto"],
      ["glossary", "writer"],
    ],
  );
  assert.deepEqual(KbFillSectionKeySchema.options, KB_FILL_SECTIONS.map((s) => s.key));
  assert.equal(kbFillSection("decisions").kind, "decisions");
  assert.equal(kbFillSection("api").title, "API");

  assert.deepEqual(KbFillRequestSchema.parse({ sections: ["api"] }), { sections: ["api"] });
  assert.deepEqual(KbFillRequestSchema.parse({ sections: ["api", "web"], budget_usd: 2.5, model: "m" }), {
    sections: ["api", "web"],
    budget_usd: 2.5,
    model: "m",
  });
  for (const bad of [{}, { sections: [] }, { sections: ["api", "api"] }, { sections: ["x"] }, { sections: ["api"], budget_usd: 0 }, { sections: ["api"], budget_usd: 5000 }]) {
    assert.equal(KbFillRequestSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }

  const est = { engine: "claude", model: null, sections: 2, per_section_usd: null, total_usd: null, source: "none", default_budget_usd: null };
  assert.deepEqual(KbFillEstimateSchema.parse(est), est);
  assert.equal(KbFillEstimateSchema.safeParse({ ...est, source: "guess" }).success, false);

  assert.deepEqual(KbAcceptAllResultSchema.parse({ accepted: [], failed: [{ id: 1, error: "в корзине" }] }).failed, [{ id: 1, error: "в корзине" }]);
});

test("KbProposalSchema: role и sources необязательны", () => {
  const p = {
    id: 1, project_id: 1, plan_id: 1, page_id: null, file: "kb/a.md", title: "А", kind: "free",
    parent_id: null, body: "", base_version: null, status: "pending", created: S0, decided: null,
  };
  assert.equal("role" in KbProposalSchema.parse(p), false);
  const withRole = KbProposalSchema.parse({ ...p, role: "backend", sources: ["README.md"] });
  assert.equal(withRole.role, "backend");
  assert.deepEqual(withRole.sources, ["README.md"]);
});

test("виды страниц, подписи, авторы и константы", () => {
  assert.deepEqual(KbPageKindSchema.options, ["overview", "requirements", "decisions", "questions", "free"]);
  assert.deepEqual(KB_PAGE_KIND_LABEL, {
    overview: "Что строим",
    requirements: "Требования",
    decisions: "Решения",
    questions: "Открытые вопросы",
    free: "Свободная",
  });
  assert.deepEqual(KbAuthorKindSchema.options, ["owner", "agent"]);
  assert.equal(KB_OWNER, "owner");
  assert.equal(KB_MAX_DEPTH, 6);
  assert.equal(KbPageKindSchema.safeParse("other").success, false);
});

test("KbPageSchema: верная страница и неверные поля", () => {
  assert.deepEqual(KbPageSchema.parse(page), page);
  assert.ok(KbPageSchema.safeParse({ ...page, parent_id: 7, deleted: S0, updated_by_kind: "agent" }).success);
  assert.equal(KbPageSchema.safeParse({ ...page, title: "" }).success, false);
  assert.equal(KbPageSchema.safeParse({ ...page, title: "x".repeat(201) }).success, false);
  assert.equal(KbPageSchema.safeParse({ ...page, version: 0 }).success, false);
  assert.equal(KbPageSchema.safeParse({ ...page, kind: "x" }).success, false);
  assert.equal(KbPageSchema.safeParse({ ...page, updated_by_kind: "bot" }).success, false);
  assert.equal(KbPageSchema.safeParse({ ...page, deleted: "2026-11-26 10:00" }).success, false);
  assert.equal(KbPageSchema.safeParse({ ...page, parent_id: undefined }).success, false);
  assert.equal(KbPageSchema.safeParse({ ...page, position: 1.5 }).success, false);
});

test("KbTreeItemSchema и KbTreeSchema", () => {
  const { body: _b, ...item } = page;
  assert.deepEqual(KbTreeItemSchema.parse(page), item);
  assert.ok(KbTreeSchema.safeParse({ pages: [item], blank: false, open_questions: 2 }).success);
  assert.ok(KbTreeSchema.safeParse({ pages: [], blank: true, open_questions: 0 }).success);
  assert.equal(KbTreeSchema.safeParse({ pages: [], blank: true, open_questions: -1 }).success, false);
  assert.equal(KbTreeSchema.safeParse({ pages: [], open_questions: 0 }).success, false);
});

test("KbVersionSchema и KbVersionListItemSchema", () => {
  assert.deepEqual(KbVersionSchema.parse(version), version);
  assert.equal(KbVersionSchema.safeParse({ ...version, author_kind: "x" }).success, false);
  assert.equal(KbVersionSchema.safeParse({ ...version, note: undefined }).success, false);
  const { body: _b, ...item } = version;
  assert.deepEqual(KbVersionListItemSchema.parse(version), item);
  assert.ok(KbVersionListItemSchema.safeParse(item).success);
});

test("CreateKbPageSchema: заголовок обрезается, вид по умолчанию free", () => {
  assert.deepEqual(CreateKbPageSchema.parse({ title: "  Заметки  " }), { title: "Заметки", kind: "free" });
  assert.ok(
    CreateKbPageSchema.safeParse({ title: "x", kind: "decisions", parent_id: null, body: "т", position: 2 }).success,
  );
  assert.ok(CreateKbPageSchema.safeParse({ title: "x", parent_id: 3, body: "x".repeat(200000) }).success);
  assert.equal(CreateKbPageSchema.safeParse({ title: "   " }).success, false);
  assert.equal(CreateKbPageSchema.safeParse({ title: "x".repeat(201) }).success, false);
  assert.equal(CreateKbPageSchema.safeParse({ title: "x", body: "x".repeat(200001) }).success, false);
  assert.equal(CreateKbPageSchema.safeParse({ title: "x", kind: "other" }).success, false);
  assert.equal(CreateKbPageSchema.safeParse({ title: "x", parent_id: "1" }).success, false);
});

test("UpdateKbPageSchema: хотя бы одно поле страницы", () => {
  assert.ok(UpdateKbPageSchema.safeParse({ body: "" }).success);
  assert.ok(UpdateKbPageSchema.safeParse({ parent_id: null }).success);
  assert.ok(UpdateKbPageSchema.safeParse({ position: 0 }).success);
  assert.deepEqual(UpdateKbPageSchema.parse({ title: " T ", base_version: 2, note: "правка" }), {
    title: "T",
    base_version: 2,
    note: "правка",
  });
  assert.equal(UpdateKbPageSchema.safeParse({}).success, false);
  assert.equal(UpdateKbPageSchema.safeParse({ base_version: 1, note: "x" }).success, false);
  assert.equal(UpdateKbPageSchema.safeParse({ title: "" }).success, false);
  assert.equal(UpdateKbPageSchema.safeParse({ body: "x", note: "x".repeat(201) }).success, false);
  assert.equal(UpdateKbPageSchema.safeParse({ body: "x", base_version: 1.5 }).success, false);
  assert.equal(UpdateKbPageSchema.safeParse({ kind: "x" }).success, false);
});

test("KbSearchResultSchema и KbDiffLineSchema", () => {
  assert.ok(KbSearchResultSchema.safeParse({ page_id: 1, title: "T", kind: "free", snippet: "…текст…" }).success);
  assert.equal(KbSearchResultSchema.safeParse({ page_id: 1, title: "T", kind: "free" }).success, false);
  for (const op of ["same", "add", "del"]) assert.ok(KbDiffLineSchema.safeParse({ op, text: "a" }).success);
  assert.equal(KbDiffLineSchema.safeParse({ op: "mod", text: "a" }).success, false);
});

test("KbProposalSchema, KbProposalViewSchema, KbProposalDecisionSchema", () => {
  assert.deepEqual(KbProposalStatusSchema.options, ["pending", "accepted", "rejected"]);
  assert.deepEqual(KbProposalSchema.parse(proposal), proposal);
  const edit = { ...proposal, page_id: 1, base_version: 2, status: "accepted", decided: S0 };
  assert.ok(KbProposalSchema.safeParse(edit).success);
  assert.equal(KbProposalSchema.safeParse({ ...proposal, status: "open" }).success, false);
  assert.equal(KbProposalSchema.safeParse({ ...proposal, plan_id: null }).success, false);
  assert.equal(KbProposalSchema.safeParse({ ...proposal, decided: undefined }).success, false);

  const view = {
    ...edit,
    current: { title: "Старое", kind: "overview", body: "a", version: 2 },
    diff: [
      { op: "del", text: "a" },
      { op: "add", text: "b" },
    ],
    stale: false,
  };
  assert.ok(KbProposalViewSchema.safeParse(view).success);
  assert.ok(KbProposalViewSchema.safeParse({ ...proposal, current: null, diff: [], stale: false }).success);
  assert.equal(KbProposalViewSchema.safeParse({ ...view, stale: undefined }).success, false);
  assert.equal(KbProposalViewSchema.safeParse({ ...view, current: { title: "x" } }).success, false);

  assert.ok(KbProposalDecisionSchema.safeParse({ proposal: edit, page }).success);
  assert.ok(KbProposalDecisionSchema.safeParse({ proposal: { ...proposal, status: "rejected" }, page: null }).success);
  assert.equal(KbProposalDecisionSchema.safeParse({ proposal }).success, false);
});

test("KbQuestionSchema, CreateKbQuestionSchema, AnswerKbQuestionSchema", () => {
  assert.deepEqual(KbQuestionStatusSchema.options, ["open", "answered"]);
  assert.deepEqual(KbQuestionSchema.parse(question), question);
  assert.ok(
    KbQuestionSchema.safeParse({ ...question, status: "answered", answer: "Для всех", answered_by: "owner", answered: S0 })
      .success,
  );
  assert.equal(KbQuestionSchema.safeParse({ ...question, status: "closed" }).success, false);
  assert.equal(KbQuestionSchema.safeParse({ ...question, answered_by: undefined }).success, false);

  assert.deepEqual(CreateKbQuestionSchema.parse({ text: "  Кто?  ", page_id: 1 }), { text: "Кто?", page_id: 1 });
  assert.deepEqual(CreateKbQuestionSchema.parse({ text: "Кто?" }), { text: "Кто?" });
  assert.equal(CreateKbQuestionSchema.safeParse({ text: "  " }).success, false);
  assert.equal(CreateKbQuestionSchema.safeParse({ text: "x".repeat(4001) }).success, false);
  assert.equal(CreateKbQuestionSchema.safeParse({ text: "x", page_id: null }).success, false);

  assert.deepEqual(AnswerKbQuestionSchema.parse({ answer: " да " }), { answer: "да" });
  assert.equal(AnswerKbQuestionSchema.safeParse({ answer: " " }).success, false);
  assert.equal(AnswerKbQuestionSchema.safeParse({ answer: "x".repeat(20001) }).success, false);
});

test("KbDraftRequestSchema", () => {
  assert.deepEqual(KbDraftRequestSchema.parse({ idea: "  идея  " }), { idea: "идея" });
  assert.ok(KbDraftRequestSchema.safeParse({ idea: "x", engine: "claude", model: "claude-opus-5-5" }).success);
  assert.equal(KbDraftRequestSchema.safeParse({ idea: "" }).success, false);
  assert.equal(KbDraftRequestSchema.safeParse({ idea: "x".repeat(20001) }).success, false);
  assert.equal(KbDraftRequestSchema.safeParse({ idea: "x", engine: "" }).success, false);
});

test("четыре стартовые страницы в нужном порядке", () => {
  assert.deepEqual(
    KB_STARTER_PAGES.map((p) => [p.kind, p.title]),
    [
      ["overview", "Что строим"],
      ["requirements", "Требования"],
      ["decisions", "Решения"],
      ["questions", "Открытые вопросы"],
    ],
  );
  for (const p of KB_STARTER_PAGES) {
    const lines = p.hint.split("\n").filter((l) => l.trim() !== "");
    assert.ok(lines.length >= 2 && lines.length <= 4, `${p.kind}: ${lines.length} строк`);
    assert.equal(p.title, KB_PAGE_KIND_LABEL[p.kind]);
  }
});

test("kbStarterBody прячет подсказку в комментарий, kbBodyIsBlank", () => {
  const body = kbStarterBody("Строка 1\nСтрока 2");
  assert.ok(body.startsWith("<!--"));
  assert.ok(body.includes("Строка 1\nСтрока 2"));
  assert.ok(kbBodyIsBlank(body));
  for (const p of KB_STARTER_PAGES) assert.ok(kbBodyIsBlank(kbStarterBody(p.hint)));
  assert.ok(kbBodyIsBlank(kbStarterBody("a --> b")));

  assert.equal(kbBodyIsBlank("<!-- подсказка -->\n"), true);
  assert.equal(kbBodyIsBlank(""), true);
  assert.equal(kbBodyIsBlank("  \n\t"), true);
  assert.equal(kbBodyIsBlank("<!-- a -->\n<!-- b -->"), true);
  assert.equal(kbBodyIsBlank("текст"), false);
  assert.equal(kbBodyIsBlank("<!-- подсказка -->\nтекст"), false);
  assert.equal(kbBodyIsBlank("<!-- незакрытый"), false);
});

test("событие kb.changed проходит ServerEventSchema", () => {
  assert.deepEqual(ServerEventSchema.parse({ type: "kb.changed", project_id: 1, page_id: null }), {
    type: "kb.changed",
    project_id: 1,
    page_id: null,
  });
  assert.ok(ServerEventSchema.safeParse({ type: "kb.changed", project_id: 1, page_id: 5 }).success);
  assert.equal(ServerEventSchema.safeParse({ type: "kb.changed", project_id: 1 }).success, false);
  assert.equal(ServerEventSchema.safeParse({ type: "kb.changed", page_id: null }).success, false);
});

// --- ссылки [[...]]

const brief = (text: string) => parseKbLinks(text).map((l) => [l.kind, l.target, l.label]);

test("parseKbLinks: страница, задача, агент, подпись и позиции", () => {
  const text = "См. [[Решения]], задачу [[SPR-17-SERVER-ADD_ROLES]] и [[@lead]]; [[ Архитектура | схема ]].";
  const links = parseKbLinks(text);
  assert.deepEqual(
    links.map((l) => [l.kind, l.target, l.label]),
    [
      ["page", "Решения", null],
      ["task", "SPR-17-SERVER-ADD_ROLES", null],
      ["agent", "@lead", null],
      ["page", "Архитектура", "схема"],
    ],
  );
  for (const l of links) {
    assert.equal(text.slice(l.start, l.start + 2), "[[");
    assert.equal(text.slice(l.end - 2, l.end), "]]");
  }
  assert.equal(text.slice(links[0]!.start, links[0]!.end), "[[Решения]]");
});

test("parseKbLinks: похожее на ID, но не ID — страница; пустые и битые не считаются", () => {
  assert.deepEqual(brief("[[spr-1-a-b]] [[SPR-1-A]] [[SPR-2-WEB-X|задача]]"), [
    ["page", "spr-1-a-b", null],
    ["page", "SPR-1-A", null],
    ["task", "SPR-2-WEB-X", "задача"],
  ]);
  assert.deepEqual(brief("[[]] [[ ]] [[@]] [[|подпись]] [[a\nb]] [[x] [x]] [[[Вложенная]]]"), [["page", "Вложенная", null]]);
  assert.deepEqual(brief("[[Страница|]]"), [["page", "Страница", null]]);
});

test("parseKbLinks: блоки кода и инлайн-код не считаются", () => {
  const text = [
    "до [[А]]",
    "```ts",
    "const x = '[[Б]]';",
    "```",
    "инлайн `[[В]]` и ``двойной ` [[Г]]`` и снаружи [[Д]]",
    "~~~",
    "[[Е]]",
    "~~~",
    "    ```",
    "непарная ` кавычка [[Ж]]",
    "",
    "[[З]] после `",
    "````",
    "незакрытый блок [[И]]",
  ].join("\n");
  assert.deepEqual(
    brief(text).map((l) => l[1]),
    ["А", "Д", "Ж", "З"],
  );
});

test("kbTitleKey и kbAgentName", () => {
  assert.equal(kbTitleKey("  Решения  "), "решения");
  assert.equal(kbTitleKey("АРХИТЕКТУРА"), kbTitleKey("архитектура"));
  assert.equal(kbAgentName("@ lead "), "lead");
});

test("kbLinkContext: строка целиком или окно до 120 знаков вокруг ссылки", () => {
  const short = "первая\n  Смотри [[Решения]] тут.  \nтретья";
  const at = short.indexOf("[[");
  assert.equal(kbLinkContext(short, at, at + 11), "Смотри [[Решения]] тут.");
  const long = `${"а".repeat(300)} [[Решения]] ${"б".repeat(300)}`;
  const s = long.indexOf("[[");
  const ctx = kbLinkContext(long, s, s + 11);
  assert.ok(ctx.length <= 120, `длина ${ctx.length}`);
  assert.ok(ctx.includes("[[Решения]]"));
  assert.ok(ctx.startsWith("…") && ctx.endsWith("…"));
  const head = `[[Решения]] ${"б".repeat(300)}`;
  const h = kbLinkContext(head, 0, 11);
  assert.ok(h.startsWith("[[Решения]]") && h.endsWith("…") && h.length <= 120);
});

test("KbPageWithLinksSchema: страница со ссылками", () => {
  const withLinks = {
    ...page,
    links: [
      { kind: "page", target: "Решения", label: null, to_id: "3", title: "Решения", status: null, subtitle: null },
      { kind: "agent", target: "@lead", label: null, to_id: null, title: null, status: null, subtitle: null },
    ],
    backlinks: [{ from_kind: "task", from_id: "SPR-1-A-B", title: "Задача", status: "new", context: "см. [[Архитектура]]" }],
  };
  assert.deepEqual(KbPageWithLinksSchema.parse(withLinks), withLinks);
  assert.equal(
    KbPageWithLinksSchema.safeParse({ ...withLinks, backlinks: [{ ...withLinks.backlinks[0], context: "x".repeat(121) }] })
      .success,
    false,
  );
});

test("правки базы из задачи: stale_by у страницы и task_id у предложения — необязательные; режим apply|propose", () => {
  assert.equal(KbPageSchema.parse(page).stale_by, undefined);
  assert.equal(KbPageSchema.parse({ ...page, stale_by: "SPR-1-SERVER-X" }).stale_by, "SPR-1-SERVER-X");
  assert.equal(KbPageSchema.parse({ ...page, stale_by: null }).stale_by, null);
  assert.equal(KbProposalSchema.parse(proposal).task_id, undefined);
  assert.equal(KbProposalSchema.parse({ ...proposal, plan_id: 0, task_id: "SPR-1-SERVER-X" }).task_id, "SPR-1-SERVER-X");
  assert.deepEqual(KbUpkeepModeSchema.options, ["apply", "propose"]);
  assert.deepEqual(KB_UPKEEP_MODE_LABEL, { apply: "сразу", propose: "предложением" });
});
