import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EXACT_ONLY,
  INTERPRETERS,
  PREFIX_TABLE,
  commandPrefix,
  exactOnly,
  isPrefixRule,
  parsePermissionDetails,
  permissionCandidates,
  permissionQuestion,
  permissionRule,
  stripAssignments,
} from "../src/core/permission-request.ts";

// Отказ движка в команде → правило для «Разрешить в проекте?»: по умолчанию команда целиком, звёздочка — только из таблицы.

const bash = (command: string) => ({ tool: "Bash", command });

test("таблица префиксов: каждая строка — префикс со звёздочкой, правило движка и покрытие хвоста аргументов", () => {
  assert.deepEqual(Object.keys(PREFIX_TABLE).sort(), ["cargo", "dart", "flutter", "go", "npm"]);
  for (const [program, subs] of Object.entries(PREFIX_TABLE)) {
    for (const sub of subs) {
      const entry = `${program} ${sub}`;
      assert.equal(commandPrefix(`${entry} --flag arg`), entry, entry);
      assert.equal(isPrefixRule(entry), true, entry);
      assert.equal(permissionRule(entry), `Bash(${entry}:*)`, entry);
      // запись с префиксом покрывает команду с любым хвостом, но не соседнюю подкоманду
      assert.deepEqual(permissionCandidates([bash(`${entry} --flag arg`)], [entry]), [], entry);
      assert.deepEqual(permissionCandidates([bash(`${entry}x --flag`)], [entry]), [`${entry}x --flag`], entry);
      // вне таблицы — целиком
      assert.equal(commandPrefix(`${program} zzz-unknown arg`), `${program} zzz-unknown arg`, program);
      assert.equal(isPrefixRule(`${program} zzz-unknown`), false, program);
      assert.equal(permissionRule(`${program} zzz-unknown`), `Bash(${program} zzz-unknown)`, program);
    }
  }
  assert.deepEqual(PREFIX_TABLE.flutter, ["test", "analyze", "pub", "build", "gen-l10n", "format", "doctor"]);
  assert.deepEqual(PREFIX_TABLE.dart, ["format", "analyze", "test", "pub", "fix"]);
  assert.deepEqual(PREFIX_TABLE.npm, ["test", "ci", "install"]);
  assert.deepEqual(PREFIX_TABLE.go, ["test", "build", "vet"]);
  assert.deepEqual(PREFIX_TABLE.cargo, ["test", "build", "check", "clippy"]);
});

test("по умолчанию — команда целиком, без звёздочки; флаг вторым словом тоже целиком", () => {
  assert.equal(commandPrefix("make"), "make");
  assert.equal(commandPrefix("make all"), "make all");
  assert.equal(commandPrefix("  make   all  "), "make all");
  assert.equal(commandPrefix("flutter --version"), "flutter --version");
  assert.equal(commandPrefix("flutter build apk --release"), "flutter build");
  assert.equal(commandPrefix("npm run build"), "npm run build");
  assert.equal(commandPrefix("tail -5"), "tail -5");
  assert.equal(commandPrefix(""), "");
  assert.equal(permissionRule("make all"), "Bash(make all)");
  assert.equal(permissionRule("  make   all "), "Bash(make all)");
  // ровно «программа подкоманда»: три слова из таблицы — уже не префикс
  assert.equal(isPrefixRule("flutter build apk"), false);
  assert.equal(isPrefixRule("flutter"), false);
  assert.equal(isPrefixRule(""), false);
  // подкоманда сравнивается как есть
  assert.equal(isPrefixRule("flutter BUILD"), false);
});

test("обходы: find -exec, npm exec, pnpm dlx, yarn dlx, PYTHON3 -c не дают звёздочки", () => {
  for (const c of ["find . -exec sh -c id ;", "find . -name x", "npm exec evil-pkg", "npm exec -- sh", "pnpm dlx evil-pkg", "yarn dlx evil-pkg", "pnpm exec x", "npx evil-pkg"]) {
    assert.equal(permissionRule(commandPrefix(c)).includes(":*"), false, c);
  }
  assert.equal(commandPrefix("npm exec evil-pkg"), "npm exec evil-pkg");
  assert.equal(commandPrefix("pnpm dlx evil-pkg"), "pnpm dlx evil-pkg");
  assert.equal(commandPrefix("yarn dlx evil-pkg"), "yarn dlx evil-pkg");
  assert.equal(commandPrefix("find src -name x"), "find src -name x");
  assert.equal(commandPrefix("PYTHON3 -c 1"), "");
  assert.equal(commandPrefix("/usr/bin/PYTHON3 -c 1"), "");
  assert.equal(commandPrefix("Node -e 1"), "");
  assert.equal(commandPrefix("PYTHON3.12 -c 1"), "");
  // запись `npm exec` в проекте — не префикс: открыла бы любой пакет
  assert.equal(permissionRule("npm exec"), "Bash(npm exec)");
  assert.equal(permissionRule("find"), "Bash(find)");
  // уже разрешённый `npm test` не покрывает `npm exec`
  assert.deepEqual(permissionCandidates([bash("npm exec evil")], ["npm test"]), ["npm exec evil"]);
  // `find -exec` предлагается только целиком, `PYTHON3 -c` — не предлагается совсем
  assert.deepEqual(permissionCandidates([bash("PYTHON3 -c 1"), bash("find . -exec sh x ;")], []), ["find . -exec sh x"]);
});

test("регистр: программа сравнивается по basename без учёта регистра", () => {
  assert.equal(exactOnly("BASH x"), true);
  assert.equal(exactOnly("/BIN/Sh x"), true);
  assert.equal(commandPrefix("BASH -c make"), "BASH -c make");
  assert.equal(commandPrefix("Sudo rm x"), "Sudo rm x");
  assert.equal(commandPrefix("/usr/bin/ENV FOO=1 make"), "/usr/bin/ENV FOO=1 make");
  assert.equal(commandPrefix("FLUTTER build apk"), "FLUTTER build");
  assert.equal(commandPrefix("Npm test"), "Npm test");
  // шелл в верхнем регистре внутри команды из таблицы — второй слой
  assert.equal(commandPrefix("npm test BASH"), "npm test BASH");
  assert.equal(isPrefixRule("npm BASH"), false);
  assert.equal(permissionRule("PYTHON3 tools/x.py"), "Bash(PYTHON3 tools/x.py)");
});

test("EXACT_ONLY: каждый элемент — команда целиком, а префикс из таблицы с ним внутри не предлагается", () => {
  assert.deepEqual(
    [...EXACT_ONLY].sort(),
    ["bash", "builtin", "caffeinate", "command", "csh", "dash", "doas", "env", "eval", "exec", "fish", "ksh", "nice", "nohup", "sh", "stdbuf", "sudo", "tcsh", "time", "timeout", "xargs", "zsh"],
  );
  for (const w of EXACT_ONLY) {
    assert.equal(exactOnly(`${w} x`), true, w);
    assert.equal(commandPrefix(`${w} scripts/a.sh --fast`), `${w} scripts/a.sh --fast`, w);
    assert.equal(commandPrefix(`/usr/bin/${w.toUpperCase()} a b`), `/usr/bin/${w.toUpperCase()} a b`, w);
    assert.equal(permissionRule(`${w} a b`), `Bash(${w} a b)`, w);
    assert.equal(permissionRule(w), `Bash(${w})`, w);
    // слово внутри команды из таблицы
    assert.equal(commandPrefix(`npm test ${w}`), `npm test ${w}`, w);
    assert.equal(commandPrefix(`flutter build ${w.toUpperCase()}`), `flutter build ${w.toUpperCase()}`, w);
    assert.equal(isPrefixRule(`npm ${w}`), false, w);
    assert.equal(isPrefixRule(`${w} test`), false, w);
    // запись с шеллом покрывает только себя
    assert.deepEqual(permissionCandidates([bash(`${w} a.sh`), bash(`${w} b.sh`)], [`${w} a.sh`]), [`${w} b.sh`], w);
  }
  assert.equal(exactOnly("bashful run"), false);
  assert.equal(commandPrefix("bashful run now"), "bashful run now");
});

test("INTERPRETERS: флаг или одно слово — не предлагается; со скриптом — целиком; внутри команды из таблицы — целиком", () => {
  assert.deepEqual(
    [...INTERPRETERS].sort(),
    ["awk", "bun", "bunx", "deno", "node", "npx", "osascript", "perl", "php", "pnpx", "python", "python3", "ruby", "uvx"],
  );
  for (const i of INTERPRETERS) {
    for (const name of [i, i.toUpperCase(), `/usr/bin/${i}`]) {
      assert.equal(commandPrefix(`${name} -c 1`), "", name);
      assert.equal(commandPrefix(name), "", name);
      assert.equal(commandPrefix(`${name} tools/gen.py --all`), `${name} tools/gen.py --all`, name);
    }
    assert.equal(commandPrefix(`npm test ${i}`), `npm test ${i}`, i);
    assert.equal(commandPrefix(`cargo build ${i.toUpperCase()}`), `cargo build ${i.toUpperCase()}`, i);
    assert.equal(isPrefixRule(`npm ${i}`), false, i);
    assert.equal(permissionRule(`${i} tools/gen.py`), `Bash(${i} tools/gen.py)`, i);
    assert.deepEqual(permissionCandidates([bash(`${i} -e 1`)], []), [], i);
  }
  // с версией в имени
  for (const c of ["python3.12 -c 1", "/usr/bin/perl5.34 -e 1", "ruby3.2 -e 1", "php8.3 -r 1", "node22 -e 1"]) assert.equal(commandPrefix(c), "", c);
  assert.equal(commandPrefix("npx tsc -p ."), "npx tsc -p .");
  assert.equal(commandPrefix("python3 -c print(1)"), "");
});

test("basename: /bin/sh, /usr/bin/python3, путь к инструменту из таблицы", () => {
  assert.equal(commandPrefix("/bin/sh -c make"), "/bin/sh -c make");
  assert.equal(commandPrefix("/usr/bin/env FOO=1 make all"), "/usr/bin/env FOO=1 make all");
  assert.equal(exactOnly("/bin/bash x"), true);
  assert.equal(exactOnly("/opt/bashful run"), false);
  assert.equal(commandPrefix("/usr/bin/python3 -c 1"), "");
  assert.equal(commandPrefix("/usr/bin/python3 tools/gen.py"), "/usr/bin/python3 tools/gen.py");
  assert.equal(commandPrefix("/opt/flutter/bin/flutter build apk"), "/opt/flutter/bin/flutter build");
  assert.equal(permissionRule("/opt/flutter/bin/flutter build"), "Bash(/opt/flutter/bin/flutter build:*)");
  // разрешённое `/bin/bash a.sh` покрывает только себя
  assert.deepEqual(permissionCandidates([bash("/bin/bash a.sh"), bash("/bin/bash b.sh")], ["/bin/bash a.sh"]), ["/bin/bash b.sh"]);
});

test("обёртки — только целиком: шелл вторым словом не открывается", () => {
  assert.equal(commandPrefix("nohup bash"), "nohup bash");
  assert.equal(commandPrefix("timeout 5 sh -c make"), "timeout 5 sh -c make");
  assert.deepEqual(permissionCandidates([bash("nohup bash"), bash("timeout 5 sh x.sh")], []), ["nohup bash", "timeout 5 sh x.sh"]);
  // вопрос показывает ровно то, что станет разрешённым
  assert.equal(permissionQuestion(["timeout 5 sh x.sh"]).question, "Исполнителю нужна команда `timeout 5 sh x.sh`. Разрешить в проекте правило `Bash(timeout 5 sh x.sh)`?");
});

test("присваивания переменных в начале снимаются до проверок: интерпретатор, шелл и обёртка за ними не обходят отказ", () => {
  assert.equal(stripAssignments("FOO=1 X= python3 -c 1"), "python3 -c 1");
  assert.equal(stripAssignments("make FOO=1"), "make FOO=1");
  assert.equal(stripAssignments(`FOO="a b" make`), null);
  assert.equal(commandPrefix("FOO=1 python3 -c 1"), "");
  assert.equal(commandPrefix("FOO=1 BAR=2 node -e 1"), "");
  assert.equal(commandPrefix("X=1 bash -c make"), "bash -c make");
  assert.equal(commandPrefix("X=1 sudo rm x"), "sudo rm x");
  assert.equal(commandPrefix("X=1 /usr/bin/nohup sh"), "/usr/bin/nohup sh");
  assert.equal(commandPrefix("CI=1 flutter build apk"), "flutter build");
  assert.equal(commandPrefix(`FOO='a b' make all`), "");
  assert.deepEqual(
    permissionCandidates(
      [bash("FOO=1 python3 -c 'import os'"), bash("X=1 bash"), bash("CI=1 flutter build apk"), bash("FOO=$(id) make"), bash("A=1 git push"), bash("A=1")],
      [],
    ),
    ["bash", "flutter build"],
  );
  // уже разрешённое узнаётся и за присваиванием
  assert.deepEqual(permissionCandidates([bash("CI=1 flutter build apk")], ["flutter build"]), []);
  // запись команд проекта с присваиванием — только целиком
  assert.equal(exactOnly("FOO=1 python3"), true);
  assert.equal(exactOnly("make FOO=1"), false);
  assert.equal(permissionRule("FOO=1 python3"), "Bash(FOO=1 python3)");
});

test("кандидаты: одиночный &, \\r и * в середине части — не предлагаются", () => {
  const cr = `make all${String.fromCharCode(13)}rm x`;
  assert.deepEqual(permissionCandidates([bash("make & rm -rf x"), bash(cr), bash("make a*b"), bash("ls src/*/x")], []), []);
  // для сравнения: те же команды без символа — предлагаются
  assert.deepEqual(permissionCandidates([bash("make all")], []), ["make all"]);
});

test("кандидаты: только Bash вне списка, по порядку, без повторов; составная команда — по частям", () => {
  const got = permissionCandidates(
    [
      { tool: "WebFetch" },
      { tool: "Bash" },
      bash("cd app && flutter build apk"),
      bash("flutter build ios"),
      bash("git push origin main"),
      bash("/Users/x/.tasks/sheber done T-1 ; sheber note T-1 a b"),
      bash("npm test | tail -5"),
      bash("bash scripts/ci.sh"),
    ],
    ["npm test"],
  );
  assert.deepEqual(got, ["flutter build", "tail -5", "bash scripts/ci.sh"]);
});

test("кандидаты: уже разрешённое пропускается — префикс из таблицы с хвостом, остальное только точным совпадением", () => {
  assert.deepEqual(permissionCandidates([bash("npm test -- --watch"), bash("npm  test   x")], ["npm test"]), []);
  // `npm test` не покрывает `npm testx`
  assert.deepEqual(permissionCandidates([bash("npm testx")], ["npm test"]), ["npm testx"]);
  // запись вне таблицы — только целиком: `npm run` не открывает `npm run build`
  assert.deepEqual(permissionCandidates([bash("npm run build")], ["npm run"]), ["npm run build"]);
  assert.deepEqual(permissionCandidates([bash("make all")], ["make all"]), []);
  assert.deepEqual(permissionCandidates([bash("make all -j4")], ["make all"]), ["make all -j4"]);
  // запись `bash a.sh` не открывает `bash b.sh`
  assert.deepEqual(permissionCandidates([bash("bash a.sh"), bash("bash b.sh")], ["bash a.sh"]), ["bash b.sh"]);
});

test("кандидаты: символы оболочки и шаблона в префиксе — не предлагаются", () => {
  assert.deepEqual(permissionCandidates([bash("echo $(whoami)"), bash("ls *.ts"), bash("cat <x"), bash("bash -c `id`")], []), []);
  assert.deepEqual(permissionCandidates([bash("echo $HOME"), bash("flutter doctor")], []), ["flutter doctor"]);
});

test("кандидаты: символ оболочки в любом месте части команды — не предлагается, хотя префикс чистый", () => {
  assert.deepEqual(
    permissionCandidates([bash("cat x > /etc/f"), bash("cat x $(id)"), bash("cat x `id`"), bash("cat x < y"), bash("cat x/*.ts")], []),
    [],
  );
  // безобидные перенаправления не мешают
  assert.deepEqual(permissionCandidates([bash("flutter build apk 2>&1 | tail -5"), bash("make all >/dev/null 2> /dev/null")], []), [
    "flutter build",
    "tail -5",
    "make all",
  ]);
  // но запись в файл — мешает
  assert.deepEqual(permissionCandidates([bash("make all > out.log"), bash("make all 2>err")], []), []);
});

test("вопрос: первая команда и ровно то правило, что будет добавлено; остальные перечислены; что разрешать — в details", () => {
  const one = permissionQuestion(["flutter build"]);
  assert.equal(one.question, "Исполнителю нужна команда `flutter build`. Разрешить в проекте правило `Bash(flutter build:*)`?");
  assert.deepEqual(one.options, ["Разрешить `flutter build` в проекте", "Не разрешать"]);
  assert.deepEqual(JSON.parse(one.details), { kind: "permission", command: "flutter build", allow: 1, deny: 2 });
  const exact = permissionQuestion(["make all"]);
  assert.equal(exact.question, "Исполнителю нужна команда `make all`. Разрешить в проекте правило `Bash(make all)`?");
  const many = permissionQuestion(["flutter build", "bash x.sh", "make"]);
  assert.equal(
    many.question,
    "Исполнителю нужна команда `flutter build`. Разрешить в проекте правило `Bash(flutter build:*)`? Ещё отказано: `bash x.sh`, `make`.",
  );
  assert.equal(JSON.parse(many.details).command, "flutter build");
  assert.throws(() => permissionQuestion([]));
});

test("details: чужие, битые и опасные — null", () => {
  assert.deepEqual(parsePermissionDetails(permissionQuestion(["make"]).details), { kind: "permission", command: "make", allow: 1, deny: 2 });
  for (const bad of [
    "",
    "пояснение агента",
    "{не json",
    JSON.stringify({ kind: "other", command: "make", allow: 1, deny: 2 }),
    JSON.stringify({ kind: "permission", command: "", allow: 1, deny: 2 }),
    JSON.stringify({ kind: "permission", command: "rm -rf / ; ls", allow: 1, deny: 2 }),
    JSON.stringify({ kind: "permission", command: "make", allow: "1", deny: 2 }),
  ]) {
    assert.equal(parsePermissionDetails(bad), null, bad);
  }
});
