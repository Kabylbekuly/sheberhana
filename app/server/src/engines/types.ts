import type { AgentStateUpdate, EngineEvent, LimitWindow } from "@sheberhana/shared";

export type EngineRole = "worker" | "reviewer" | "lead";

export interface DiscoverInput {
  title: string;
  scope: string[];
  body?: string;
  priority?: string;
  area?: string;
}

/** Действия над доской, доступные модели (то же, что `sheber note/hold/done/approve/reject` в kit/). Реализует исполнитель. */
export interface EngineSession {
  note(text: string): Promise<{ ok: boolean; message: string }>;
  hold(reason: string): Promise<{ ok: boolean; message: string }>;
  done(opts?: { review?: boolean }): Promise<{ ok: boolean; message: string }>;
  approve(text?: string): Promise<{ ok: boolean; message: string }>;
  reject(text: string): Promise<{ ok: boolean; message: string }>;
  expandScope?(path: string, reason: string): Promise<{ ok: boolean; message: string }>;
  discover?(input: DiscoverInput): Promise<{ ok: boolean; message: string }>;
  /** Поиск по индексу прошлых запусков своего проекта; только читает. */
  search?(query: string, limit?: number): Promise<{ ok: boolean; message: string }>;
}

/**
 * Песочница хода чата проекта (sandbox.ts, chatSandboxRules): сверх секретов закрыты весь SHEBERHANA_HOME (база доски,
 * логи, чужие чаты), папки других проектов и папки Claude Code других проектов в `~/.claude/projects/`.
 */
export interface ChatIsolation {
  /** Папка своего проекта (cwd хода): её папка в `~/.claude/projects/` остаётся доступной. */
  projectDir: string;
  /** Пути других проектов (таблица projects): закрыты; кроме равных `projectDir` (свой проект в них открыт обратно). */
  otherProjects: string[];
  /** Папки внутри SHEBERHANA_HOME, открытые обратно на чтение и запись: папка чата и выгрузка базы знаний хода. */
  allow: string[];
}

/**
 * Отказ движка модели в действии (claude: `permission_denials` в строке result): инструмент и, для Bash, команда
 * целиком. Из них исполнитель собирает вопрос владельцу «Разрешить команду в проекте?» (core/permission-request.ts).
 */
export interface EngineDenial {
  tool: string;
  /** Команда Bash, как модель её вызвала; у других инструментов поля нет. */
  command?: string;
}

/** Ответ инструмента на вызов (шаг step): по нему детектор зацикливания отличает ожидание от повтора. */
export interface ToolAnswer {
  /** Инструмент и подпись вызова — те же, что у шага (tool, key ?? text). */
  tool: string;
  key: string;
  /** Инструмент вернул ошибку (ненулевой выход, отказ). */
  error: boolean;
  /** Текст ответа: в детекторе только сравнивается, никуда не пишется. */
  text: string;
}

/**
 * Живой ввод в сессию движка (окно «Терминал», runner/live-session.ts): процесс не умирает на вопросе владельцу.
 * Его применяют движки с `EngineAdapter.liveInput === true` (claude: `--input-format stream-json`, сообщения — в stdin).
 */
export interface LiveInput {
  /**
   * Движок готов принимать сообщения владельца посреди хода: `write` пишет их в stdin процесса (`now` — прервать
   * текущий шаг, «Остановить»). Возвращает отписку; вызывается до закрытия ввода.
   */
  attach(write: (text: string, opts?: { now?: boolean }) => void): () => void;
  /**
   * Ход кончился (строка result) и процесс простаивает: следующее сообщение агенту или null — закрыть ввод и завершиться.
   * Ждёт ответа владельца не дольше настройки live_wait_min.
   */
  idle(): Promise<string | null>;
}

export interface EngineJob {
  role: EngineRole;
  /** Ход чата проекта: свой профиль песочницы (ChatIsolation). Нет поля — профиль исполнителя (только секреты). */
  chatIsolation?: ChatIsolation;
  /**
   * Только чтение (линзы): ни правки файлов, ни команд доски — только чтение и git diff/show/log.
   * Ставится вместе с role "reviewer": движки без своей поддержки флага и так запускают проверяющего только на чтение.
   */
  readOnly?: boolean;
  /**
   * Ход без инструментов (⌘K в документе): только текст, без Read/Glob/Grep, Bash, правок и доски (`claude --tools ""`).
   * Ставится вместе с `readOnly: true`, чтобы движки без своей поддержки флага тоже не давали записи и доски.
   */
  textOnly?: boolean;
  /**
   * Без оболочки (ход чата проекта): вместе с `readOnly` — только Read/Glob/Grep, без Bash вовсе, даже `git diff`
   * (его `--output=<файл>` пишет на диск). Линзы флаг не ставят: им нужен `git diff`.
   */
  noShell?: boolean;
  /**
   * Руки хода чата на доске (SPR-59-SERVER-CHAT_HANDS): конфигурация MCP JSON-текстом (сервер `sheberhana` с ключом своего
   * чата) — не файлом: папку хода модель читает. Только вместе с `readOnly`; применяют движки с
   * `EngineAdapter.mcp === true`, остальные поле игнорируют. Ход с руками по-прежнему без записи файлов и без Bash.
   */
  mcpConfig?: string;
  /** Аккаунт движка; нет поля — default. */
  accountId?: string;
  agent: string;
  taskId: string | null;
  taskFile: string | null;
  cwd: string;
  /**
   * Абсолютная папка, в которую роли `lead` разрешено писать файлы (папка плана).
   * Единственное место записи для lead; у остальных ролей не используется.
   */
  outDir?: string;
  /** Папка выгрузки базы знаний, только чтение для любой роли. */
  kbDir?: string;
  prompt: string;
  model?: string;
  maxTurns: number;
  mainBranch: string;
  allowedCommands: string[];
  /**
   * Исполнитель задачи на доверии (без галочки «Безопасность»): в песочнице разрешены любые команды, allowedCommands
   * не ограничивает. Нет поля — только git, доска и allowedCommands.
   */
  openCommands?: boolean;
  /** Задача без галочки «Тесты»: done требует только коммит и чистое дерево (задание исполнителя говорит так). */
  trustedDone?: boolean;
  /** Галочка «Безопасность» у задачи: строгий профиль песочницы (sandbox-strict.ts) при любом sandbox_mode. */
  strictSandbox?: boolean;
  session: EngineSession;
  signal: AbortSignal;
  /**
   * Вызывается сразу после запуска процесса движка: pid — он же id группы процессов (движки стартуют
   * в своей группе). Записывается в запуск, чтобы после падения сервиса найти и снять процесс.
   */
  onStart?: (pid: number) => void;
  /**
   * Снимок окон лимита подписки из потока движка (утилизация 0..1, время сброса). Не событие потока:
   * вызывается по ходу запуска; движки без такой информации не вызывают.
   */
  onLimit?: (windows: LimitWindow[]) => void;
  /** Идентификатор сессии CLI из потока движка (claude `session_id`, codex `thread_id`); вызывается, когда он стал известен. */
  onSession?: (sessionId: string) => void;
  /**
   * Отказы движка в правах за запуск — структурно, не строкой лога. Вызывается не больше раза, до `end`, и только
   * если отказы были; движки, которые отказов не сообщают, не вызывают.
   */
  onDenials?: (denials: EngineDenial[]) => void;
  /**
   * Ответ инструмента на вызов. Приходит по порядку потока: после шага этого вызова и до следующих событий.
   * Движки, которые ответов не сообщают, не вызывают.
   */
  onToolResult?: (answer: ToolAnswer) => void;
  /**
   * Точное состояние агента (working/permission/question/finished) по сигналу хука движка. Движки без такого
   * сигнала не вызывают; время и run_id назначает служба.
   */
  onAgentState?: (update: AgentStateUpdate) => void;
  /**
   * Продолжить прежнюю сессию CLI (`claude --resume <id>`) коротким сообщением `resumePrompt` вместо полного
   * `prompt`. Только для движков с `resume: true`; остальные поле игнорируют.
   */
  resumeSessionId?: string;
  resumePrompt?: string;
  /** Живой ввод владельца (только исполнитель задачи); применяют движки с `liveInput: true`, остальные игнорируют. */
  live?: LiveInput;
}

/**
 * Движок — адаптер: получает задание и отдаёт поток событий.
 *
 * Договор потока событий:
 * - последним событием всегда идёт ровно одно `end`, после него событий нет;
 * - `usage` — не больше одного и только до `end`;
 * - «движок не запустился» (или упал без ответа модели) = `end` с `exit_code ≠ 0` без `usage`;
 * - при `signal.abort()` поток сразу, не дожидаясь завершения шага, заканчивается
 *   `end {exit_code: null, error: "остановлен"}`.
 */
export interface EngineAdapter {
  readonly name: string;
  /** Умеет продолжать сессию по `resumeSessionId`. */
  readonly resume?: boolean;
  /** Принимает `EngineJob.live`: сообщения владельца идут в stdin живого процесса, процесс ждёт ответа на вопрос. */
  readonly liveInput?: boolean;
  /** Запуск стоит денег сверх подписки: в запасную цепочку по умолчанию не входит. */
  readonly paid?: boolean;
  /**
   * Применяет `EngineJob.chatIsolation` (профиль песочницы хода чата) и `noShell`. Нет — ход чата на этом движке
   * не запускается: молча пропущенное поле сняло бы защиту.
   */
  readonly chatIsolation?: boolean;
  /** Подключает MCP-сервер из `EngineJob.mcpConfig` (руки хода чата на доске). Нет — ход чата идёт без рук. */
  readonly mcp?: boolean;
  run(job: EngineJob): AsyncIterable<EngineEvent>;
  /** Абзац задания «как управлять доской» — у каждого движка свой способ. */
  boardHelp?(job: EngineJob): string;
  /** Установлен ли CLI движка (без обращения к модели). */
  probe?(): Promise<{ installed: boolean; version?: string; message?: string }>;
  /** Модели, которые CLI движка готов запустить (list-models.ts); нет метода — список у движка не ищется. */
  listModels?(): Promise<ListedModel[]>;
}

/** Модель из списка CLI движка: id для `--model` и имя, как его показывает CLI. */
export interface ListedModel {
  model_id: string;
  name: string;
}
