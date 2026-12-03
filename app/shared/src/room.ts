import { z } from "zod";
import { DateTimeSecSchema } from "./run.ts";

// Чат команды (docs/TEAM-CHAT.md): комната проекта, участники, темы, сообщения, предложения и голоса.
// Строки таблиц миграции 20261201-spr-43-server-room.

/** Сколько неудачных перепроверок обращения ведут к эскалации. */
export const ESCALATE_AFTER = 2;

export const MemberKindSchema = z.enum(["human", "agent"]);
export type MemberKind = z.infer<typeof MemberKindSchema>;

export const MemberRoleSchema = z.enum(["tester", "analyst", "lead", "techlead", "dev", "moderator", "owner"]);
export type MemberRole = z.infer<typeof MemberRoleSchema>;

export const TopicKindSchema = z.enum(["case", "discussion", "question", "decision"]);
export type TopicKind = z.infer<typeof TopicKindSchema>;

export const CaseStatusSchema = z.enum(["signal", "triage", "waiting", "fixing", "retest", "escalated", "closed"]);
export type CaseStatus = z.infer<typeof CaseStatusSchema>;
export const DiscussionStatusSchema = z.enum(["open", "ideas", "converge", "conclusion", "accepted", "dropped"]);
export type DiscussionStatus = z.infer<typeof DiscussionStatusSchema>;
export const QuestionStatusSchema = z.enum(["open", "answered", "accepted"]);
export type QuestionStatus = z.infer<typeof QuestionStatusSchema>;
export const DecisionTopicStatusSchema = z.enum(["open", "accepted", "dropped"]);
export type DecisionTopicStatus = z.infer<typeof DecisionTopicStatusSchema>;

/** Все статусы всех видов (CHECK в базе); подходит ли статус виду — topicStatusSchema(kind). */
export const TopicStatusSchema = z.enum([
  "signal",
  "triage",
  "waiting",
  "fixing",
  "retest",
  "escalated",
  "closed",
  "open",
  "ideas",
  "converge",
  "conclusion",
  "answered",
  "accepted",
  "dropped",
]);
export type TopicStatus = z.infer<typeof TopicStatusSchema>;

const STATUS_BY_KIND = {
  case: CaseStatusSchema,
  discussion: DiscussionStatusSchema,
  question: QuestionStatusSchema,
  decision: DecisionTopicStatusSchema,
} as const;

/** Статусы одного вида темы. */
export function topicStatuses(kind: TopicKind): readonly TopicStatus[] {
  return STATUS_BY_KIND[kind].options;
}

/** Подходит ли статус виду темы. */
export function isTopicStatusOf(kind: TopicKind, status: string): status is TopicStatus {
  return (topicStatuses(kind) as readonly string[]).includes(status);
}

/** Начальный статус новой темы. */
export const TOPIC_START_STATUS: Record<TopicKind, TopicStatus> = {
  case: "signal",
  discussion: "open",
  question: "open",
  decision: "open",
};

/** Код темы для людей: BUG-<num> у обращения, T-<num> у остальных. */
export function topicCode(t: { kind: TopicKind; num: number }): string {
  return `${t.kind === "case" ? "BUG" : "T"}-${t.num}`;
}

export const TopicLinkKindSchema = z.enum(["spawned", "duplicate", "reopen"]);
export type TopicLinkKind = z.infer<typeof TopicLinkKindSchema>;

export const MessageKindSchema = z.enum(["message", "question", "proposal", "summary", "action", "system"]);
export type MessageKind = z.infer<typeof MessageKindSchema>;

export const MessageSourceSchema = z.enum(["site", "telegram"]);
export type MessageSource = z.infer<typeof MessageSourceSchema>;

export const ProposalStatusSchema = z.enum(["open", "merged", "rejected", "chosen"]);
export type ProposalStatus = z.infer<typeof ProposalStatusSchema>;

/** Ключ автора сообщения: owner, agent:<id>, system (или имя человека). */
export const AuthorKeySchema = z.string().trim().min(1).max(100);

export const RoomSchema = z.object({
  id: z.number().int(),
  project_id: z.number().int(),
  title: z.string(),
  spend_cap_day: z.number().min(0),
  spend_cap_topic: z.number().min(0),
  created: DateTimeSecSchema,
});
export type Room = z.infer<typeof RoomSchema>;

export const RoomMemberSchema = z.object({
  id: z.number().int(),
  room_id: z.number().int(),
  kind: MemberKindSchema,
  /** Агент — для kind = agent, иначе null. */
  agent_id: z.number().int().nullable(),
  /** Имя человека (пока owner); у агента пусто. */
  name: z.string(),
  role: MemberRoleSchema,
  on_duty: z.boolean(),
});
export type RoomMember = z.infer<typeof RoomMemberSchema>;

export const TopicSchema = z.object({
  id: z.number().int(),
  room_id: z.number().int(),
  num: z.number().int().min(1),
  kind: TopicKindSchema,
  title: z.string(),
  status: TopicStatusSchema,
  author: z.string(),
  owner: z.string().nullable(),
  brief: z.string(),
  due: z.string().nullable(),
  conclusion: z.string().nullable(),
  decision_num: z.number().int().nullable(),
  plan_id: z.number().int().nullable(),
  orchestra_id: z.number().int().nullable(),
  severity: z.string().nullable(),
  env: z.string().nullable(),
  attempts: z.number().int().min(0),
  reopened_from: z.number().int().nullable(),
  created: DateTimeSecSchema,
  updated: DateTimeSecSchema,
  closed: DateTimeSecSchema.nullable(),
});
export type Topic = z.infer<typeof TopicSchema>;

export const TopicLinkSchema = z.object({
  from_topic: z.number().int(),
  to_topic: z.number().int(),
  kind: TopicLinkKindSchema,
});
export type TopicLink = z.infer<typeof TopicLinkSchema>;

/** Предел вложений одного сообщения. */
export const MAX_ATTACHMENTS = 10;

/** Предел длины текста одного сообщения; им же ограничены длинные поля темы и предложения (brief, conclusion, body…). */
export const MAX_MESSAGE_TEXT = 20_000;

/** Предел короткого поля: название темы и предложения, owner, due, severity, env. */
export const MAX_TOPIC_TITLE = 300;

const RefIdSchema = z.number().int().positive().nullable();
const ShortTextSchema = z.string().max(MAX_TOPIC_TITLE);
const LongTextSchema = z.string().max(MAX_MESSAGE_TEXT);

/**
 * Правка полей темы (кроме статуса — его меняет moveTopic): только эти ключи, лишние — ошибка.
 * Числовые ссылки — целые > 0 или null; принадлежность проекту комнаты проверяет слой базы.
 */
export const TopicPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(MAX_TOPIC_TITLE),
    owner: ShortTextSchema.nullable(),
    brief: LongTextSchema,
    due: ShortTextSchema.nullable(),
    conclusion: LongTextSchema.nullable(),
    decision_num: RefIdSchema,
    plan_id: RefIdSchema,
    orchestra_id: RefIdSchema,
    severity: ShortTextSchema.nullable(),
    env: ShortTextSchema.nullable(),
  })
  .partial()
  .strict();
export type TopicPatch = z.infer<typeof TopicPatchSchema>;

/**
 * Ссылка вложения: только http(s) или путь от корня сайта («/files/…», но не «//host» и не «/\host»).
 * javascript:, data:, file: и прочие схемы отклоняются — ссылку выводит сайт.
 */
const AttachmentUrlSchema = z
  .string()
  .max(2000)
  .regex(/^(?:https?:\/\/[^\s/?#]+[^\s]*|\/(?![/\\])[^\s]*)$/i, "ссылка вложения: только http(s) или путь от корня сайта");

/** Вложение сообщения: имя файла, ссылка или путь, тип и размер — только описание, без содержимого. */
export const MessageAttachmentSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    url: AttachmentUrlSchema.optional(),
    mime: z.string().max(100).optional(),
    size: z.number().int().nonnegative().optional(),
  })
  .strict();
export type MessageAttachment = z.infer<typeof MessageAttachmentSchema>;

export const MessageAttachmentsSchema = z.array(MessageAttachmentSchema).max(MAX_ATTACHMENTS);

export const RoomMessageSchema = z.object({
  id: z.number().int(),
  room_id: z.number().int(),
  /** null — общий чат комнаты. */
  topic_id: z.number().int().nullable(),
  author: AuthorKeySchema,
  author_role: z.string().nullable(),
  text: z.string(),
  kind: MessageKindSchema,
  reply_to: z.number().int().nullable(),
  source: MessageSourceSchema,
  external_id: z.string().nullable(),
  run_id: z.number().int().nullable(),
  attachments: MessageAttachmentsSchema,
  created: DateTimeSecSchema,
});
export type RoomMessage = z.infer<typeof RoomMessageSchema>;

export const ProposalSchema = z.object({
  id: z.number().int(),
  topic_id: z.number().int(),
  num: z.number().int().min(1),
  author: z.string(),
  title: z.string(),
  body: z.string(),
  pros: z.string(),
  cons: z.string(),
  status: ProposalStatusSchema,
  merged_into: z.number().int().nullable(),
  reason: z.string().nullable(),
  created: DateTimeSecSchema,
});
export type Proposal = z.infer<typeof ProposalSchema>;

export const VoteValueSchema = z.union([z.literal(1), z.literal(-1)]);
export type VoteValue = z.infer<typeof VoteValueSchema>;

/** Голос за предложение; −1 только с причиной. */
export const ProposalVoteSchema = z
  .object({
    proposal_id: z.number().int(),
    voter: AuthorKeySchema,
    value: VoteValueSchema,
    reason: z.string().nullable(),
    voter_kind: MemberKindSchema,
  })
  .refine((v) => v.value === 1 || (v.reason ?? "").trim() !== "", {
    message: "голос против без причины",
    path: ["reason"],
  });
export type ProposalVote = z.infer<typeof ProposalVoteSchema>;

// ── API чата (маршруты server/src/api/rooms.ts)

/** Предел текста сообщения, причины и описания предложения из запроса сайта (как ORCHESTRA_REPLY_TEXT_MAX у оркестра). */
export const ROOM_TEXT_MAX = 8000;
/** Предел причины перехода и голоса. */
export const ROOM_REASON_MAX = 1000;
/** Сколько сообщений отдаёт одна страница ленты. */
export const ROOM_PAGE_MAX = 200;

/**
 * Как роль зовут в тексте: `@аналитик` или `@analyst` → analyst. Ключи — в нижнем регистре, «ё» как «е».
 * Неизвестное слово после @ — просто текст.
 */
export const ROLE_MENTIONS: Readonly<Record<string, MemberRole>> = {
  tester: "tester",
  qa: "tester",
  тестировщик: "tester",
  тестер: "tester",
  analyst: "analyst",
  аналитик: "analyst",
  lead: "lead",
  лид: "lead",
  techlead: "techlead",
  техлид: "techlead",
  dev: "dev",
  developer: "dev",
  разработчик: "dev",
  moderator: "moderator",
  модератор: "moderator",
  ведущий: "moderator",
  owner: "owner",
  владелец: "owner",
};

// @ в начале или после не-буквы (не адрес почты a@b), затем слово из букв, цифр и «_».
const MENTION_RE = /(?<![\p{L}\p{N}_@.])@([\p{L}\p{N}_]+)/gu;

/** Роли, упомянутые в тексте через `@роль`, по порядку первого упоминания, без повторов. */
export function parseMentions(text: string): MemberRole[] {
  const out: MemberRole[] = [];
  for (const m of text.matchAll(MENTION_RE)) {
    const role = ROLE_MENTIONS[m[1]!.toLowerCase().replaceAll("ё", "е")];
    if (role && !out.includes(role)) out.push(role);
  }
  return out;
}

/** Сообщение в ответе API и событии: строка таблицы и роли, упомянутые в тексте (`mentions`, см. parseMentions). */
export const RoomMessageViewSchema = RoomMessageSchema.extend({
  mentions: z.array(MemberRoleSchema),
  /** Имя человека со входом, если автор — `user:<id>` (SPR-46-SERVER-USER_LOGIN); у остальных поля нет. */
  author_name: z.string().optional(),
});
export type RoomMessageView = z.infer<typeof RoomMessageViewSchema>;

/** Тема в ответе API и событии: строка таблицы и код для людей (BUG-N / T-N). */
export const RoomTopicSchema = TopicSchema.extend({ code: z.string() });
export type RoomTopic = z.infer<typeof RoomTopicSchema>;

/** Участник в ответе API: у агента — его имя; у человека со входом — user_id. */
export const RoomMemberViewSchema = RoomMemberSchema.extend({
  agent_name: z.string().nullable(),
  /** Человек со входом (users.id), к которому привязан участник-человек; у агента и непривязанного — null. */
  user_id: z.number().int().positive().nullable().optional(),
});
export type RoomMemberView = z.infer<typeof RoomMemberViewSchema>;

/** Сколько тем вида kind в статусе status. */
export const RoomTopicCountSchema = z.object({
  kind: TopicKindSchema,
  status: TopicStatusSchema,
  count: z.number().int().nonnegative(),
});
export type RoomTopicCount = z.infer<typeof RoomTopicCountSchema>;

/** GET /api/projects/:pid/room — комната, участники и счётчики тем. */
export const RoomOverviewSchema = z.object({
  room: RoomSchema,
  members: z.array(RoomMemberViewSchema),
  counts: z.array(RoomTopicCountSchema),
});
export type RoomOverview = z.infer<typeof RoomOverviewSchema>;

const ScoreSchema = z.object({ for: z.number().int().nonnegative(), against: z.number().int().nonnegative() });

/** Предложение со всеми голосами; счёт «за/против» людей (score) и агентов (agent_score) — раздельно: решают люди. */
export const ProposalViewSchema = ProposalSchema.extend({
  votes: z.array(ProposalVoteSchema),
  score: ScoreSchema,
  agent_score: ScoreSchema,
});
export type ProposalView = z.infer<typeof ProposalViewSchema>;

/** Связь с другой темой глазами этой: out — эта ссылается на другую, in — наоборот. */
export const TopicLinkViewSchema = z.object({
  kind: TopicLinkKindSchema,
  direction: z.enum(["out", "in"]),
  topic: RoomTopicSchema.pick({ id: true, num: true, code: true, kind: true, title: true, status: true }),
});
export type TopicLinkView = z.infer<typeof TopicLinkViewSchema>;

/** Задача, связанная с темой (tasks.topic_id). */
export const TopicTaskSchema = z.object({ id: z.string(), title: z.string(), status: z.string() });
export type TopicTask = z.infer<typeof TopicTaskSchema>;

/** GET …/room/topics/:num — тема с предложениями, задачами и связями. */
export const TopicDetailSchema = z.object({
  topic: RoomTopicSchema,
  proposals: z.array(ProposalViewSchema),
  tasks: z.array(TopicTaskSchema),
  links: z.array(TopicLinkViewSchema),
});
export type TopicDetail = z.infer<typeof TopicDetailSchema>;

/** GET …/room/messages — страница ленты от старых к новым; next_before — курсор следующей (более ранней) страницы. */
export const RoomMessagePageSchema = z.object({
  messages: z.array(RoomMessageViewSchema),
  next_before: z.number().int().nullable(),
});
export type RoomMessagePage = z.infer<typeof RoomMessagePageSchema>;

const PosIdSchema = z.number().int().positive();
const OptShortSchema = z.string().trim().max(MAX_TOPIC_TITLE).nullable().optional();

/** PUT …/room/members — участники-агенты комнаты целиком: роль и дежурство. Владельцем агент быть не может. */
export const SetRoomMembersSchema = z.object({
  members: z
    .array(
      z.object({
        agent_id: PosIdSchema,
        role: MemberRoleSchema.exclude(["owner"]),
        on_duty: z.boolean().default(false),
      }),
    )
    .max(100)
    .refine((list) => new Set(list.map((m) => `${m.agent_id}:${m.role}`)).size === list.length, {
      message: "агент с одной ролью указан дважды",
    }),
});
export type SetRoomMembers = z.infer<typeof SetRoomMembersSchema>;

/** Потолки расхода агентов в чате ($): на тему и на день; хотя бы одно поле. */
export const SetRoomLimitsSchema = z
  .object({
    spend_cap_topic: z.number().min(0).max(1000).optional(),
    spend_cap_day: z.number().min(0).max(10000).optional(),
  })
  .refine((v) => v.spend_cap_topic !== undefined || v.spend_cap_day !== undefined, { message: "нужен хотя бы один потолок" });
export type SetRoomLimits = z.infer<typeof SetRoomLimitsSchema>;
export type SetRoomMembersInput = z.input<typeof SetRoomMembersSchema>;

/** POST …/room/topics — открыть тему; from_message — сделать темой сообщение общего чата (id). */
export const CreateRoomTopicSchema = z.object({
  kind: TopicKindSchema,
  title: z.string().trim().min(1).max(MAX_TOPIC_TITLE),
  brief: z.string().trim().max(MAX_MESSAGE_TEXT).default(""),
  due: OptShortSchema,
  severity: OptShortSchema,
  env: OptShortSchema,
  from_message: PosIdSchema.optional(),
});
export type CreateRoomTopic = z.infer<typeof CreateRoomTopicSchema>;
export type CreateRoomTopicInput = z.input<typeof CreateRoomTopicSchema>;

/** POST …/room/messages — сообщение владельца; topic — номер темы (нет — общий чат). */
export const PostRoomMessageSchema = z.object({
  text: z.string().trim().min(1).max(ROOM_TEXT_MAX),
  reply_to: PosIdSchema.optional(),
  topic: PosIdSchema.optional(),
  attachments: MessageAttachmentsSchema.optional(),
});
export type PostRoomMessage = z.infer<typeof PostRoomMessageSchema>;

/** POST …/room/topics/:num/move — ручной переход статуса. */
export const MoveRoomTopicSchema = z.object({
  to: TopicStatusSchema,
  reason: z.string().trim().max(ROOM_REASON_MAX).optional(),
});
export type MoveRoomTopic = z.infer<typeof MoveRoomTopicSchema>;

/** POST …/room/topics/:num/proposals — предложение в обсуждении. */
export const CreateRoomProposalSchema = z.object({
  title: z.string().trim().min(1).max(MAX_TOPIC_TITLE),
  body: z.string().trim().max(ROOM_TEXT_MAX).default(""),
  pros: z.string().trim().max(ROOM_TEXT_MAX).default(""),
  cons: z.string().trim().max(ROOM_TEXT_MAX).default(""),
});
export type CreateRoomProposal = z.infer<typeof CreateRoomProposalSchema>;
export type CreateRoomProposalInput = z.input<typeof CreateRoomProposalSchema>;

/** POST …/room/proposals/:id/vote — голос; −1 только с причиной. */
export const RoomVoteSchema = z
  .object({
    value: VoteValueSchema,
    reason: z.string().trim().max(ROOM_REASON_MAX).optional(),
  })
  .refine((v) => v.value === 1 || (v.reason ?? "") !== "", { message: "голос против без причины", path: ["reason"] });
export type RoomVote = z.infer<typeof RoomVoteSchema>;

/** POST …/room/topics/:num/link — связь с темой номер to. */
export const LinkRoomTopicSchema = z.object({
  to: PosIdSchema,
  kind: TopicLinkKindSchema,
});
export type LinkRoomTopic = z.infer<typeof LinkRoomTopicSchema>;
