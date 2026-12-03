import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ProjectSchema, RunnerSchema, TaskDetailSchema } from "@sheberhana/shared";
import type { Runner, TaskDetail, TaskEvent } from "@sheberhana/shared";
import { buildApp } from "../../src/api/app.ts";
import { openDb } from "../../src/db/index.ts";
import { createFakeAdapter } from "../../src/engines/fake.ts";
import type { EngineAdapter } from "../../src/engines/types.ts";
import { gitOk } from "../../src/git/exec.ts";
import { worktreeBase } from "../../src/git/worktree.ts";

// Сценарий tests/run.sh на сервисе: временный репозиторий (строки 15–55 run.sh), проект и поддельный движок.
// Всё, кроме подготовки репозитория, идёт через HTTP (app.inject).

const TOKEN = "scenario-token";
const WAIT_IDLE_MS = 60_000;

export interface ApiResponse {
  status: number;
  // ответ API — JSON; разбирать по схеме или читать поля в тесте
  body: any;
}

export interface Scenario {
  app: FastifyInstance;
  db: DatabaseSync;
  repo: string;
  /** Временная папка логов запусков. */
  logsDir: string;
  projectId: number;
  /** Запрос к API. Путь с «/» — как есть, иначе — относительно `/api/projects/<id>/`. */
  api(method: "GET" | "POST" | "PATCH" | "DELETE", url: string, body?: unknown): Promise<ApiResponse>;
  /** Задача как `mk` в run.sh: scope из одного пути, check — `test "$(cat shared.txt)" != bad`. */
  mk(id: string, scope: string, prio?: string, extra?: Record<string, unknown>): Promise<TaskDetail>;
  task(id: string): Promise<TaskDetail>;
  events(id: string): Promise<TaskEvent[]>;
  runners(): Promise<Runner[]>;
  /** Аналог wait_idle: ждём, пока нет живых исполнителей, не дольше 60 с. */
  waitIdle(): Promise<void>;
  log(name: string): Promise<string[]>;
  git(...args: string[]): Promise<string>;
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function makeScenario(
  opts: {
    delayMs?: number;
    pollMs?: number;
    engines?: Record<string, EngineAdapter>;
    project?: Record<string, unknown>;
    /** Включить планирование (папка планов во временной папке сценария). */
    plans?: boolean;
  } = {},
): Promise<Scenario> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-scenario-")));
  const repo = path.join(root, "proj");
  const logsDir = path.join(root, "logs");
  const db = openDb(":memory:");
  let app: FastifyInstance | undefined;
  let closed = false;

  const close = async () => {
    if (closed) return;
    closed = true;
    if (app) await app.close();
    else db.close();
    fs.rmSync(worktreeBase(repo), { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  };

  try {
    fs.mkdirSync(repo);
    const g = (...args: string[]) => gitOk(repo, args);
    await g("init", "-q", ".");
    await g("config", "user.email", "t@t");
    await g("config", "user.name", "t");
    await g("config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
    await g("add", "-A");
    await g("commit", "-qm", "init");
    await g("branch", "-M", "master");

    app = buildApp({
      db,
      token: TOKEN,
      version: "test",
      engines: { fake: createFakeAdapter({ delayMs: opts.delayMs ?? 200 }), ...opts.engines },
      pollMs: opts.pollMs ?? 50,
      logsDir,
      ...(opts.plans ? { plansDir: path.join(root, "plans") } : {}),
      afterClose: () => db.close(),
    });
    const a = app;

    const raw = async (method: string, url: string, body?: unknown): Promise<ApiResponse> => {
      const res = await a.inject({
        method: method as "GET",
        url,
        headers: { authorization: `Bearer ${TOKEN}` },
        ...(body !== undefined ? { payload: body as object } : {}),
      });
      let parsed: unknown = res.body;
      try {
        parsed = res.json();
      } catch {
        /* не JSON — отдаём текст */
      }
      return { status: res.statusCode, body: parsed };
    };

    const created = await raw("POST", "/api/projects", { name: "proj", path: repo, main_branch: "master", ...opts.project });
    if (created.status !== 201) throw new Error(`проект не создан: ${created.status} ${JSON.stringify(created.body)}`);
    const projectId = ProjectSchema.parse(created.body).id;
    const base = `/api/projects/${projectId}`;

    const api: Scenario["api"] = (method, url, body) => raw(method, url.startsWith("/") ? url : `${base}/${url}`, body);

    const must = async (method: "GET" | "POST", url: string, body?: unknown): Promise<any> => {
      const r = await api(method, url, body);
      if (r.status >= 300) throw new Error(`${method} ${url}: ${r.status} ${JSON.stringify(r.body)}`);
      return r.body;
    };

    const task = async (id: string) => TaskDetailSchema.parse(await must("GET", `tasks/${encodeURIComponent(id)}`));

    const runners = async () => z.array(RunnerSchema).parse(await must("GET", "runners"));

    return {
      app: a,
      db,
      repo,
      logsDir,
      projectId,
      api,
      async mk(id, scope, prio = "P2", extra = {}) {
        await must("POST", "tasks", {
          id,
          title: id,
          priority: prio,
          scope: [scope],
          check: 'test "$(cat shared.txt)" != bad',
          ...extra,
        });
        return task(id);
      },
      task,
      async events(id) {
        return (await task(id)).events;
      },
      runners,
      async waitIdle() {
        const t0 = Date.now();
        while ((await runners()).some((r) => r.alive)) {
          if (Date.now() - t0 > WAIT_IDLE_MS) throw new Error("исполнители не закончили за 60 с");
          await sleep(50);
        }
      },
      async log(name) {
        const body = await must("GET", `runners/${encodeURIComponent(name)}/log`);
        return z.object({ lines: z.array(z.string()) }).parse(body).lines;
      },
      async git(...args) {
        return (await g(...args)).stdout;
      },
      close,
    };
  } catch (e) {
    await close();
    throw e;
  }
}
