import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DirListingSchema, KitImportResultSchema, ProjectInspectionSchema, ProjectOverviewSchema } from "@sheberhana/shared";
import { makeScenario } from "./helpers/scenario.ts";

// Подключение проекта через собранный сервис (buildApp): папки, осмотр, пробный check, импорт kit, обзор, отключение.

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-setup-")));
}

function mkRepo(): string {
  const dir = tmp();
  execFileSync("git", ["init", "-q", dir]);
  return dir;
}

const count = (s: Awaited<ReturnType<typeof makeScenario>>, table: string): number =>
  (s.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

test("ошибки подключения: свой код и русский текст", async () => {
  const s = await makeScenario();
  try {
    const dir = tmp();
    const file = path.join(dir, "f.txt");
    fs.writeFileSync(file, "x");
    const repo = mkRepo();
    fs.mkdirSync(path.join(repo, "sub"));
    const cases: Array<[string, number, string]> = [
      [path.join(dir, "нет"), 400, `Папки ${path.join(dir, "нет")} нет`],
      [file, 400, `${file} — не папка`],
      [dir, 400, `${dir} — не git-репозиторий (нет .git)`],
      [path.join(repo, "sub"), 400, `${path.join(repo, "sub")} — подпапка репозитория, подключите корень: ${repo}`],
      [s.repo, 409, "Папка уже подключена как проект «proj»"],
    ];
    for (const [p, status, message] of cases) {
      const r = await s.api("POST", "/api/projects", { name: "x", path: p });
      assert.equal(r.status, status, p);
      assert.equal(r.body.message, message);
    }
    const rel = await s.api("POST", "/api/projects/try-check", { path: "/", check: "true" });
    assert.notEqual(rel.status, 500);

    // отключённый проект — свой текст
    assert.equal((await s.api("PATCH", "/api/projects/" + s.projectId, { archived: true })).status, 200);
    const again = await s.api("POST", "/api/projects", { name: "x", path: s.repo });
    assert.equal(again.status, 409);
    assert.equal(again.body.message, "Папка уже подключена как проект «proj», он отключён — верните его в списке проектов");

    // PATCH path на занятую папку — 409, на свою — можно
    const other = mkRepo();
    const o = await s.api("POST", "/api/projects", { name: "other", path: other });
    assert.equal(o.status, 201);
    const clash = await s.api("PATCH", "/api/projects/" + o.body.id, { path: s.repo });
    assert.equal(clash.status, 409);
    const self = await s.api("PATCH", "/api/projects/" + o.body.id, { path: other });
    assert.equal(self.status, 200);
  } finally {
    await s.close();
  }
});

test("папки и осмотр: токен, список, предложения, маршруты не перехвачены /:id", async () => {
  const s = await makeScenario();
  try {
    for (const [method, url] of [
      ["GET", "/api/fs/dirs"],
      ["POST", "/api/projects/inspect"],
      ["POST", "/api/projects/try-check"],
      ["GET", "/api/projects/overview"],
      ["POST", `/api/projects/${s.projectId}/import-kit`],
    ] as const) {
      const res = await s.app.inject({ method, url, ...(method === "POST" ? { payload: {} } : {}) });
      assert.equal(res.statusCode, 401, `${method} ${url}`);
    }

    const root = path.dirname(s.repo);
    const dirs = await s.api("GET", "/api/fs/dirs?path=" + encodeURIComponent(root));
    assert.equal(dirs.status, 200, JSON.stringify(dirs.body));
    const listing = DirListingSchema.parse(dirs.body);
    assert.ok(listing.entries.some((e) => e.name === "proj"));

    const repo = mkRepo();
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "demo", scripts: { test: "node --test", typecheck: "tsc" } }),
    );
    const ins = await s.api("POST", "/api/projects/inspect", { path: repo });
    assert.equal(ins.status, 200, JSON.stringify(ins.body));
    const insp = ProjectInspectionSchema.parse(ins.body);
    assert.equal(insp.is_root, true);
    assert.equal(insp.connected, null);
    assert.ok(insp.stacks.length > 0, "стек определён по package.json");
    assert.notEqual(insp.suggest.check.value, "", "предложен check");

    const connected = await s.api("POST", "/api/projects/inspect", { path: s.repo });
    assert.equal(connected.status, 200);
    assert.ok(connected.body.connected);
  } finally {
    await s.close();
  }
});

test("try-check: упавшая команда — 200 и ok:false, подпапка — 400, база не меняется", async () => {
  const s = await makeScenario();
  try {
    const before = [count(s, "projects"), count(s, "tasks")];
    const r = await s.api("POST", "/api/projects/try-check", { path: s.repo, check: "exit 3" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, false);
    assert.equal(r.body.code, 3);
    const good = await s.api("POST", "/api/projects/try-check", { path: s.repo, check: "true" });
    assert.equal(good.body.ok, true);

    fs.mkdirSync(path.join(s.repo, "sub"));
    const sub = await s.api("POST", "/api/projects/try-check", { path: path.join(s.repo, "sub"), check: "true" });
    assert.equal(sub.status, 400);
    assert.match(sub.body.message, /подпапка репозитория/);
    assert.deepEqual([count(s, "projects"), count(s, "tasks")], before);
  } finally {
    await s.close();
  }
});

test("import-kit: дважды подряд, без kit и без папки", async () => {
  const s = await makeScenario();
  try {
    const none = await s.api("POST", "import-kit");
    assert.equal(none.status, 400);
    assert.equal(none.body.message, "В репозитории нет доски kit (папки sheberhana/)");

    fs.mkdirSync(path.join(s.repo, "sheberhana", "new"), { recursive: true });
    fs.mkdirSync(path.join(s.repo, "sheberhana", "done"), { recursive: true });
    fs.writeFileSync(path.join(s.repo, "sheberhana", "new", "SPR-4-DOCS-BARE.md"), "# SPR-4-DOCS-BARE\n\n## Цель\nТекст.\n");

    const first = await s.api("POST", "import-kit");
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(KitImportResultSchema.parse(first.body).imported.length, 1);
    const tasks = await s.api("GET", "tasks");
    assert.ok(tasks.body.some((t: { id: string }) => t.id === "SPR-4-DOCS-BARE"));

    const second = await s.api("POST", "import-kit");
    assert.equal(second.status, 200);
    assert.deepEqual(second.body.imported, []);

    const moved = s.repo + "-moved";
    fs.renameSync(s.repo, moved);
    const gone = await s.api("POST", "import-kit");
    assert.equal(gone.status, 400);
    assert.equal(gone.body.message, `Папка проекта не найдена: ${s.repo}`);
    fs.renameSync(moved, s.repo);
  } finally {
    await s.close();
  }
});

test("отключение и возврат; живой исполнитель не даёт отключить", async () => {
  const s = await makeScenario({ delayMs: 5000 });
  try {
    await s.mk("SPR-1-A-ONE", "src/one/");
    const start = await s.api("POST", "runners", { count: 1, engine: "fake" });
    assert.equal(start.status, 201, JSON.stringify(start.body));

    const blocked = await s.api("PATCH", "/api/projects/" + s.projectId, { archived: true });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.message, "Сначала остановите исполнителей проекта (1)");

    const ov = await s.api("GET", "/api/projects/overview");
    assert.equal(ov.status, 200);
    const row = ProjectOverviewSchema.array().parse(ov.body)[0]!;
    assert.equal(row.runners, 1);
    assert.equal(row.current_branch, "master");

    await s.api("POST", "runners/stop", {});
    const off = await s.api("PATCH", "/api/projects/" + s.projectId, { archived: true });
    assert.equal(off.status, 200, JSON.stringify(off.body));

    assert.deepEqual((await s.api("GET", "/api/projects")).body, []);
    assert.deepEqual((await s.api("GET", "/api/projects/overview")).body, []);
    assert.equal((await s.api("GET", "/api/projects?archived=1")).body.length, 1);
    assert.equal((await s.api("GET", "/api/projects/overview?archived=1")).body.length, 1);

    const back = await s.api("PATCH", "/api/projects/" + s.projectId, { archived: false });
    assert.equal(back.status, 200);
    assert.equal((await s.api("GET", "/api/projects")).body.length, 1);
  } finally {
    await s.close();
  }
});

test("overview: удалённая папка и счётчики задач", async () => {
  const s = await makeScenario();
  try {
    await s.mk("SPR-1-A-ONE", "src/one/");
    await s.mk("SPR-1-A-TWO", "src/two/");
    const ok = ProjectOverviewSchema.array().parse((await s.api("GET", "/api/projects/overview")).body)[0]!;
    assert.equal(ok.path_exists, true);
    assert.equal(ok.current_branch, "master");
    assert.equal(ok.counts.new, 2);
    assert.equal(ok.runners, 0);

    fs.renameSync(s.repo, s.repo + "-gone");
    const res = await s.api("GET", "/api/projects/overview");
    assert.equal(res.status, 200);
    const gone = ProjectOverviewSchema.array().parse(res.body)[0]!;
    assert.equal(gone.path_exists, false);
    assert.equal(gone.current_branch, null);
    assert.equal(gone.counts.new, 2);
    fs.renameSync(s.repo + "-gone", s.repo);
  } finally {
    await s.close();
  }
});
