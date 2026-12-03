import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { EngineEvent, OrchestraPhase, ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertAgent } from "../src/db/agents.ts";
import {
  getOrchestra,
  insertOrchestra,
  insertOrchestraMessage,
  insertOrchestraRole,
  latestOrchestraBuild,
  listOrchestraMessages,
  listOrchestraRoles,
  updateOrchestra,
} from "../src/db/orchestra.ts";
import { sopState } from "../src/orchestra/sop-draft.ts";
import { getRun, listRuns, runningRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import {
  CONTINUE_TEXT,
  ENTER_TEXT,
  RESTART_TEXT,
  WAIT_OWNER_TEXT,
  chatPart,
  createOrchestraRunner,
  orchestraSpent,
  partSpent,
  phaseOfChat,
} from "../src/orchestra/rounds.ts";
import { TEAM_APPROVED_TEXT } from "../src/orchestra/team.ts";

type T = { after: (fn: () => void | Promise<void>) => void };

interface Call {
  kind: "team" | "next" | "reply";
  job: EngineJob;
  /** Номер раунда из имени файла (для команды — 0). */
  round: number;
  role?: string;
  phase?: "need" | "build";
}
type Script = (c: Call) => string | null | Promise<string | null>;
/** Ответ сценария с этим началом — файл не пишется, движок кончает с ошибкой (текст после префикса). */
const ENGINE_ERROR = "!engine-error ";
/** Ответ сценария с этим началом — файл не пишется, движок отвечает текстом и кончает с кодом 0. */
const ENGINE_TEXT = "!engine-text ";

const usage = (cost: number): EngineEvent => ({
  type: "usage",
  status: "ok",
  turns: 1,
  input: 1,
  output: 1,
  cache_read: 0,
  cache_write: 0,
  cost_usd: cost,
  model: "fake-1",
});

/** Поддельный движок: по тексту задания понимает, кто запущен (команда, модератор, роль), и пишет файл по сценарию. */
function fakeEngine(script: Script, calls: Call[], cost: () => number): EngineAdapter & { inflight: { now: number; max: number } } {
  const inflight = { now: 0, max: 0 };
  return {
    name: "fake",
    inflight,
    async *run(job) {
      let call: Call;
      let file: string;
      let error: string | null = null;
      let said: string | null = null;
      const next = /next-(\d+)\.json/.exec(job.prompt);
      const reply = /reply-(\d+)-([a-z0-9-]+)\.json/.exec(job.prompt);
      if (job.prompt.includes("собираешь команду")) {
        call = { kind: "team", job, round: 0 };
        file = "team.json";
      } else if (next) {
        const phase = job.prompt.includes("Часть чата: «что нужно»") ? "need" : "build";
        call = { kind: "next", job, round: Number(next[1]), phase };
        file = next[0];
      } else if (reply) {
        call = { kind: "reply", job, round: Number(reply[1]), role: reply[2]! };
        file = reply[0];
      } else throw new Error(`непонятное задание: ${job.prompt.slice(0, 80)}`);
      calls.push(call);
      inflight.now += 1;
      inflight.max = Math.max(inflight.max, inflight.now);
      try {
        await new Promise((r) => setTimeout(r, 5));
        const text = await script(call);
        if (text !== null && text.startsWith(ENGINE_ERROR)) {
          error = text.slice(ENGINE_ERROR.length);
        } else if (text !== null && text.startsWith(ENGINE_TEXT)) {
          said = text.slice(ENGINE_TEXT.length);
        } else if (text !== null && job.outDir && !job.signal.aborted) fs.writeFileSync(path.join(job.outDir, file), text);
      } finally {
        inflight.now -= 1;
      }
      if (said !== null) yield { type: "text", text: said };
      yield usage(cost());
      yield error === null ? { type: "end", exit_code: 0 } : { type: "end", exit_code: 1, error };
    },
  };
}

/** Ждёт, пока условие не выполнится (до 5 с). */
async function waitFor(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`не дождались: ${what}`);
}

const json = (v: unknown) => JSON.stringify(v);
const speak = (...roles: string[]) => json({ speakers: roles.map((role) => ({ role, about: `о деле: ${role}` })) });
const done = (summary: string) => json({ phase_done: { summary } });

const ROLES: [string, OrchestraPhase][] = [
  ["editor", "need"],
  ["analyst", "need"],
  ["ux", "need"],
  ["backend", "build"],
  ["frontend", "build"],
];

/** Ответы ролей по умолчанию: решения, поручение и открытый вопрос владельцу, чтобы итог было что собирать. */
function replyBody(role: string): string {
  if (role === "editor") {
    return json({
      text: "Нужна лента новостей",
      decisions: ["Лента — главная страница"],
      questions: [{ to: "owner", text: "Нужны комментарии?", blocking: false }],
    });
  }
  if (role === "backend") {
    return json({
      text: "Сделаю API",
      decisions: ["Хранить в SQLite"],
      tasks: [{ to: "frontend", text: "Нарисовать ленту" }],
    });
  }
  return json({ text: `Ответ ${role}` });
}

/** Модератор по умолчанию: «что нужно» — один раунд на трёх ролей и конец части, «как сделать» — backend и конец. */
function standardScript(): Script {
  const seen = { need: 0, build: 0 };
  return (c) => {
    if (c.kind === "reply") return replyBody(c.role!);
    if (c.kind === "next") {
      const n = (seen[c.phase!] += 1);
      if (c.phase === "need") return n === 1 ? speak("editor", "analyst", "ux") : done("Нужна лента новостей");
      return n === 1 ? speak("backend") : done("Делаем на SQLite");
    }
    return null;
  };
}

function teamJson(): string {
  const r = (key: string, phase: string) => ({
    key,
    title: `Роль ${key}`,
    rights: "worker",
    phase,
    instruction: `Инструкция ${key}`,
    from_role: null,
    model: { engine: "claude", id: "claude-sonnet-5-5" },
    knowledge: [],
    why: `зачем ${key}`,
  });
  return json({ roles: ROLES.map(([key, phase]) => r(key, phase)) });
}

interface World {
  db: ReturnType<typeof openDb>;
  runner: ReturnType<typeof createOrchestraRunner>;
  engine: ReturnType<typeof fakeEngine>;
  calls: Call[];
  events: ServerEvent[];
  id: number;
  buildId: number;
  projectId: number;
  root: string;
  plansDir: string;
  mk(): ReturnType<typeof createOrchestraRunner>;
}

/** Оркестр с командой из пяти ролей, уже одобренной (без шага команды), и свежий движок со сценарием. */
function world(
  t: T,
  script: Script,
  opts: { max_rounds?: number; max_cost?: number; cost?: number; seed?: boolean; autopilot?: boolean } = {},
): World {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-orch-rounds-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const db = openDb(":memory:");
  const project = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-11-27 10:00");
  const { orchestra, build } = insertOrchestra(db, {
    project_id: project.id,
    goal: "Новостной портал",
    autopilot: opts.autopilot ?? false,
    ...(opts.max_rounds !== undefined ? { max_rounds: opts.max_rounds } : {}),
    ...(opts.max_cost !== undefined ? { max_cost: opts.max_cost } : {}),
    created: "2026-11-27 10:00:00",
  });
  if (opts.seed !== false) {
    for (const [key, phase] of ROLES) {
      const agent = insertAgent(db, { name: `${key}-sonnet`, role: "worker", engine: "claude", model: "claude-sonnet-5-5", allowed_commands: [] });
      insertOrchestraRole(db, { build_id: build.id, key, title: `Роль ${key}`, rights: "worker", phase, instruction: `Инструкция ${key}`, agent_id: agent.id });
    }
    insertOrchestraMessage(db, { build_id: build.id, author: "orchestrator", kind: "system", text: `${TEAM_APPROVED_TEXT} владельцем`, created: "2026-11-27 10:01:00" });
  }
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  const calls: Call[] = [];
  const engine = fakeEngine(script, calls, () => opts.cost ?? 0.01);
  const plansDir = path.join(root, "plans");
  const runners: ReturnType<typeof createOrchestraRunner>[] = [];
  const mk = () => {
    const r = createOrchestraRunner({ db, bus, engines: { claude: engine }, plansDir });
    runners.push(r);
    return r;
  };
  const runner = mk();
  t.after(async () => {
    for (const r of runners) await r.stopAll();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { db, runner, engine, calls, events, id: orchestra.id, buildId: build.id, projectId: project.id, root, plansDir, mk };
}

const texts = (w: World) => listOrchestraMessages(w.db, w.buildId).map((m) => `${m.author}/${m.kind}: ${m.text}`);
const status = (w: World) => getOrchestra(w.db, w.id)!.status;

test("ACK всех ролей завершает обе фазы без дополнительных раундов модератора", async (t) => {
  const w = world(t, (c) => c.kind === "reply" ? json({ text: "ACK" }) :
    c.kind === "next" ? (c.phase === "need" ? speak("editor", "analyst", "ux") : speak("backend", "frontend")) : null);
  w.runner.kick(w.id);
  await w.runner.idle();
  assert.equal(status(w), "summary");
  assert.equal(w.calls.filter((c) => c.kind === "next").length, 2);
  assert.equal(w.calls.filter((c) => c.kind === "reply").length, 5);
  assert.ok(texts(w).some((s) => s.includes("Все роли ACK")));
  assert.ok(!texts(w).some((s) => s.includes("Достигнут потолок")));
});

test("OBJECTION сбрасывает ACK параллельного раунда; роли согласуют новый SOP", async (t) => {
  const w = world(t, (c) => {
    if (c.kind === "next") return c.phase === "need" ? speak("editor", "analyst", "ux") : speak("backend", "frontend");
    if (c.kind === "reply") {
      if (c.round === 1 && c.role === "editor") return json({ text: "OBJECTION: spec: Лента с поиском" });
      if (c.round === 2) assert.match(c.job.prompt, /Лента с поиском/);
      return json({ text: "ACK" });
    }
    return null;
  });
  w.runner.kick(w.id);
  await w.runner.idle();
  assert.equal(status(w), "summary");
  assert.equal(w.calls.filter((c) => c.kind === "next").length, 3);
  const o = getOrchestra(w.db, w.id)!;
  const sop = sopState(o.goal, listOrchestraRoles(w.db, w.buildId), listOrchestraMessages(w.db, w.buildId));
  assert.deepEqual(sop.draft.spec, ["Лента с поиском"]);
});

test("ACK только части ролей не образует кворум", async (t) => {
  const w = world(t, (c) => c.kind === "reply" ? json({ text: "ACK" }) : speak("editor"), { max_rounds: 2 });
  w.runner.kick(w.id);
  await w.runner.idle();
  assert.ok(!texts(w).some((s) => s.includes("Все роли ACK")));
  assert.ok(texts(w).some((s) => s.includes("Достигнут потолок")));
});

test("полный путь: команда → что нужно → как сделать → итог (автопилот, через start)", async (t) => {
  const base = standardScript();
  const w = world(t, (c) => (c.kind === "team" ? teamJson() : base(c)), { seed: false, autopilot: true });
  w.runner.start(w.id);
  await w.runner.idle();

  assert.equal(status(w), "summary");
  const build = latestOrchestraBuild(w.db, w.id)!;
  assert.equal(build.status, "summary");

  const msgs = listOrchestraMessages(w.db, w.buildId);
  const sys = msgs.filter((m) => m.kind === "system").map((m) => m.text);
  assert.ok(sys.some((s) => s.startsWith("Команда:")));
  assert.ok(sys.some((s) => s.startsWith(TEAM_APPROVED_TEXT)));
  const enter = sys.findIndex((s) => s.startsWith(ENTER_TEXT));
  assert.ok(enter > 0, "после части «что нужно» есть сообщение «Заходят»");
  assert.equal(sys[enter], `${ENTER_TEXT} Роль backend, Роль frontend`);
  assert.ok(sys.some((s) => s.startsWith("Часть «что нужно» закончена: Нужна лента")));
  assert.ok(sys.some((s) => s.startsWith("Часть «как сделать» закончена: Делаем на SQLite")));

  // роль «как сделать» не говорила до «Заходят», а «что нужно» — не после
  const idxOf = (author: string) => msgs.findIndex((m) => m.author === author && m.kind === "message");
  const enterId = msgs.find((m) => m.kind === "system" && m.text.startsWith(ENTER_TEXT))!.id;
  assert.ok(msgs[idxOf("editor")]!.id < enterId);
  assert.ok(msgs[idxOf("backend")]!.id > enterId);

  // итог: решения, поручения, открытые вопросы
  assert.match(build.summary, /^# Итог обсуждения/);
  assert.match(build.summary, /## Решения[\s\S]*Лента — главная страница[\s\S]*Хранить в SQLite/);
  assert.match(build.summary, /## Кто что делает\n- Роль frontend: Нарисовать ленту \(поручил: Роль backend\)/);
  assert.match(build.summary, /## Открытые вопросы\n- владельцу: Нужны комментарии\?/);
  assert.equal(sys[sys.length - 1], "Итог обсуждения готов.");
  assert.ok(w.events.some((e) => e.type === "orchestra.changed" && e.orchestra.status === "summary"));
  // нет живых запусков
  assert.equal(runningRuns(w.db).length, 0);
});

test("роли раунда отвечают одновременно, не больше трёх", async (t) => {
  // Держим ответы первого раунда до прихода всех трёх ролей, чтобы проверка параллельности не зависела от скорости I/O.
  const base = standardScript();
  let arrived = 0;
  let release!: () => void;
  const allArrived = new Promise<void>((r) => {
    release = r;
  });
  const w = world(t, async (c) => {
    if (c.kind === "reply" && c.round === 1) {
      arrived += 1;
      if (arrived >= 3) {
        release();
      } else {
        await new Promise<void>((resolve) => {
          const onAbort = () => unblock();
          const timer = setTimeout(() => {
            release();
            unblock();
          }, 5000);
          function unblock() {
            clearTimeout(timer);
            c.job.signal.removeEventListener("abort", onAbort);
            resolve();
          }
          if (c.job.signal.aborted) {
            unblock();
            return;
          }
          c.job.signal.addEventListener("abort", onAbort, { once: true });
          void allArrived.then(unblock);
        });
      }
    }
    return base(c);
  });
  w.runner.kick(w.id);
  await w.runner.idle();
  assert.equal(status(w), "summary");
  assert.equal(w.engine.inflight.max, 3);
  const need = w.calls.filter((c) => c.kind === "reply" && c.round === 1);
  assert.deepEqual(need.map((c) => c.role).sort(), ["analyst", "editor", "ux"]);
  // раунд, где слово получили трое: все три ответа в одном раунде
  const round2 = listOrchestraMessages(w.db, w.buildId).filter((m) => m.round === 1 && m.kind === "message");
  assert.equal(round2.length, 3);
});

test("слово модератору и неизвестные роли: чужие роли и роли другой части пропускаются", async (t) => {
  let n = 0;
  const w = world(t, (c) => {
    if (c.kind === "reply") return replyBody(c.role!);
    if (c.kind === "next") {
      n += 1;
      if (n === 1) return speak("backend", "ghost", "editor"); // backend — не та часть
      return c.phase === "need" ? done("x") : done("y");
    }
    return null;
  });
  w.runner.kick(w.id);
  await w.runner.idle();
  const msgs = texts(w);
  assert.ok(msgs.some((m) => m.includes("ghost") && m.includes("пропущены")));
  assert.equal(w.calls.filter((c) => c.kind === "reply").length, 1);
  assert.equal(w.calls.find((c) => c.kind === "reply")!.role, "editor");
});

test("владелец написал роли — она отвечает первой, оркестр в этот раунд не запускается", async (t) => {
  const w = world(t, standardScript());
  insertOrchestraMessage(w.db, { build_id: w.buildId, author: "owner", to: ["analyst"], kind: "message", text: "Аналитик, а сколько нас?", created: "2026-11-27 10:02:00" });
  w.runner.kick(w.id);
  await w.runner.idle();

  assert.equal(status(w), "summary");
  const firstReply = w.calls.findIndex((c) => c.kind === "reply");
  assert.equal(w.calls[0]!.kind, "reply", "первым запущен не оркестр, а роль");
  assert.equal(w.calls[firstReply]!.role, "analyst");
  assert.equal(w.calls[firstReply]!.round, 1);
  assert.equal(w.calls.find((c) => c.kind === "next")!.round, 2, "оркестр — только со второго раунда");
  const m = listOrchestraMessages(w.db, w.buildId);
  const owner = m.find((x) => x.author === "owner")!;
  const hint = m.find((x) => x.text.startsWith("Слово по просьбе владельца"))!;
  assert.equal(hint.text, "Слово по просьбе владельца: Роль analyst");
  assert.ok(hint.id > owner.id);
});

test("владелец пишет роли чужой части — слово по просьбе не даётся", async (t) => {
  const w = world(t, standardScript());
  insertOrchestraMessage(w.db, { build_id: w.buildId, author: "owner", to: ["backend"], kind: "message", text: "Бэкенд, ты тут?", created: "2026-11-27 10:02:00" });
  w.runner.kick(w.id);
  await w.runner.idle();
  assert.equal(w.calls[0]!.kind, "next");
  assert.ok(!texts(w).some((x) => x.includes("по просьбе владельца")));
});

test("блокирующий вопрос владельцу ставит паузу, ответ владельца снимает её", async (t) => {
  const base = standardScript();
  const w = world(t, (c) => {
    if (c.kind === "reply" && c.role === "editor") {
      return json({ text: "Нужен бюджет", questions: [{ to: "owner", text: "Какой бюджет?", blocking: true }] });
    }
    return base(c);
  });
  w.runner.kick(w.id);
  await w.runner.idle();

  assert.equal(status(w), "paused");
  assert.equal(latestOrchestraBuild(w.db, w.id)!.status, "paused");
  const msgs = listOrchestraMessages(w.db, w.buildId);
  assert.equal(msgs[msgs.length - 1]!.text, WAIT_OWNER_TEXT);
  const asked = w.calls.length;
  const q = msgs.find((m) => m.kind === "question")!;
  assert.equal(q.blocking, true);

  // обычное сообщение владельца (без reply_to) паузу не снимает
  const plain = insertOrchestraMessage(w.db, { build_id: w.buildId, author: "owner", kind: "message", text: "Подумаю", created: "2026-11-27 10:05:00" });
  w.runner.ownerMessage(w.id, plain);
  await w.runner.idle();
  assert.equal(status(w), "paused");
  assert.equal(w.calls.length, asked);

  // ответ на вопрос — продолжение
  const answer = insertOrchestraMessage(w.db, { build_id: w.buildId, author: "owner", kind: "message", text: "Бюджет 100 тысяч", reply_to: q.id, created: "2026-11-27 10:06:00" });
  w.runner.ownerMessage(w.id, answer);
  await w.runner.idle();
  assert.equal(status(w), "summary");
  assert.match(latestOrchestraBuild(w.db, w.id)!.summary, /## Открытые вопросы\n(?!.*Какой бюджет)/);
});

test("пауза и продолжение через kick: цикл встаёт между раундами и идёт дальше", async (t) => {
  const base = standardScript();
  let w!: World;
  let paused = false;
  w = world(t, (c) => {
    if (c.kind === "next" && !paused) {
      paused = true;
      // владелец ставит паузу посреди первого раунда
      updateOrchestra(w.db, w.id, { status: "paused", updated: "2026-11-27 10:03:00" });
    }
    return base(c);
  });
  w.runner.kick(w.id);
  await w.runner.idle();
  assert.equal(status(w), "paused", "после раунда цикл остановился");
  const before = w.calls.length;
  assert.ok(before >= 1);

  updateOrchestra(w.db, w.id, { status: "running", updated: "2026-11-27 10:04:00" });
  w.runner.kick(w.id);
  await w.runner.idle();
  assert.equal(status(w), "summary");
});

test("потолок раундов: итог по тому, что есть, и сообщение с причиной", async (t) => {
  const w = world(
    t,
    (c) => (c.kind === "reply" ? replyBody(c.role!) : c.kind === "next" ? speak("editor") : null),
    { max_rounds: 2 },
  );
  w.runner.kick(w.id);
  await w.runner.idle();

  assert.equal(status(w), "summary");
  assert.equal(w.calls.filter((c) => c.kind === "next").length, 2);
  const msgs = texts(w);
  assert.ok(msgs.some((m) => m.includes("Достигнут потолок раундов (2) — итог по тому, что есть.")), msgs.join("\n"));
  const build = latestOrchestraBuild(w.db, w.id)!;
  assert.match(build.summary, /Обсуждение остановлено раньше срока: Достигнут потолок раундов \(2\)/);
  assert.match(build.summary, /Лента — главная страница/);
});

test("потолок расхода: считаются модератор и команда, раунды после потолка не идут", async (t) => {
  const w = world(
    t,
    (c) => (c.kind === "reply" ? replyBody(c.role!) : c.kind === "next" ? speak("editor") : null),
    { max_cost: 0.05, cost: 0.02 },
  );
  w.runner.kick(w.id);
  await w.runner.idle();

  assert.equal(status(w), "summary");
  // раунд = модератор (0.02) + роль (0.02): после двух раундов 0.08 ≥ 0.05
  assert.equal(w.calls.filter((c) => c.kind === "reply").length, 2);
  assert.ok(Math.abs(orchestraSpent(w.db, w.id) - 0.08) < 1e-9);
  assert.ok(texts(w).some((m) => m.includes("Достигнут потолок расхода (0.05 $)")));
});

test("продолжение: часть, фаза и потолки считаются от последнего «Продолжение обсуждения»", async (t) => {
  const w = world(
    t,
    (c) => (c.kind === "reply" ? replyBody(c.role!) : c.kind === "next" ? speak("editor") : null),
    { max_rounds: 2, max_cost: 0.05, cost: 0.01 },
  );
  w.runner.kick(w.id);
  await w.runner.idle();
  assert.equal(status(w), "summary");
  assert.equal(w.calls.filter((c) => c.kind === "next").length, 2);

  const all = listOrchestraMessages(w.db, w.buildId);
  assert.equal(chatPart(all).base, 0);
  assert.equal(chatPart(all).messages.length, all.length);
  const cont = insertOrchestraMessage(w.db, { build_id: w.buildId, author: "orchestrator", kind: "system", text: CONTINUE_TEXT, round: 2, created: "2026-11-27 10:09:00" });
  const part = chatPart(listOrchestraMessages(w.db, w.buildId));
  assert.equal(part.base, 2);
  assert.deepEqual(part.messages, []);
  assert.equal(partSpent(w.db, part.messages), 0);
  assert.ok(orchestraSpent(w.db, w.id) > 0, "общий расход оркестра не обнуляется");
  assert.equal(phaseOfChat([...all, cont]), "need");

  updateOrchestra(w.db, w.id, { status: "running", updated: "2026-11-27 10:09:00" });
  w.runner.kick(w.id);
  await w.runner.idle();
  assert.equal(status(w), "summary");
  const rounds = w.calls.filter((c) => c.kind === "next").map((c) => c.round);
  assert.deepEqual(rounds, [1, 2, 3, 4], "номера раундов продолжают расти, потолок — заново на два раунда");
  assert.match(w.calls.filter((c) => c.kind === "next")[2]!.job.prompt, /Сейчас раунд 1 из 2/);
});

test("phaseOfChat: «Заходят» до продолжения не считается", () => {
  const m = (id: number, text: string) =>
    ({ id, build_id: 1, author: "orchestrator", to: [], kind: "system", text, reply_to: null, blocking: false, round: 1, run_id: null, task_id: null, created: "2026-11-27 10:00:00" }) as never;
  assert.equal(phaseOfChat([m(1, `${ENTER_TEXT} Бэкенд`)]), "build");
  assert.equal(phaseOfChat([m(1, `${ENTER_TEXT} Бэкенд`), m(2, CONTINUE_TEXT)]), "need");
  assert.equal(phaseOfChat([m(1, CONTINUE_TEXT), m(2, `${ENTER_TEXT} Бэкенд`)]), "build");
  assert.equal(phaseOfChat([]), "need");
});

test("роль упёрлась в лимит расхода движка — чат сразу на паузе, раунды не тратятся", async (t) => {
  const w = world(
    t,
    (c) =>
      c.kind === "reply" && c.role === "analyst"
        ? `${ENGINE_ERROR}You hit your spend cap set by the owner of your workspace.`
        : c.kind === "reply"
          ? replyBody(c.role!)
          : c.kind === "next"
            ? speak("editor", "analyst")
            : null,
    { max_rounds: 10 },
  );
  w.runner.kick(w.id);
  await w.runner.idle();

  assert.equal(status(w), "paused");
  assert.equal(w.calls.filter((c) => c.kind === "next").length, 1);
  const msgs = texts(w);
  assert.ok(msgs.some((m) => m.includes("Роль analyst не ответила") && m.includes("spend cap")), msgs.join("\n"));
  assert.match(msgs[msgs.length - 1]!, /Пауза: Роль analyst — движок claude упёрся в лимит расхода.*«Продолжить»/);
});

test("роль не отвечает два раза подряд — пауза; один сбой чат не останавливает", async (t) => {
  const w = world(
    t,
    (c) => (c.kind === "reply" ? (c.role === "ux" ? null : replyBody(c.role!)) : c.kind === "next" ? speak("editor", "ux") : null),
    { max_rounds: 10 },
  );
  w.runner.kick(w.id);
  await w.runner.idle();

  assert.equal(status(w), "paused");
  assert.equal(w.calls.filter((c) => c.kind === "next").length, 2);
  const msgs = texts(w);
  assert.equal(msgs.filter((m) => m.includes("Роль ux не ответила: файл ответа не создан")).length, 2);
  assert.match(msgs[msgs.length - 1]!, /Пауза: Роль ux не ответила 2 раза подряд/);
});

test("модератор не пишет файл дважды подряд — оркестр failed с причиной", async (t) => {
  const w = world(t, () => null);
  w.runner.kick(w.id);
  await w.runner.idle();
  assert.equal(status(w), "failed");
  const msgs = texts(w);
  assert.equal(msgs.filter((m) => m.includes("Оркестр не смог назначить раунд")).length, 2);
  assert.ok(msgs.some((m) => m.includes("файл next-2.json не создан")));
  assert.ok(msgs[msgs.length - 1]!.includes("Чат остановлен из-за ошибки"));
});

test("остановка посреди раунда прерывает живые запуски", async (t) => {
  let release = false;
  const base = standardScript();
  const w = world(t, async (c) => {
    if (c.kind === "reply") {
      while (!release && !c.job.signal.aborted) await new Promise((r) => setTimeout(r, 5));
      return replyBody(c.role!);
    }
    return base(c);
  });
  w.runner.kick(w.id);
  await waitFor(() => w.calls.filter((c) => c.kind === "reply").length === 3, "три роли в работе");
  assert.equal(w.engine.inflight.now, 3);

  // как в API: сначала статус, потом остановка запусков
  updateOrchestra(w.db, w.id, { status: "stopped", updated: "2026-11-27 10:07:00" });
  await w.runner.stop(w.id);

  assert.equal(status(w), "stopped");
  assert.equal(w.engine.inflight.now, 0);
  const runs = listRuns(w.db, { projectId: w.projectId }).filter((r) => r.agent !== "orchestra");
  assert.equal(runs.length, 3);
  for (const r of runs) assert.equal(getRun(w.db, r.id)!.status, "stopped");
  // новых раундов нет, итога нет
  const before = w.calls.length;
  await w.runner.idle();
  assert.equal(w.calls.length, before);
  assert.equal(latestOrchestraBuild(w.db, w.id)!.summary, "");
  assert.ok(!texts(w).some((m) => m.includes("Итог обсуждения готов")));
});

test("перезапуск сервиса: running продолжается с текущего раунда, сообщение об этом", async (t) => {
  let release = false;
  const base = standardScript();
  const w = world(t, async (c) => {
    if (c.kind === "reply") {
      while (!release && !c.job.signal.aborted) await new Promise((r) => setTimeout(r, 5));
      return replyBody(c.role!);
    }
    return base(c);
  });
  w.runner.kick(w.id);
  await waitFor(() => w.calls.filter((c) => c.kind === "reply").length === 3, "три роли в работе");
  // «сервис остановлен»: запуски прерваны, оркестр в базе остался running
  await w.runner.stopAll();
  assert.equal(status(w), "running");
  const roundBefore = listOrchestraMessages(w.db, w.buildId).reduce((max, m) => Math.max(max, m.round), 0);
  assert.equal(roundBefore, 1);

  release = true;
  const again = w.mk();
  again.resumeAll();
  await again.idle();

  assert.equal(status(w), "summary");
  const msgs = listOrchestraMessages(w.db, w.buildId);
  assert.equal(msgs.filter((m) => m.text === RESTART_TEXT).length, 1);
  // старые сообщения на месте, новые раунды идут дальше по номерам
  const rounds = w.calls.filter((c) => c.kind === "next").map((c) => c.round);
  assert.ok(rounds.every((r, i) => i === 0 || r > rounds[i - 1]!), `номера раундов растут: ${rounds.join(",")}`);
  assert.ok(Math.min(...rounds.slice(1)) > roundBefore);
  // часть «что нужно» не начинается заново после перезапуска, пока «Заходят» не было — но и не пропускается
  assert.ok(texts(w).some((m) => m.startsWith(`orchestrator/system: ${ENTER_TEXT}`)));
});

test("перезапуск до готовой команды: оркестр без ролей собирает команду заново и доходит до итога", async (t) => {
  const base = standardScript();
  const w = world(t, (c) => (c.kind === "team" ? teamJson() : base(c)), { seed: false, autopilot: true });
  w.mk().resumeAll();
  await waitFor(() => status(w) === "summary", "итог после перезапуска");
  assert.ok(w.calls.some((c) => c.kind === "team"));
});

test("перезапуск: оркестр на паузе или с неодобренной командой сам не стартует", async (t) => {
  const w = world(t, standardScript());
  updateOrchestra(w.db, w.id, { status: "paused", updated: "2026-11-27 10:08:00" });
  const r = w.mk();
  r.resumeAll();
  await r.idle();
  assert.equal(w.calls.length, 0);
  assert.equal(status(w), "paused");
});

test("onSummary: вызывается один раз после статуса summary; ошибка хука не ломает итог", async (t) => {
  const w = world(t, standardScript());
  const seen: { id: number; status: string | undefined }[] = [];
  const r = createOrchestraRunner({
    db: w.db,
    bus: new EventBus(),
    engines: { claude: w.engine },
    plansDir: w.plansDir,
    onSummary: (id) => {
      seen.push({ id, status: getOrchestra(w.db, id)?.status });
      throw new Error("хук упал");
    },
  });
  t.after(() => r.stopAll());
  r.kick(w.id);
  await r.idle();
  assert.deepEqual(seen, [{ id: w.id, status: "summary" }]);
  assert.equal(status(w), "summary");
  assert.equal(latestOrchestraBuild(w.db, w.id)!.status, "summary");
});

test("spend cap пришёл текстом движка при коде 0 — тоже пауза с причиной", async (t) => {
  const w = world(
    t,
    (c) =>
      c.kind === "reply" && c.role === "analyst"
        ? `${ENGINE_TEXT}You hit your spend cap set by the owner of your workspace.`
        : c.kind === "reply"
          ? replyBody(c.role!)
          : c.kind === "next"
            ? speak("editor", "analyst")
            : null,
    { max_rounds: 10 },
  );
  w.runner.kick(w.id);
  await w.runner.idle();

  assert.equal(status(w), "paused");
  assert.equal(w.calls.filter((c) => c.kind === "next").length, 1);
  const msgs = texts(w);
  assert.match(msgs[msgs.length - 1]!, /Пауза: Роль analyst — движок claude упёрся в лимит расхода.*«Продолжить»/);
});

test("сообщение владельца в остановленный из-за ошибки чат возвращает его в работу", async (t) => {
  const w = world(t, standardScript(), { max_rounds: 10 });
  updateOrchestra(w.db, w.id, { status: "failed", updated: "2026-11-27 10:02:00" });
  const msg = insertOrchestraMessage(w.db, { build_id: w.buildId, author: "owner", kind: "message", text: "?", created: "2026-11-27 10:03:00" });
  w.runner.ownerMessage(w.id, msg);
  await w.runner.idle();

  assert.equal(status(w), "summary");
  assert.ok(w.calls.some((c) => c.kind === "next"), "после сообщения владельца идёт новый раунд");
  assert.ok(texts(w).some((m) => m.includes("Чат возвращён в работу")));
});

test("сообщение в сломанный чат без одобренной команды его не оживляет", async (t) => {
  const w = world(t, () => null, { seed: false });
  updateOrchestra(w.db, w.id, { status: "failed", updated: "2026-11-27 10:02:00" });
  const msg = insertOrchestraMessage(w.db, { build_id: w.buildId, author: "owner", kind: "message", text: "?", created: "2026-11-27 10:03:00" });
  w.runner.ownerMessage(w.id, msg);
  await w.runner.idle();
  assert.equal(status(w), "failed");
  assert.equal(w.calls.length, 0);
});
