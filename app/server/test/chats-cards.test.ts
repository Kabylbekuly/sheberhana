import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, ServerEventSchema, parseChatCard } from "@sheberhana/shared";
import type { ChatCard, ServerEvent } from "@sheberhana/shared";
import { EventBus } from "../src/core/bus.ts";
import { cardsChanged, postCard } from "../src/chats/cards.ts";
import { createChat, listChatMessages } from "../src/db/chats.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { DbError } from "../src/db/tx.ts";

const T0 = "2026-12-03 10:00";

function setup(t: { after: (fn: () => void) => void }) {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  const off = bus.on((e) => events.push(ServerEventSchema.parse(e)));
  t.after(() => {
    off();
    db.close();
  });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const pid2 = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other" }), T0).id;
  const chat = createChat(db, { project_id: pid }).id;
  return { db, bus, events, pid, pid2, chat };
}

test("postCard: системное сообщение kind card с JSON карточки и событие chat.message", (t) => {
  const { db, bus, events, pid, chat } = setup(t);
  const card: ChatCard = { type: "question", task_id: "SPR-1-SERVER-X", event_id: 7 };
  const msg = postCard(db, bus, { project_id: pid, chat_id: chat, card, time: "2026-12-03 10:01:00" });
  assert.equal(msg.author, "system");
  assert.equal(msg.kind, "card");
  assert.deepEqual(parseChatCard(msg.text), card);
  assert.deepEqual(listChatMessages(db, chat).items, [msg]);
  assert.deepEqual(events, [{ type: "chat.message", project_id: pid, chat_id: chat, message: msg }]);
});

test("postCard: чат чужого проекта и битая карточка — DbError, без записи и событий", (t) => {
  const { db, bus, events, pid, pid2, chat } = setup(t);
  assert.throws(
    () => postCard(db, bus, { project_id: pid2, chat_id: chat, card: { type: "task", link_id: 1 } }),
    (e: unknown) => e instanceof DbError && e.code === "not_found",
  );
  assert.throws(
    () => postCard(db, bus, { project_id: pid, chat_id: chat, card: { type: "task" } as unknown as ChatCard }),
    (e: unknown) => e instanceof DbError && e.code === "invalid",
  );
  assert.equal(listChatMessages(db, chat).items.length, 0);
  assert.equal(events.length, 0);
});

test("cardsChanged: событие chat.cards", (t) => {
  const { bus, events, pid, chat } = setup(t);
  cardsChanged(bus, pid, chat);
  assert.deepEqual(events, [{ type: "chat.cards", project_id: pid, chat_id: chat }]);
});
