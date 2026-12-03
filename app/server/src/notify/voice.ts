import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Локальная расшифровка голосовых сообщений через whisper-cli (whisper.cpp) или whisper (openai-whisper) и ffmpeg.
// Никаких облачных сервисов; временные файлы всегда удаляются в finally.

/** Максимальная длительность голосового сообщения в секундах (2 минуты). */
export const MAX_VOICE_DURATION_SEC = 120;
/** Максимальный размер аудиофайла в байтах (совпадает с лимитом Telegram getFile — 20 МБ). */
export const MAX_VOICE_BYTES = 20 * 1024 * 1024;
/** Ответ бота, когда whisper или ffmpeg не найдены в PATH. */
export const VOICE_NOT_CONFIGURED = "Голосовые не настроены: установите whisper.cpp и ffmpeg.";
/** Ответ бота, когда голосовое длиннее 2 минут. */
export const VOICE_TOO_LONG = "Голосовое сообщение длиннее 2 минут — запишите короче или ответьте текстом.";
/** Ответ бота, когда whisper вернул пустую расшифровку. */
export const VOICE_EMPTY = "Не удалось распознать речь в голосовом сообщении — повторите или ответьте текстом.";

const EXEC_TIMEOUT_MS = 120_000;
const EXEC_MAX_BUFFER = 16 * 1024 * 1024;
const SAFE_EXT_RE = /^\.[a-z0-9]{1,8}$/i;
const TIMESTAMP_RE = /^\s*\[\d{2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->\s*\d{2}:\d{2}(?::\d{2})?[.,]\d{3}\]\s*/;

export type WhisperKind = "whisper-cli" | "whisper";

export interface VoiceTools {
  whisper: { kind: WhisperKind; bin: string } | null;
  ffmpeg: string | null;
}

export type RunProcess = (bin: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

export interface VoiceOptions {
  /** Язык расшифровки: `ru` по умолчанию или `auto` (автоопределение). */
  language?: string;
  /** PATH для поиска `whisper-cli`, `whisper` и `ffmpeg`; по умолчанию `process.env.PATH`. */
  envPath?: string;
  /** Переменные окружения (тесты); по умолчанию `process.env`. */
  env?: Record<string, string | undefined>;
  /** Подмена поиска инструментов (тесты). */
  detectTools?: () => VoiceTools;
  /** Подмена запуска процессов (тесты). */
  run?: RunProcess;
  /** Путь к модели ggml для `whisper-cli`; `null` — не искать и не передавать `-m`. */
  whisperModel?: string | null;
  /** Каталоги для автопоиска модели `ggml-*.bin`, если `whisperModel` не задан. */
  modelDirs?: string[];
  /** Корень временных файлов; по умолчанию `os.tmpdir()`. */
  tmpDir?: string;
}

export interface VoiceInput {
  audio: Buffer;
  /** Расширение исходного файла (например `.oga` или `.wav`). */
  ext?: string;
  /** Длительность голосового в секундах (из метаданных Telegram). */
  durationSec?: number;
}

export type VoiceResult =
  | { ok: true; text: string }
  | { ok: false; reason: "not_configured" | "too_long" | "empty" | "error"; message: string };

/** Путь к исполняемому файлу `name` в PATH или null. */
export function findInPath(name: string, envPath: string | undefined = process.env.PATH): string | null {
  for (const dir of (envPath ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      // нет файла или нет прав на запуск — идём дальше по PATH
    }
  }
  return null;
}

/** Ищет `whisper-cli` (предпочтительно) или `whisper`, а также `ffmpeg` в PATH. */
export function detectVoiceTools(envPath: string | undefined = process.env.PATH): VoiceTools {
  const whisperCli = findInPath("whisper-cli", envPath);
  const whisperPy = whisperCli ? null : findInPath("whisper", envPath);
  const whisper = whisperCli
    ? { kind: "whisper-cli" as const, bin: whisperCli }
    : whisperPy
      ? { kind: "whisper" as const, bin: whisperPy }
      : null;
  const ffmpeg = findInPath("ffmpeg", envPath);
  return { whisper, ffmpeg };
}

/** Установлены ли оба локальных инструмента (whisper и ffmpeg). */
export function isVoiceConfigured(tools: VoiceTools): boolean {
  return tools.whisper !== null && tools.ffmpeg !== null;
}

function defaultModelDirs(): string[] {
  const home = os.homedir();
  return [
    path.join(home, ".local", "share", "whisper-cpp"),
    path.join(home, ".cache", "whisper"),
    "/opt/homebrew/share/whisper-cpp",
    "/usr/local/share/whisper-cpp",
  ];
}

/**
 * Ищет файл модели ggml для `whisper-cli`:
 * 1) явный `whisperModel` (`null` отключает поиск);
 * 2) `SHEBERHANA_WHISPER_MODEL` / `WHISPER_MODEL`;
 * 3) первый `ggml-*.bin` в стандартных каталогах (мультиязычные предпочтительнее `.en.bin`).
 */
export function findWhisperModel(opts: Pick<VoiceOptions, "whisperModel" | "env" | "modelDirs"> = {}): string | null {
  if (opts.whisperModel === null) return null;
  if (typeof opts.whisperModel === "string" && opts.whisperModel.trim() !== "") return opts.whisperModel.trim();
  const env = opts.env ?? process.env;
  const fromEnv = (env.SHEBERHANA_WHISPER_MODEL ?? env.WHISPER_MODEL ?? "").trim();
  if (fromEnv !== "") return fromEnv;
  const dirs = opts.modelDirs ?? defaultModelDirs();
  let englishFallback: string | null = null;
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.startsWith("ggml-") || !name.endsWith(".bin") || name.startsWith("ggml-for-tests")) continue;
      const full = path.join(dir, name);
      try {
        if (!fs.statSync(full).isFile()) continue;
      } catch {
        continue;
      }
      if (!name.endsWith(".en.bin")) return full;
      englishFallback ??= full;
    }
  }
  return englishFallback;
}

/** Очищает вывод whisper от меток времени, заглушек тишины и лишних переводов строк. */
export function cleanTranscript(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(TIMESTAMP_RE, "").replace(/\[BLANK_AUDIO\]/gi, "").trim())
    .filter((line) => line !== "")
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Безопасное расширение входного файла по имени/пути или MIME-типу. */
export function voiceExt(filePath?: string, mimeType?: string): string {
  if (filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if (SAFE_EXT_RE.test(ext)) return ext;
  }
  if (mimeType) {
    const lower = mimeType.toLowerCase();
    if (lower.includes("wav")) return ".wav";
    if (lower.includes("mpeg") || lower.includes("mp3")) return ".mp3";
    if (lower.includes("mp4") || lower.includes("m4a")) return ".m4a";
  }
  return ".oga";
}

const defaultRun: RunProcess = (bin, args) =>
  new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: EXEC_MAX_BUFFER }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr).trim() || err.message;
        reject(new Error(`${path.basename(bin)}: ${detail}`));
      } else {
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      }
    });
  });

function readIfExists(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * Расшифровывает голосовое сообщение локально:
 * - проверяет длительность (до 2 минут) и размер (до 20 МБ);
 * - проверяет наличие `whisper-cli` / `whisper` и `ffmpeg`;
 * - конвертирует через `ffmpeg` в WAV 16 кГц моно (если исходник не `.wav`);
 * - запускает `whisper-cli` или `whisper` с языком `ru` (или `auto`);
 * - всегда удаляет временные файлы.
 */
export async function transcribeVoice(input: VoiceInput, opts: VoiceOptions = {}): Promise<VoiceResult> {
  if (input.durationSec !== undefined && input.durationSec > MAX_VOICE_DURATION_SEC) {
    return { ok: false, reason: "too_long", message: VOICE_TOO_LONG };
  }
  if (input.audio.byteLength > MAX_VOICE_BYTES) {
    return { ok: false, reason: "error", message: "Голосовое сообщение слишком большое." };
  }
  const tools = opts.detectTools ? opts.detectTools() : detectVoiceTools(opts.envPath);
  if (!isVoiceConfigured(tools)) {
    return { ok: false, reason: "not_configured", message: VOICE_NOT_CONFIGURED };
  }
  const whisper = tools.whisper!;
  const ffmpeg = tools.ffmpeg!;
  const run = opts.run ?? defaultRun;
  const env = opts.env ?? process.env;
  const language = (opts.language ?? env.SHEBERHANA_WHISPER_LANG ?? "ru").trim() || "ru";
  const ext = voiceExt(input.ext ? `voice${input.ext.startsWith(".") ? input.ext : `.${input.ext}`}` : undefined);

  const workDir = fs.mkdtempSync(path.join(opts.tmpDir ?? os.tmpdir(), "sheber-voice-"));
  try {
    const rawFile = path.join(workDir, `input${ext}`);
    fs.writeFileSync(rawFile, input.audio);

    let wavFile = rawFile;
    if (ext !== ".wav") {
      wavFile = path.join(workDir, "audio.wav");
      await run(ffmpeg, ["-y", "-nostdin", "-i", rawFile, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavFile]);
    }

    let rawTranscript: string;
    if (whisper.kind === "whisper-cli") {
      const outPrefix = path.join(workDir, "transcript");
      const model = findWhisperModel(opts);
      const args = [
        ...(model ? ["-m", model] : []),
        "-l",
        language,
        "-nt",
        "-otxt",
        "-of",
        outPrefix,
        "-f",
        wavFile,
      ];
      const { stdout } = await run(whisper.bin, args);
      rawTranscript = readIfExists(`${outPrefix}.txt`) ?? stdout;
    } else {
      const args = [
        wavFile,
        ...(language !== "auto" ? ["--language", language] : []),
        "--output_format",
        "txt",
        "--output_dir",
        workDir,
      ];
      const { stdout } = await run(whisper.bin, args);
      const stem = path.parse(wavFile).name;
      rawTranscript = readIfExists(path.join(workDir, `${stem}.txt`)) ?? stdout;
    }

    const text = cleanTranscript(rawTranscript);
    if (text === "") {
      return { ok: false, reason: "empty", message: VOICE_EMPTY };
    }
    return { ok: true, text };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: "error", message: `Не удалось расшифровать голосовое: ${msg}` };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}
