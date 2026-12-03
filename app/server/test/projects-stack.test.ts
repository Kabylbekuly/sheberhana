import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectStack, type StackResult } from "../src/projects/stack.ts";

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-stack-")));
}

/** Создаёт файлы; ключ с «/» на конце — папка. */
function repo(files: Record<string, string | object>): string {
  const root = tmp();
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(root, name);
    if (name.endsWith("/")) {
      fs.mkdirSync(full, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof content === "string" ? content : JSON.stringify(content));
  }
  return root;
}

function assertWhys(r: StackResult): void {
  for (const s of [r.check, r.setup]) if (s.value !== "") assert.notEqual(s.why, "");
  for (const s of [r.commands, r.conflict_zones]) if (s.value.length > 0) assert.notEqual(s.why, "");
  for (const s of r.stacks) assert.notEqual(s.why, "");
}

test("npm в корне: test + typecheck, package-lock", () => {
  const r = detectStack(
    repo({
      "package.json": { scripts: { test: "node --test", typecheck: "tsc" } },
      "package-lock.json": "{}",
    }),
  );
  assert.deepEqual(r.stacks.map((s) => [s.dir, s.kind]), [["", "npm"]]);
  assert.equal(r.check.value, "npm test && npm run typecheck");
  assert.match(r.check.why, /package\.json/);
  assert.equal(r.setup.value, "npm ci");
  assert.deepEqual(r.conflict_zones.value, ["package-lock.json", "package.json"]);
  assert.deepEqual(r.commands.value, ["npm test", "npm run", "npm ci"]);
  assert.deepEqual(r.notes, []);
  assertWhys(r);
});

test("pnpm и yarn по lock-файлу; npm без lock → npm install", () => {
  const p = detectStack(repo({ "package.json": { scripts: { test: "vitest" } }, "pnpm-lock.yaml": "" }));
  assert.equal(p.stacks[0]!.kind, "pnpm");
  assert.equal(p.check.value, "pnpm test");
  assert.equal(p.setup.value, "pnpm install --frozen-lockfile");
  assert.ok(p.conflict_zones.value.includes("pnpm-lock.yaml"));

  const y = detectStack(repo({ "package.json": { scripts: { test: "jest" } }, "yarn.lock": "" }));
  assert.equal(y.stacks[0]!.kind, "yarn");
  assert.equal(y.check.value, "yarn test");
  assert.equal(y.setup.value, "yarn install --frozen-lockfile");
  assert.ok(y.conflict_zones.value.includes("yarn.lock"));

  const n = detectStack(repo({ "package.json": { scripts: { test: "jest" } } }));
  assert.equal(n.setup.value, "npm install");
  assertWhys(p);
  assertWhys(y);
  assertWhys(n);
});

test("заглушка npm в scripts.test → check пуст, пояснение", () => {
  const r = detectStack(
    repo({ "package.json": { scripts: { test: 'echo "Error: no test specified" && exit 1' } } }),
  );
  assert.equal(r.stacks.length, 1);
  assert.equal(r.check.value, "");
  assert.equal(r.check.why, "");
  assert.ok(r.notes.includes("в package.json нет scripts.test"));

  const sub = detectStack(repo({ "web/package.json": { name: "x" } }));
  assert.ok(sub.notes.includes("в web/package.json нет scripts.test"));
  assertWhys(r);
});

test("монорепозиторий backend (laravel) + mobile (flutter + l10n)", () => {
  const r = detectStack(
    repo({
      "backend/composer.json": { require: { "laravel/framework": "^11" } },
      "backend/artisan": "#!/usr/bin/env php",
      "backend/lang/": "",
      "backend/database/migrations/": "",
      "mobile/pubspec.yaml": "name: app\ndependencies:\n  flutter:\n    sdk: flutter\n",
      "mobile/l10n.yaml": "template-arb-file: app_en.arb\n",
      "README.md": "# hi",
    }),
  );
  assert.deepEqual(
    r.stacks.map((s) => [s.dir, s.kind]),
    [
      ["backend", "composer"],
      ["mobile", "flutter"],
    ],
  );
  assert.equal(r.check.value, "(cd backend && php artisan test) && (cd mobile && flutter test)");
  assert.match(r.check.why, /backend\/composer\.json и artisan → php artisan test/);
  assert.match(r.check.why, /mobile\/pubspec\.yaml \(flutter\) → flutter test/);
  assert.equal(r.setup.value, "(cd backend && composer install) && (cd mobile && flutter pub get)");
  for (const z of [
    "backend/composer.lock",
    "backend/lang/",
    "backend/database/migrations/",
    "mobile/pubspec.lock",
    "mobile/lib/l10n/",
  ])
    assert.ok(r.conflict_zones.value.includes(z), z);
  for (const c of ["composer", "php artisan", "flutter", "dart"]) assert.ok(r.commands.value.includes(c), c);
  for (const c of ["flutter test", "flutter pub get", "flutter gen-l10n", "dart format"])
    assert.ok(!r.commands.value.includes(c), c);
  assertWhys(r);
});

test("arb-dir из l10n.yaml, resources/lang, composer test и phpunit", () => {
  const f = detectStack(
    repo({ "pubspec.yaml": "dependencies:\n  flutter:\n    sdk: flutter\n", "l10n.yaml": "arb-dir: lib/i18n\n" }),
  );
  assert.ok(f.conflict_zones.value.includes("lib/i18n/"));
  assert.ok(!f.conflict_zones.value.includes("lib/l10n/"));

  const c = detectStack(repo({ "composer.json": { scripts: { test: "phpunit" } }, "resources/lang/": "" }));
  assert.equal(c.check.value, "composer test");
  assert.ok(c.conflict_zones.value.includes("resources/lang/"));
  assert.deepEqual(c.commands.value, ["composer"]);

  const u = detectStack(repo({ "composer.json": { "require-dev": { "phpunit/phpunit": "^10" } } }));
  assert.equal(u.check.value, "vendor/bin/phpunit");
  const x = detectStack(repo({ "composer.json": {}, "phpunit.xml.dist": "<phpunit/>" }));
  assert.equal(x.check.value, "vendor/bin/phpunit");
  const none = detectStack(repo({ "composer.json": {} }));
  assert.equal(none.check.value, "");
  assert.equal(none.notes.length, 1);
  for (const r of [f, c, u, x, none]) assertWhys(r);
});

test("dart без flutter → dart test", () => {
  const r = detectStack(repo({ "pubspec.yaml": "name: lib\ndev_dependencies:\n  test: any\n" }));
  assert.deepEqual(r.stacks.map((s) => s.kind), ["dart"]);
  assert.equal(r.check.value, "dart test");
  assert.equal(r.setup.value, "dart pub get");
  assert.deepEqual(r.conflict_zones.value, ["pubspec.lock"]);
  assert.deepEqual(r.commands.value, ["dart"]);
  assertWhys(r);
});

test("flutter без l10n: команды flutter и dart целиком", () => {
  const r = detectStack(repo({ "pubspec.yaml": "dependencies:\n  flutter:\n    sdk: flutter\n" }));
  assert.deepEqual(r.commands.value, ["flutter", "dart"]);
  assertWhys(r);
});

test("проверка проекта bash/sh <файл> → команда целиком в commands", () => {
  const r = detectStack(repo({ "Cargo.toml": "[package]\n" }), "bash scripts/check.sh --fast && echo ok");
  assert.deepEqual(r.commands.value, ["cargo test", "cargo build", "bash scripts/check.sh --fast"]);
  assertWhys(r);

  const sh = detectStack(repo({ "README.md": "x" }), "  sh ./ci.sh");
  assert.deepEqual(sh.commands.value, ["sh ./ci.sh"]);
  assertWhys(sh);

  // не скрипт, пустая проверка или bash без файла — ничего не добавляем
  for (const check of ["npm test", "bashful x.sh", "bash", "", undefined])
    assert.deepEqual(detectStack(repo({ "Cargo.toml": "" }), check).commands.value, ["cargo test", "cargo build"], String(check));
});

test("pytest, cargo, go", () => {
  const py = detectStack(
    repo({ "pyproject.toml": "[project.optional-dependencies]\ndev = [\"pytest\"]\n", "uv.lock": "" }),
  );
  assert.deepEqual(py.stacks.map((s) => s.kind), ["pytest"]);
  assert.equal(py.check.value, "python -m pytest");
  assert.equal(py.setup.value, "uv sync");
  assert.deepEqual(py.conflict_zones.value, ["uv.lock"]);

  const poetry = detectStack(repo({ "pyproject.toml": "pytest = \"^8\"\n", "poetry.lock": "" }));
  assert.equal(poetry.setup.value, "poetry install");
  const req = detectStack(repo({ "requirements.txt": "pytest==8\n" }));
  assert.equal(req.setup.value, "pip install -r requirements.txt");
  const noPytest = detectStack(repo({ "requirements.txt": "flask\n" }));
  assert.equal(noPytest.stacks.length, 0);

  const rust = detectStack(repo({ "Cargo.toml": "[package]\n" }));
  assert.deepEqual(rust.stacks.map((s) => s.kind), ["cargo"]);
  assert.equal(rust.check.value, "cargo test");
  assert.deepEqual(rust.conflict_zones.value, ["Cargo.lock"]);

  const go = detectStack(repo({ "svc/go.mod": "module x\n" }));
  assert.deepEqual(go.stacks.map((s) => [s.dir, s.kind]), [["svc", "go"]]);
  assert.equal(go.check.value, "(cd svc && go test ./...)");
  assert.deepEqual(go.conflict_zones.value, ["svc/go.sum"]);
  for (const r of [py, poetry, req, rust, go]) assertWhys(r);
});

test("workspaces: пакеты-подпапки не отдельные стеки; node_modules и скрытые не сканируются", () => {
  const r = detectStack(
    repo({
      "package.json": { workspaces: ["server", "web"], scripts: { test: "npm test -ws" } },
      "package-lock.json": "{}",
      "server/package.json": { scripts: { test: "node --test" } },
      "web/package.json": { scripts: { test: "vitest" } },
      "node_modules/foo/package.json": { scripts: { test: "x" } },
      "node_modules/go.mod": "module x",
      ".hidden/Cargo.toml": "",
      "vendor/composer.json": {},
      "dist/go.mod": "",
    }),
  );
  assert.deepEqual(r.stacks.map((s) => [s.dir, s.kind]), [["", "npm"]]);
  assert.equal(r.check.value, "npm test");

  const noWs = detectStack(
    repo({ "package.json": { scripts: { test: "a" } }, "web/package.json": { scripts: { test: "b" } } }),
  );
  assert.deepEqual(noWs.stacks.map((s) => s.dir), ["", "web"]);
  assert.equal(noWs.check.value, "npm test && (cd web && npm test)");
});

test("кавычки для необычных имён папок", () => {
  const r = detectStack(repo({ "my app/go.mod": "", "it's/Cargo.toml": "" }));
  assert.match(r.check.value, /\(cd 'it'\\''s' && cargo test\)/);
  assert.match(r.check.value, /\(cd 'my app' && go test \.\/\.\.\.\)/);
  assert.ok(r.conflict_zones.value.includes("my app/go.sum"));
});

test("пусто, большой манифест, битый JSON — без исключений", () => {
  const empty = detectStack(repo({ "README.md": "x", "docs/": "" }));
  assert.deepEqual(empty.stacks, []);
  assert.deepEqual(empty.check, { value: "", why: "" });
  assert.deepEqual(empty.setup, { value: "", why: "" });
  assert.deepEqual(empty.commands, { value: [], why: "" });
  assert.deepEqual(empty.conflict_zones, { value: [], why: "" });
  assert.ok(empty.notes.includes("стек не определён — укажите check сами"));

  const big = detectStack(repo({ "package.json": `{"x":"${"a".repeat(1024 * 1024 + 10)}"}` }));
  assert.deepEqual(big.stacks, []);
  assert.ok(big.notes.some((n) => n.includes("package.json") && n.includes("1 МБ")));

  const broken = detectStack(repo({ "package.json": "{ not json", "backend/composer.json": "[" }));
  assert.deepEqual(broken.stacks, []);
  assert.ok(broken.notes.some((n) => n.includes("package.json") && n.includes("JSON")));
  assert.ok(broken.notes.some((n) => n.includes("backend/composer.json")));
  assert.ok(broken.notes.includes("стек не определён — укажите check сами"));
});

test("ничего не пишет в папку", () => {
  const root = repo({ "package.json": { scripts: { test: "x" } }, "mobile/pubspec.yaml": "sdk: flutter\n" });
  const before = fs.readdirSync(root, { recursive: true }).map(String).sort();
  detectStack(root);
  assert.deepEqual(fs.readdirSync(root, { recursive: true }).map(String).sort(), before);
});
