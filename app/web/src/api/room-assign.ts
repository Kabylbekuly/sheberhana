/**
 * Раскладка работы по эскалации и график дежурств чата (docs/TEAM-CHAT.md, этап 4 «Команда»;
 * SPR-46-SERVER-LEAD_ASSIGN). Маршруты — `server/src/api/rooms-assign.ts`; схемы там же, не в shared, —
 * типы описаны здесь по ним, ответы проверяются по полям. Ключи — `roomAssignKeys` (под префиксом чата `["room", pid]`,
 * так что общий сброс чата обновляет и их).
 */
import { RoomMemberSchema, RoomTopicSchema } from "@sheberhana/shared";
import type { MemberRole, RoomMember, RoomTopic } from "@sheberhana/shared";
import { P, request } from "./client.ts";
import type { Parser } from "./client.ts";

/** Кому пункт: человек (user_id или имя) или агент (agent_id); role — «кто-нибудь в этой роли» (сначала дежурный). */
export interface SplitAssignee {
  role?: MemberRole;
  user_id?: number;
  name?: string;
  agent_id?: number;
}

/** Пункт раскладки техлида: задача для ИИ или человека. */
export interface SplitItem {
  title: string;
  body: string;
  kind: "ai" | "human";
  scope: string[];
  area?: string;
  assignee: SplitAssignee;
}

export interface Split {
  id: number;
  author: string;
  analysis: string;
  items: SplitItem[];
  status: "open" | "applied" | "replaced";
  created: string;
}

/** GET …/room/topics/:num/split: последнее предложение техлида и можно ли мне распределять. */
export interface SplitView {
  split: Split | null;
  can_apply: boolean;
}

/** POST …/room/topics/:num/split. */
export interface ApplySplitBody {
  items: SplitItem[];
  /** ИИ-задачи сразу в работу (new); нет — черновиками. */
  publish: boolean;
  split_id?: number;
}

export interface SplitTask {
  id: string;
  title: string;
  status: string;
  kind: string;
  assignee_user_id: number | null;
}

export interface SplitResult {
  topic: RoomTopic;
  tasks: SplitTask[];
}

/** Смена в графике дежурств: с from до to (null — без конца) или недельная очередь роли (weekly). */
export interface DutyShift {
  id: number;
  room_id: number;
  role: MemberRole;
  member_id: number;
  from: string;
  to: string | null;
  weekly: boolean;
  created: string;
}

export type DutyLink = { kind: "owner" } | { kind: "member"; member_id: number; why: "schedule" | "duty" | "agent" };

/** GET …/room/duty: график, участники с отметкой «дежурит сейчас» и кого звать по ролям (по порядку). */
export interface DutyView {
  now: string;
  shifts: DutyShift[];
  members: RoomMember[];
  chain: Partial<Record<MemberRole, DutyLink[]>>;
}

export interface NewDutyShift {
  role: MemberRole;
  member_id: number;
  from: string;
  to?: string | null;
  weekly?: boolean;
}

type Obj = Record<string, unknown>;
const obj = (x: unknown): Obj => {
  if (typeof x !== "object" || x === null) throw new Error("ожидался объект");
  return x as Obj;
};
const arr = (x: unknown): unknown[] => {
  if (!Array.isArray(x)) throw new Error("ожидался массив");
  return x;
};

function splitItem(x: unknown): SplitItem {
  const o = obj(x);
  const item: SplitItem = {
    title: String(o.title ?? ""),
    body: String(o.body ?? ""),
    kind: o.kind === "human" ? "human" : "ai",
    scope: Array.isArray(o.scope) ? o.scope.map(String) : [],
    assignee: (o.assignee ?? {}) as SplitAssignee,
  };
  if (typeof o.area === "string") item.area = o.area;
  return item;
}

const SplitViewParser: Parser<SplitView> = {
  parse(data) {
    const o = obj(data);
    const s = o.split === null || o.split === undefined ? null : obj(o.split);
    return {
      can_apply: o.can_apply === true,
      split: s
        ? {
            id: Number(s.id),
            author: String(s.author ?? ""),
            analysis: String(s.analysis ?? ""),
            items: arr(s.items).map(splitItem),
            status: s.status === "applied" || s.status === "replaced" ? s.status : "open",
            created: String(s.created ?? ""),
          }
        : null,
    };
  },
};

const SplitResultParser: Parser<SplitResult> = {
  parse(data) {
    const o = obj(data);
    return {
      topic: RoomTopicSchema.parse(o.topic),
      tasks: arr(o.tasks).map((t) => {
        const x = obj(t);
        return {
          id: String(x.id),
          title: String(x.title ?? ""),
          status: String(x.status ?? ""),
          kind: String(x.kind ?? "ai"),
          assignee_user_id: typeof x.assignee_user_id === "number" ? x.assignee_user_id : null,
        };
      }),
    };
  },
};

function dutyShift(x: unknown): DutyShift {
  const o = obj(x);
  return {
    id: Number(o.id),
    room_id: Number(o.room_id),
    role: RoomMemberSchema.shape.role.parse(o.role),
    member_id: Number(o.member_id),
    from: String(o.from),
    to: o.to === null || o.to === undefined ? null : String(o.to),
    weekly: o.weekly === true,
    created: String(o.created ?? ""),
  };
}

const DutyShiftParser: Parser<DutyShift> = { parse: dutyShift };

const DutyViewParser: Parser<DutyView> = {
  parse(data) {
    const o = obj(data);
    return {
      now: String(o.now ?? ""),
      shifts: arr(o.shifts).map(dutyShift),
      members: arr(o.members).map((m) => RoomMemberSchema.parse(m)),
      chain: (o.chain ?? {}) as DutyView["chain"],
    };
  },
};

const OkParser: Parser<{ ok: boolean }> = { parse: (d) => ({ ok: obj(d).ok === true }) };

const R = (pid: number) => `${P(pid)}/room`;

export const getSplit = (pid: number, num: number): Promise<SplitView> => request(SplitViewParser, "GET", `${R(pid)}/topics/${num}/split`);
/** «Распределить»: задачи по пунктам, тема → fixing. Только лид комнаты или владелец. */
export const applySplit = (pid: number, num: number, body: ApplySplitBody): Promise<SplitResult> =>
  request(SplitResultParser, "POST", `${R(pid)}/topics/${num}/split`, body);

export const getDuty = (pid: number): Promise<DutyView> => request(DutyViewParser, "GET", `${R(pid)}/duty`);
export const addDutyShift = (pid: number, body: NewDutyShift): Promise<DutyShift> => request(DutyShiftParser, "POST", `${R(pid)}/duty`, body);
export const removeDutyShift = (pid: number, id: number): Promise<{ ok: boolean }> => request(OkParser, "DELETE", `${R(pid)}/duty/${id}`);

export const roomAssignKeys = {
  roomSplit: (pid: number, num: number) => ["room", pid, "split", num] as const,
  roomDuty: (pid: number) => ["room", pid, "duty"] as const,
};
