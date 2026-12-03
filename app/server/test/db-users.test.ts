import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { ensureProjectRoom } from "../src/db/rooms.ts";
import { acceptRoomInvite, createRoomInvite, findRoomInvite } from "../src/db/rooms-telegram.ts";
import {
  createUser,
  getUser,
  listProjectMembers,
  listUsers,
  ownerName,
  patchUser,
  putProjectMembers,
  userByTelegram,
  whoName,
} from "../src/db/users.ts";

// Люди и участники проектов в базе (SPR-46-SERVER-USERS): приглашение в чат создаёт человека, /join привязывает Telegram.

const T = "2026-12-02 10:00:00";
const LATER = "2026-12-03 10:00:00";

function setup() {
  const db = openDb(":memory:");
  const mk = (name: string) => insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/${name}`, check: "true", review: false }), "2026-12-02 10:00").id;
  const p1 = mk("one");
  const p2 = mk("two");
  const r1 = ensureProjectRoom(db, p1, "one", T).id;
  const r2 = ensureProjectRoom(db, p2, "two", T).id;
  const invite = (room: number, code: string, name: string, role: "tester" | "dev" = "tester") => {
    createRoomInvite(db, { room_id: room, code, name, role, expires: LATER, time: T });
    return findRoomInvite(db, code, T)!;
  };
  const inviteUserId = (code: string) => db.prepare("SELECT user_id FROM room_invites WHERE code = ?").get(code)!.user_id;
  const memberUserId = (memberId: number) => db.prepare("SELECT user_id FROM room_members WHERE id = ?").get(memberId)!.user_id;
  return { db, p1, p2, r1, r2, invite, inviteUserId, memberUserId };
}

const tg = (id: number, username: string | null = null) => ({ user_id: id, username, display_name: null });

test("приглашение создаёт человека и делает участником проекта; /join привязывает Telegram и участника комнаты", () => {
  const s = setup();
  const inv = s.invite(s.r1, "AAAAA", "Аня");
  const uid = Number(s.inviteUserId("AAAAA"));
  const user = getUser(s.db, uid)!;
  assert.deepEqual([user.name, user.telegram_user_id, user.disabled, user.is_owner], ["Аня", null, false, false]);
  assert.deepEqual(
    listProjectMembers(s.db, s.p1).map((m) => [m.user_id, m.role]),
    [[uid, "member"]],
  );
  assert.deepEqual(listProjectMembers(s.db, s.p2), []);

  const m = acceptRoomInvite(s.db, inv, tg(500, "anya"), T);
  assert.equal(s.memberUserId(m.member_id), uid);
  assert.deepEqual([getUser(s.db, uid)!.telegram_user_id, getUser(s.db, uid)!.telegram_username], [500, "anya"]);
  assert.equal(userByTelegram(s.db, 500)!.id, uid);

  // второе приглашение с тем же именем — тот же человек, участник второго проекта
  s.invite(s.r2, "BBBBB", "Аня", "dev");
  assert.equal(Number(s.inviteUserId("BBBBB")), uid);
  assert.deepEqual(
    listProjectMembers(s.db, s.p2).map((m) => m.user_id),
    [uid],
  );
  // отключённого по имени не находим: новое приглашение — новый человек
  patchUser(s.db, uid, { disabled: true });
  s.invite(s.r2, "CCCCC", "Аня");
  assert.notEqual(Number(s.inviteUserId("CCCCC")), uid);
});

test("/join: Telegram уже у другого человека — берётся он, заготовка приглашения убирается из проекта", () => {
  const s = setup();
  const first = s.invite(s.r1, "AAAAA", "Аня");
  const anya = Number(s.inviteUserId("AAAAA"));
  acceptRoomInvite(s.db, first, tg(500), T);
  // во втором проекте владелец пригласил её под другим именем
  const second = s.invite(s.r2, "BBBBB", "Анна");
  const draft = Number(s.inviteUserId("BBBBB"));
  assert.notEqual(draft, anya);
  const m = acceptRoomInvite(s.db, second, tg(500), T);
  assert.equal(s.memberUserId(m.member_id), anya);
  assert.equal(Number(s.inviteUserId("BBBBB")), anya);
  assert.deepEqual(
    listProjectMembers(s.db, s.p2).map((x) => x.user_id),
    [anya],
  );
  assert.equal(getUser(s.db, draft)!.telegram_user_id, null, "заготовка остаётся без Telegram, история цела");
  // без дублей по telegram_user_id
  assert.equal(listUsers(s.db).filter((u) => u.telegram_user_id === 500).length, 1);
});

test("/join: человек приглашения уже привязан к другому Telegram или отключён — отказ, код не гасится", () => {
  const s = setup();
  const a = s.invite(s.r1, "AAAAA", "Аня");
  acceptRoomInvite(s.db, a, tg(500), T);
  const again = s.invite(s.r2, "BBBBB", "Аня");
  assert.throws(() => acceptRoomInvite(s.db, again, tg(600), T), /привязан к другому человеку/);
  assert.ok(findRoomInvite(s.db, "BBBBB", T), "код действует");
  assert.equal(userByTelegram(s.db, 600), undefined);

  const b = s.invite(s.r1, "CCCCC", "Боб", "dev");
  patchUser(s.db, Number(s.inviteUserId("CCCCC")), { disabled: true });
  assert.throws(() => acceptRoomInvite(s.db, b, tg(700), T), /отключён/);
  assert.ok(findRoomInvite(s.db, "CCCCC", T));
});

test("приглашение до миграции (без user_id): человек находится или создаётся при /join", () => {
  const s = setup();
  const inv = s.invite(s.r1, "AAAAA", "Аня");
  s.db.prepare("UPDATE room_invites SET user_id = NULL").run();
  s.db.prepare("DELETE FROM project_members").run();
  const m = acceptRoomInvite(s.db, inv, tg(500), T);
  const uid = Number(s.memberUserId(m.member_id));
  assert.equal(getUser(s.db, uid)!.telegram_user_id, 500);
  assert.deepEqual(
    listProjectMembers(s.db, s.p1).map((x) => x.user_id),
    [uid],
  );
});

test("участники проекта целиком: у оставшихся дата и кто добавил прежние; владелец не отключается; имя по подписи", () => {
  const s = setup();
  const a = createUser(s.db, { name: "Аня", time: T }).id;
  const b = createUser(s.db, { name: "Боб", time: T }).id;
  putProjectMembers(s.db, s.p1, { members: [{ user_id: a, role: "member" }] }, { user_id: 1, time: T });
  const after = putProjectMembers(
    s.db,
    s.p1,
    { members: [{ user_id: a, role: "viewer" }, { user_id: b, role: "owner" }] },
    { user_id: null, time: LATER },
  );
  assert.deepEqual(
    after.map((m) => [m.user_id, m.role, m.added, m.added_by]),
    [
      [a, "viewer", T, 1],
      [b, "owner", LATER, null],
    ],
  );
  assert.throws(() => putProjectMembers(s.db, s.p1, { members: [{ user_id: 42, role: "member" }] }, { user_id: 1, time: T }), /не найден/);
  assert.equal(listProjectMembers(s.db, s.p1).length, 2, "отказ ничего не меняет");

  assert.throws(() => patchUser(s.db, 1, { disabled: true }), /владельца отключить нельзя/);
  assert.equal(patchUser(s.db, 99, { name: "x" }), undefined);
  assert.equal(ownerName(s.db), "Владелец");
  assert.equal(whoName(s.db, `user:${a}`), "Аня");
  assert.equal(whoName(s.db, "owner"), undefined);
  assert.equal(whoName(s.db, "user:999"), undefined);
});
