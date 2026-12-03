import { run, type ExecResult } from "./exec.ts";

export type GhRun = (repo: string, args: string[], signal?: AbortSignal) => Promise<ExecResult>;
export interface PrCheck {
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string;
  state?: string;
  detailsUrl?: string;
  targetUrl?: string;
  startedAt?: string;
  completedAt?: string;
}
export interface PrView {
  number: number;
  url: string;
  state: string;
  mergeable: string;
  reviewDecision: string;
  headRefOid: string;
  mergeCommit: { oid: string } | null;
  statusCheckRollup: PrCheck[] | null;
  comments: { id: string; body: string; updatedAt: string; author: { login: string } | null; authorAssociation?: string }[];
  reviews: { id: string; body: string; submittedAt: string; author: { login: string } | null; authorAssociation?: string }[];
}
export interface PrComment {
  id: number;
  body: string;
  updated_at: string;
  path: string;
  line: number | null;
  original_line: number | null;
  user: { login: string } | null;
  author_association?: string;
}

/** Замечания принимаются только от тех, у кого есть права на репозиторий; посторонние на публичном репо игнорируются. */
export const TRUSTED_ASSOCIATIONS: readonly string[] = ["OWNER", "MEMBER", "COLLABORATOR"];
export const isTrusted = (association: string | undefined): boolean => TRUSTED_ASSOCIATIONS.includes(association ?? "");

/** Единственное место запуска gh; подмена команды не требует установленного gh или сети. */
export function createGithub(exec: GhRun = (repo, args, signal) => run("gh", args, repo, {
  timeoutMs: 120_000, env: { GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" }, ...(signal ? { signal } : {}),
})) {
  // signal гасит запущенный gh (остановка сервиса) и не даёт начать новый вызов.
  async function call(repo: string, args: string[], signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw new Error("GitHub CLI (gh): вызов отменён остановкой сервиса");
    const r = await exec(repo, args, signal);
    if (signal?.aborted) throw new Error("GitHub CLI (gh): вызов отменён остановкой сервиса");
    if (r.code !== 0) throw new Error(`GitHub CLI (gh): ${r.stderr.trim() || r.stdout.trim() || `код ${r.code}`}`);
    return r.stdout.trim();
  }
  const fields = "number,url,state,mergeable,reviewDecision,statusCheckRollup,headRefOid,mergeCommit,comments,reviews";
  return {
    async available(repo: string): Promise<void> {
      try {
        await call(repo, ["--version"]);
        await call(repo, ["auth", "status"]);
      } catch (e) {
        throw new Error(`Режим PR недоступен: установите gh и выполните gh auth login. ${String(e)}`);
      }
    },
    async find(repo: string, head: string, base: string, signal?: AbortSignal): Promise<{ number: number; url: string } | undefined> {
      // --head сравнивает только имя ветки: PR из форка с той же task/<ID> не наш. Берём только PR,
      // чья головная ветка в этом же репозитории (isCrossRepository === false).
      const rows = JSON.parse(await call(repo, ["pr", "list", "--state", "open", "--head", head, "--base", base, "--json", "number,url,isCrossRepository"], signal)) as
        { number: number; url: string; isCrossRepository?: boolean }[];
      const own = rows.find((r) => r.isCrossRepository === false);
      return own && { number: own.number, url: own.url };
    },
    async create(repo: string, head: string, base: string, title: string, body: string, signal?: AbortSignal): Promise<{ number: number; url: string }> {
      const url = await call(repo, ["pr", "create", "--base", base, "--head", head, "--title", title, "--body", body], signal);
      const match = /\/pull\/(\d+)$/.exec(url);
      if (!match) throw new Error(`gh pr create вернул неожиданный адрес: ${url}`);
      return { number: Number(match[1]), url };
    },
    async view(repo: string, number: number, signal?: AbortSignal): Promise<PrView> {
      return JSON.parse(await call(repo, ["pr", "view", String(number), "--json", fields], signal)) as PrView;
    },
    async comments(repo: string, number: number, signal?: AbortSignal): Promise<PrComment[]> {
      const pages = JSON.parse(await call(repo, ["api", `repos/{owner}/{repo}/pulls/${number}/comments`, "--paginate", "--slurp"], signal)) as PrComment[][];
      return pages.flat();
    },
    login: (repo: string, signal?: AbortSignal) => call(repo, ["api", "user", "--jq", ".login"], signal),
    async failedLog(repo: string, runId: string, signal?: AbortSignal): Promise<string> {
      // Маскируем до обрезки хвоста, чтобы не оставить часть многострочного ключа.
      const log = (await call(repo, ["run", "view", runId, "--log-failed"], signal))
        .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, "[REDACTED PRIVATE KEY]")
        .replace(/\b(Bearer|Basic|Token|Digest)\s+[^\s"']+/gi, "$1 [REDACTED]")
        // Шаблоны начинаются только с начала идентификатора (lookbehind): иначе длинная строка без
        // разделителей перебирается с каждой позиции — O(n²) и блокировка цикла событий.
        .replace(/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, "[REDACTED JWT]")
        .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[abposr]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{35}|sk-[A-Za-z0-9_-]{20,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}|\d{6,}:[A-Za-z0-9_-]{30,})/g, "[REDACTED]")
        .replace(/https:\/\/hooks\.slack\.com\/[^\s"']+/g, "[REDACTED]")
        .replace(/(\/\/[^\s:/@]+:)[^\s/@]+@/g, "$1[REDACTED]@")
        // значение без кавычек маскируется до конца строки: «Authorization: Basic <base64>» — несколько слов
        .replace(/((?<![\w-])(?=[\w-]*?(?:token|secret|password|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|authorization|credential|cookie|session|auth))[\w-]+["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\n]+)/gi, "$1[REDACTED]");
      return log.split(/\r?\n/).slice(-60).join("\n");
    },
    async merge(repo: string, number: number, sha: string, signal?: AbortSignal): Promise<void> {
      await call(repo, ["pr", "merge", String(number), "--merge", "--match-head-commit", sha], signal);
    },
  };
}
export type Github = ReturnType<typeof createGithub>;
