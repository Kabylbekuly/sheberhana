import "./helpers/check-sandbox.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { z } from "zod";
import { RunSchema, RunStepSchema, ServerEventSchema, UsageSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { claudeArgs, claudeBoardHelp } from "../src/engines/claude.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { checkRunnable, roundCost, runLogPath } from "../src/runner/worker.ts";
import { makeScenario } from "./helpers/scenario.ts";
import type { Scenario } from "./helpers/scenario.ts";
import { eventRunStep } from "../src/runner/session.ts";

test("последний шаг: только метаданные, команды без секретов, максимум 80 символов", () => {
  const at = "2026-11-29 12:00:00";
  const step = (tool: string, text: string) => RunStepSchema.parse(eventRunStep({ type: "step", tool, text }, at));
  assert.equal(step("Read", "app/server/a.ts\nPRIVATE FILE BODY").text, "читает app/server/a.ts");
  assert.equal(step("file_change", "update app/a.ts, add app/b.ts").text, "меняет app/a.ts");
  assert.equal(step("Write", '{"content":"SECRET"}').text, "меняет файл");
  assert.equal(step("shell", "cat app/a.ts").kind, "read");
  assert.equal(step("Bash", "npm test --token SECRET").text, "запускает npm test");
  assert.equal(step("shell", "curl -H 'Authorization: Bearer SECRET' https://user:pass@host").text, "запускает curl");
  assert.equal(step("shell", "TOKEN=SECRET npm test").text, "запускает команду");
  assert.equal(step("shell", "git commit -m 'SECRET'").text, "запускает git commit");
  assert.equal(step("Bash", "npm run " + "a".repeat(160)).text.length, 80);
  assert.ok(step("Bash", "npm run " + "a".repeat(160)).text.endsWith("…"));
  assert.equal(step("AskUserQuestion", "SECRET question").text, "ждёт ответа владельца");
  assert.equal(step("shell", "/tmp/tasks/sheber ask SPR-1-A-ONE SECRET").kind, "ask");
  assert.equal(step("unknown", "SECRET").kind, "other");
  assert.equal(eventRunStep({ type: "text", text: "PRIVATE FILE BODY" }, at)?.text, "обдумывает задачу");
  assert.equal(eventRunStep({ type: "end", exit_code: 0 }, at), undefined);
});

for (const ending of ["end", "throw", "eof", "stop"] as const) {
  test(`живые шаги в сокете и API, очистка: ${ending}`, async () => {
    let s: Scenario;
    const snapshots: unknown[] = [];
    const events: EngineEvent[] = [
      { type: "step", tool: "Read", text: "app/a.ts\nSECRET" },
      { type: "step", tool: "Edit", text: "app/a.ts" },
      { type: "step", tool: "Bash", text: "npm test --token SECRET" },
      { type: "text", text: "SECRET" },
      { type: "step", tool: "AskUserQuestion", text: "SECRET" },
    ];
    const adapter: EngineAdapter = {
      name: "steps",
      async *run(job) {
        for (const event of events) {
          yield event;
          for (const url of ["/api/tasks", "tasks", `tasks/${job.taskId}`, "runs"]) {
            const { body } = await s.api("GET", url);
            snapshots.push(url === "runs" ? body[0].run.last_step : Array.isArray(body) ? body[0].last_step : body.last_step);
          }
        }
        if (ending === "throw") throw new Error("fake crash");
        if (ending === "stop") {
          await new Promise<void>((resolve) => {
            if (job.signal.aborted) resolve();
            else job.signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        if (ending !== "eof") yield { type: "end", exit_code: ending === "stop" ? null : 0 };
      },
    };
    s = await makeScenario({ engines: { steps: adapter } });
    open.push(s);
    await s.mk("SPR-1-A-STEP", "shared.txt");
    await s.app.ready();
    const socket = await s.app.injectWS("/api/events?token=scenario-token");
    const messages: ReturnType<typeof ServerEventSchema.parse>[] = [];
    socket.on("message", (data: { toString(): string }) => messages.push(ServerEventSchema.parse(JSON.parse(data.toString()))));
    try {
      assert.equal((await s.api("POST", "runners", { count: 1, engine: "steps" })).status, 201);
      if (ending === "stop") {
        const deadline = Date.now() + 10000;
        while (snapshots.length < 20 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
        await s.api("POST", "runners/stop", {});
      }
      await s.waitIdle();
      assert.equal(snapshots.length, 20);
      const expected = events.map((e) => eventRunStep(e, "2026-11-29 12:00:00")!);
      for (let i = 0; i < snapshots.length; i++) {
        const step = RunStepSchema.parse(snapshots[i]);
        assert.equal(step.kind, expected[Math.floor(i / 4)]!.kind);
        assert.equal(step.text, expected[Math.floor(i / 4)]!.text);
      }
      const started = messages.find((e) => e.type === "run.started" && e.run.engine === "steps");
      assert.ok(started?.type === "run.started");
      const received = messages.filter((e) => e.type === "run.step").filter((e) => e.run_id === started.run.id);
      assert.deepEqual(received.map((e) => e.step?.kind ?? null), ["read", "edit", "run", "think", "ask", null]);
      assert.ok(!JSON.stringify(received).includes("SECRET"));
      for (const url of ["/api/tasks", "tasks", "tasks/SPR-1-A-STEP", "runs"]) {
        assert.ok(!JSON.stringify((await s.api("GET", url)).body).includes('"last_step"'), url);
      }
    } finally {
      socket.terminate();
    }
  });
}

// Живой запуск (проба 25.11): команды проекта до движка, указания в задании, лог запуска через API, цена в журнале.

const RunsSchema = z.array(z.object({ run: RunSchema, usage: UsageSchema.nullable() }));
const COST = 0.06078220000000001;

/** Поддельный движок, который запоминает задания и сообщает «живую» цену с хвостом. */
function spy(): { adapter: EngineAdapter; jobs: EngineJob[] } {
  const fake = createFakeAdapter({ delayMs: 20 });
  const jobs: EngineJob[] = [];
  return {
    jobs,
    adapter: {
      name: "spy",
      boardHelp: claudeBoardHelp,
      async *run(job: EngineJob): AsyncIterable<EngineEvent> {
        jobs.push({ ...job, allowedCommands: [...job.allowedCommands] });
        for await (const ev of fake.run(job)) yield ev.type === "usage" ? { ...ev, cost_usd: COST } : ev;
      },
    },
  };
}

const open: Scenario[] = [];
after(async () => {
  for (const s of open) await s.close();
});

async function scenario(project: Record<string, unknown>) {
  const sp = spy();
  const s = await makeScenario({ engines: { spy: sp.adapter }, project, delayMs: 20 });
  open.push(s);
  return { s, jobs: sp.jobs };
}

async function runOnce(s: Scenario, count = 1): Promise<void> {
  const r = await s.api("POST", "runners", { count, engine: "spy", auto_merge: true });
  assert.equal(r.status, 201);
  await s.waitIdle();
}

test("команды проекта доходят до job.allowedCommands и --allowedTools claude, задание с указаниями, лог и цена", async () => {
  const { s, jobs } = await scenario({ commands: ["sh"] });
  // белый список команд — только у задачи с галочкой «Безопасность»; на доверии разрешено всё в песочнице
  await s.mk("SPR-1-A-ONE", "shared.txt", "P2", { strict_security: true });
  await runOnce(s);

  const t = await s.task("SPR-1-A-ONE");
  assert.equal(t.status, "done");
  assert.ok(t.merged, "задача слита");

  // «Безопасность» добавляет запуск линзы security — считаем только исполнителя
  const work = jobs.filter((j) => j.role === "worker");
  assert.equal(work.length, 1);
  const job = work[0]!;
  assert.deepEqual(job.allowedCommands, ["sh"]);
  const args = claudeArgs(job);
  const allow = args.slice(args.indexOf("--allowedTools") + 1);
  assert.ok(allow.includes("Bash(sh)"), "команда проекта в --allowedTools точным правилом");
  assert.ok(!allow.includes("Bash(sh:*)"), "шелл не разрешается префиксом со звёздочкой");

  // задание: (а) доска отдельно и полным путём, (б) git отдельно, (в) разрешённые команды и check, (г) не сдаваться, hold доступен
  const p = job.prompt;
  assert.match(p, /каждую команду доски вызывай отдельным вызовом Bash, полным путём, без переменных и без склейки через && или ;/);
  assert.match(p, /git add и git commit — тоже отдельными вызовами Bash/);
  assert.match(p, /разрешены только команды проекта: sh/);
  assert.match(p, /команды из поля check задачи \(test "\$\(cat shared\.txt\)" != bad\) нет среди разрешённых: не запускай её вручную — её запустит done/);
  // и критерий «проверка проходит» отметить можно: иначе done не запустит проверку, а агент её запустить не может (№ 27)
  assert.match(p, /Критерий о том, что проверка или тесты проходят, отметь \[x\] вместе с остальными: done прогонит проверку/);
  assert.match(p, /если движок отказал в команде — не сдавайся/);
  assert.match(p, /Команда hold доступна всегда/);
  // boardHelp claude: полный путь скрипта и запрет склейки
  assert.match(p, /полным путём \/.*\/sheber: без переменных, без cd и без склейки/);
  assert.match(p, /\/sheber hold доступен всегда/);

  // лог запуска через API
  const runs = RunsSchema.parse((await s.api("GET", "runs")).body).filter((r) => r.run.role === "worker");
  assert.equal(runs.length, 1);
  const id = runs[0]!.run.id;
  const log = await s.api("GET", `runs/${id}/log`);
  assert.equal(log.status, 200);
  const text = String(log.body);
  const lines = text.trimEnd().split("\n");
  assert.match(lines[0]!, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} start worker /);
  assert.ok(lines.some((l) => /^\S+ \S+ text сделано$/.test(l)), "текст модели в логе");
  assert.ok(lines.some((l) => / step sheber: done$/.test(l)), "шаги в логе");
  assert.match(lines.at(-1)!, / end ok, код 0 · spy fake-1 · .* · \$0\.0608 · /);
  assert.equal(fs.readFileSync(runLogPath(s.logsDir, id), "utf8"), text);

  // цена в журнале — 4 знака
  const notes = t.events.map((e) => e.text).filter((x) => x.startsWith("расход запуска: "));
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, / · \$0\.0608 · 5 шагов · /);

  // нет запуска — 404; нет файла — пусто
  assert.equal((await s.api("GET", "runs/9999/log")).status, 404);
  assert.equal((await s.api("GET", "runs/x/log")).status, 404);
  fs.rmSync(runLogPath(s.logsDir, id));
  const empty = await s.api("GET", `runs/${id}/log`);
  assert.equal(empty.status, 200);
  assert.equal(empty.body, "");
});

test("проверяющий команды проекта не получает (как kit/engines/claude.sh)", async () => {
  const { s, jobs } = await scenario({ commands: ["sh"], review: true });
  await s.mk("SPR-1-A-ONE", "shared.txt");
  await runOnce(s, 2);
  assert.equal((await s.task("SPR-1-A-ONE")).status, "done");
  const worker = jobs.find((j) => j.role === "worker")!;
  const reviewer = jobs.find((j) => j.role === "reviewer")!;
  assert.deepEqual(worker.allowedCommands, ["sh"]);
  assert.deepEqual(reviewer.allowedCommands, []);
  const args = claudeArgs(reviewer);
  const reviewerAllow = args.slice(args.indexOf("--allowedTools") + 1);
  assert.ok(!reviewerAllow.includes("Bash(sh)") && !reviewerAllow.includes("Bash(sh:*)"));
});

test("без команд проекта задание так и говорит; запускаемый check — разрешён проверять", async () => {
  const { s, jobs } = await scenario({});
  await s.mk("SPR-1-A-ONE", "shared.txt", "P2", { check: "git diff --quiet HEAD", strict_security: true });
  await runOnce(s);
  const job = jobs[0]!;
  assert.deepEqual(job.allowedCommands, []);
  assert.match(job.prompt, /кроме git и доски, команд проекта тебе не разрешено/);
  assert.match(job.prompt, /проверяй себя командой из поля check задачи: git diff --quiet HEAD/);
  // проверку можно прогнать самому — значит, и отмечать её критерий без прогона незачем
  assert.doesNotMatch(job.prompt, /Критерий о том, что проверка или тесты проходят/);
});

test("checkRunnable: префикс команды проекта и одна простая команда", () => {
  assert.equal(checkRunnable("sh bye.sh", ["sh"]), true);
  assert.equal(checkRunnable("sh", ["sh"]), true);
  assert.equal(checkRunnable("git diff --quiet", []), true);
  assert.equal(checkRunnable("shx bye.sh", ["sh"]), false);
  assert.equal(checkRunnable('test "$(sh bye.sh)" = "bye sheberhana"', ["sh"]), false);
  assert.equal(checkRunnable("sh a.sh && sh b.sh", ["sh"]), false);
  assert.equal(checkRunnable("npm test", []), false);
  assert.equal(checkRunnable("", ["sh"]), false);
});

test("roundCost: 4 знака, как в kit", () => {
  assert.equal(roundCost(COST), 0.0608);
  assert.equal(String(roundCost(COST)), "0.0608");
  assert.equal(roundCost(0.25), 0.25);
  assert.equal(roundCost(0), 0);
});
