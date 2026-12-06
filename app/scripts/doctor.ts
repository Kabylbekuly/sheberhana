// Проверка машины перед установкой и по команде `sheberhana doctor`: Node, git, Claude Code и вход в него, другие движки.
// Чего не хватает — строка с тем, что сделать. Обязательны Node ≥ 24 и git: без них сервис и агенты не работают;
// без claude установка идёт дальше (работают Codex, Gemini, Qwen), но с предупреждением.

export type Run = (cmd: string, args: string[]) => Promise<{ code: number; stdout: string }>;

export type CheckLine = {
  name: string;
  ok: boolean;
  /** Без этого установка не продолжается. */
  required: boolean;
  text: string;
  /** Что сделать, если не ok. */
  hint?: string;
};

/** Другие движки: команда и как их назвать. Необязательны — их подхватывает очередь моделей. */
const OTHER_ENGINES = [
  { cmd: "codex", label: "Codex" },
  { cmd: "agy", label: "Gemini (Antigravity)" },
  { cmd: "qwen", label: "Qwen" },
] as const;

/** Первая строка вывода `--version` без лишнего: «git version 2.39.5» → «2.39.5». */
export function versionOf(stdout: string): string {
  const line = stdout.trim().split("\n")[0] ?? "";
  return /\d+\.\d+[\w.+-]*/.exec(line)?.[0] ?? line;
}

async function probe(run: Run, cmd: string): Promise<string | null> {
  const r = await run(cmd, ["--version"]);
  return r.code === 0 ? versionOf(r.stdout) || "есть" : null;
}

/** Вход в claude: true / false; null — не узнать (старая версия без `claude auth status`). */
export function parseLoggedIn(stdout: string): boolean | null {
  try {
    const v = JSON.parse(stdout) as { loggedIn?: unknown };
    return typeof v.loggedIn === "boolean" ? v.loggedIn : null;
  } catch {
    return null;
  }
}

export async function checkMachine(run: Run, o: { nodeVersion: string; platform: NodeJS.Platform }): Promise<CheckLine[]> {
  const mac = o.platform === "darwin";
  const out: CheckLine[] = [];
  const major = Number(o.nodeVersion.split(".")[0]);
  out.push({
    name: "node",
    ok: major >= 24,
    required: true,
    text: `Node.js ${o.nodeVersion}`,
    hint: `нужен Node.js 24 или новее: ${mac ? "brew install node или " : ""}https://nodejs.org`,
  });
  const git = await probe(run, "git");
  out.push({
    name: "git",
    ok: git !== null,
    required: true,
    text: git ? `git ${git}` : "git не найден",
    hint: mac ? "поставьте git: xcode-select --install (или brew install git)" : "поставьте git пакетным менеджером, например sudo apt install git",
  });
  const claude = await probe(run, "claude");
  if (claude === null) {
    out.push({
      name: "claude",
      ok: false,
      required: false,
      text: "Claude Code (claude) не найден",
      hint: "поставьте Claude Code: npm i -g @anthropic-ai/claude-code, затем запустите claude и войдите",
    });
  } else {
    const auth = await run("claude", ["auth", "status", "--json"]);
    const logged = auth.code === 0 || auth.stdout.trim() !== "" ? parseLoggedIn(auth.stdout) : null;
    out.push({
      name: "claude",
      ok: logged !== false,
      required: false,
      text: `Claude Code ${claude}${logged === true ? ", вход выполнен" : logged === null ? ", вход не проверен" : ", вход не выполнен"}`,
      hint: "войдите в Claude Code: claude auth login (или claude и /login)",
    });
  }
  const others: string[] = [];
  for (const e of OTHER_ENGINES) {
    const v = await probe(run, e.cmd);
    if (v !== null) others.push(`${e.label} ${v}`);
  }
  out.push({
    name: "engines",
    ok: true,
    required: false,
    text: others.length ? `другие движки: ${others.join(", ")}` : "других движков нет (необязательно: Codex, Gemini и Qwen работают по очереди с Claude)",
  });
  return out;
}

/** Строки для вывода: ✓ / ✗ и подсказка под каждой проблемой. */
export function formatChecks(lines: CheckLine[]): string {
  return lines.map((l) => (l.ok ? `  ✓ ${l.text}` : `  ✗ ${l.text}${l.hint ? `\n      ${l.hint}` : ""}`)).join("\n");
}

/** Обязательное, чего нет: установку дальше не вести. */
export function blockers(lines: CheckLine[]): CheckLine[] {
  return lines.filter((l) => l.required && !l.ok);
}
