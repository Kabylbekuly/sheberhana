import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_VOICE_DURATION_SEC,
  VOICE_NOT_CONFIGURED,
  VOICE_TOO_LONG,
  cleanTranscript,
  detectVoiceTools,
  findWhisperModel,
  isVoiceConfigured,
  transcribeVoice,
  voiceExt,
} from "../src/notify/voice.ts";

function makeExec(dir: string, name: string, executable = true): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(file, executable ? 0o755 : 0o644);
  return file;
}

test("detectVoiceTools: предпочитает whisper-cli, падает обратно на whisper, игнорирует неисполняемые", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-voice-path-"));
  try {
    // пустой PATH — ничего нет
    let tools = detectVoiceTools(dir);
    assert.deepEqual(tools, { whisper: null, ffmpeg: null });
    assert.equal(isVoiceConfigured(tools), false);

    // неисполняемые файлы не считаются
    makeExec(dir, "whisper-cli", false);
    makeExec(dir, "ffmpeg", false);
    tools = detectVoiceTools(dir);
    assert.deepEqual(tools, { whisper: null, ffmpeg: null });

    // только whisper + ffmpeg
    const whisper = makeExec(dir, "whisper", true);
    const ffmpeg = makeExec(dir, "ffmpeg", true);
    tools = detectVoiceTools(dir);
    assert.deepEqual(tools, { whisper: { kind: "whisper", bin: whisper }, ffmpeg });
    assert.equal(isVoiceConfigured(tools), true);

    // появился исполняемый whisper-cli — он в приоритете
    fs.chmodSync(path.join(dir, "whisper-cli"), 0o755);
    tools = detectVoiceTools(dir);
    assert.deepEqual(tools, { whisper: { kind: "whisper-cli", bin: path.join(dir, "whisper-cli") }, ffmpeg });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("findWhisperModel: явный путь, переменная среды, мультиязычная модель важнее .en.bin", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-voice-models-"));
  try {
    assert.equal(findWhisperModel({ whisperModel: null, modelDirs: [dir], env: {} }), null);
    assert.equal(findWhisperModel({ whisperModel: "/models/custom.bin", modelDirs: [dir], env: {} }), "/models/custom.bin");
    assert.equal(findWhisperModel({ modelDirs: [dir], env: { SHEBERHANA_WHISPER_MODEL: "/env/model.bin" } }), "/env/model.bin");

    // только тестовая заглушка — игнорируется
    fs.writeFileSync(path.join(dir, "ggml-for-tests-tiny.bin"), "x");
    assert.equal(findWhisperModel({ modelDirs: [dir], env: {} }), null);

    // .en.bin используется, если других нет
    const enModel = path.join(dir, "ggml-base.en.bin");
    fs.writeFileSync(enModel, "x");
    assert.equal(findWhisperModel({ modelDirs: [dir], env: {} }), enModel);

    // появилась мультиязычная модель — выбирается она
    const multiModel = path.join(dir, "ggml-small.bin");
    fs.writeFileSync(multiModel, "x");
    assert.equal(findWhisperModel({ modelDirs: [dir], env: {} }), multiModel);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cleanTranscript и voiceExt: очищают метки времени, [BLANK_AUDIO] и подбирают расширение", () => {
  assert.equal(
    cleanTranscript("[00:00:00.000 --> 00:00:02.500]  Бери SQLite.\n[00:00:02.500 --> 00:00:04.000]  И индекс. "),
    "Бери SQLite. И индекс.",
  );
  assert.equal(cleanTranscript("[00:00.000 --> 00:01.200] Привет"), "Привет");
  assert.equal(cleanTranscript("  [BLANK_AUDIO] \n"), "");

  assert.equal(voiceExt("voice/file_1.oga"), ".oga");
  assert.equal(voiceExt("voice/file_2.WAV"), ".wav");
  assert.equal(voiceExt("voice/noext", "audio/wav"), ".wav");
  assert.equal(voiceExt("voice/weird.too_long_ext", "audio/ogg"), ".oga");
});

test("transcribeVoice (whisper-cli): конвертирует .oga через ffmpeg, читает .txt и удаляет временные файлы", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-voice-tmp-"));
  const calls: { bin: string; args: string[] }[] = [];
  try {
    const res = await transcribeVoice(
      { audio: Buffer.from("fake-ogg-bytes"), ext: ".oga", durationSec: 12 },
      {
        tmpDir: tmpRoot,
        whisperModel: "/models/ggml-base.bin",
        detectTools: () => ({ whisper: { kind: "whisper-cli", bin: "/bin/whisper-cli" }, ffmpeg: "/bin/ffmpeg" }),
        run: async (bin, args) => {
          calls.push({ bin, args });
          if (bin === "/bin/ffmpeg") {
            const outWav = args.at(-1)!;
            assert.equal(fs.readFileSync(args[args.indexOf("-i") + 1]!, "utf8"), "fake-ogg-bytes");
            fs.writeFileSync(outWav, "fake-wav");
            return { stdout: "", stderr: "" };
          }
          const ofIdx = args.indexOf("-of");
          assert.ok(ofIdx >= 0);
          fs.writeFileSync(`${args[ofIdx + 1]}.txt`, " Бери SQLite \n");
          return { stdout: "", stderr: "" };
        },
      },
    );

    assert.deepEqual(res, { ok: true, text: "Бери SQLite" });
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.bin, "/bin/ffmpeg");
    assert.ok(calls[0]!.args.includes("-ar") && calls[0]!.args.includes("16000"));
    assert.ok(calls[0]!.args.includes("-ac") && calls[0]!.args.includes("1"));

    assert.equal(calls[1]!.bin, "/bin/whisper-cli");
    assert.ok(calls[1]!.args.includes("-m") && calls[1]!.args.includes("/models/ggml-base.bin"));
    assert.ok(calls[1]!.args.includes("-l") && calls[1]!.args.includes("ru"));
    assert.ok(calls[1]!.args.includes("-nt"));

    // временная папка полностью удалена
    assert.deepEqual(fs.readdirSync(tmpRoot), []);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("transcribeVoice: для .wav пропускает ffmpeg; поддерживает stdout и openai-whisper (включая auto)", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-voice-wav-"));
  const calls: { bin: string; args: string[] }[] = [];
  try {
    // .wav + whisper-cli без .txt файла (берёт stdout)
    const r1 = await transcribeVoice(
      { audio: Buffer.from("wav-data"), ext: ".wav", durationSec: MAX_VOICE_DURATION_SEC },
      {
        tmpDir: tmpRoot,
        whisperModel: null,
        language: "auto",
        detectTools: () => ({ whisper: { kind: "whisper-cli", bin: "/bin/whisper-cli" }, ffmpeg: "/bin/ffmpeg" }),
        run: async (bin, args) => {
          calls.push({ bin, args });
          return { stdout: "[00:00:00.000 --> 00:00:01.000] Делаем миграцию\n", stderr: "" };
        },
      },
    );
    assert.deepEqual(r1, { ok: true, text: "Делаем миграцию" });
    assert.equal(calls.length, 1, "ffmpeg не вызывался для .wav");
    assert.ok(calls[0]!.args.includes("-l") && calls[0]!.args.includes("auto"));
    assert.ok(!calls[0]!.args.includes("-m"));

    // openai-whisper с language=auto не передаёт --language и читает <stem>.txt
    calls.length = 0;
    const r2 = await transcribeVoice(
      { audio: Buffer.from("ogg-data"), ext: ".oga", durationSec: 5 },
      {
        tmpDir: tmpRoot,
        language: "auto",
        detectTools: () => ({ whisper: { kind: "whisper", bin: "/bin/whisper" }, ffmpeg: "/bin/ffmpeg" }),
        run: async (bin, args) => {
          calls.push({ bin, args });
          if (bin === "/bin/ffmpeg") {
            fs.writeFileSync(args.at(-1)!, "wav");
            return { stdout: "", stderr: "" };
          }
          const outDir = args[args.indexOf("--output_dir") + 1]!;
          const stem = path.parse(args[0]!).name;
          fs.writeFileSync(path.join(outDir, `${stem}.txt`), "Оставляем старый контракт\n");
          return { stdout: "", stderr: "" };
        },
      },
    );
    assert.deepEqual(r2, { ok: true, text: "Оставляем старый контракт" });
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.bin, "/bin/whisper");
    assert.ok(!calls[1]!.args.includes("--language"), "при auto openai-whisper определяет язык сам");
    assert.deepEqual(fs.readdirSync(tmpRoot), []);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("transcribeVoice: без whisper/ffmpeg, длиннее 2 минут, пустая речь и ошибка процесса с очисткой файлов", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-voice-err-"));
  let ran = 0;
  const countRun = async () => {
    ran++;
    return { stdout: "", stderr: "" };
  };
  try {
    // длиннее 2 минут
    const long = await transcribeVoice(
      { audio: Buffer.from("x"), ext: ".oga", durationSec: 121 },
      {
        tmpDir: tmpRoot,
        detectTools: () => ({ whisper: { kind: "whisper-cli", bin: "/bin/whisper-cli" }, ffmpeg: "/bin/ffmpeg" }),
        run: countRun,
      },
    );
    assert.deepEqual(long, { ok: false, reason: "too_long", message: VOICE_TOO_LONG });
    assert.equal(ran, 0);

    // нет whisper
    const noWhisper = await transcribeVoice(
      { audio: Buffer.from("x"), ext: ".oga", durationSec: 10 },
      { tmpDir: tmpRoot, detectTools: () => ({ whisper: null, ffmpeg: "/bin/ffmpeg" }), run: countRun },
    );
    assert.deepEqual(noWhisper, { ok: false, reason: "not_configured", message: VOICE_NOT_CONFIGURED });
    assert.equal(ran, 0);

    // нет ffmpeg
    const noFfmpeg = await transcribeVoice(
      { audio: Buffer.from("x"), ext: ".oga", durationSec: 10 },
      {
        tmpDir: tmpRoot,
        detectTools: () => ({ whisper: { kind: "whisper-cli", bin: "/bin/whisper-cli" }, ffmpeg: null }),
        run: countRun,
      },
    );
    assert.deepEqual(noFfmpeg, { ok: false, reason: "not_configured", message: VOICE_NOT_CONFIGURED });
    assert.equal(ran, 0);

    // пустая расшифровка ([BLANK_AUDIO])
    const empty = await transcribeVoice(
      { audio: Buffer.from("x"), ext: ".wav", durationSec: 3 },
      {
        tmpDir: tmpRoot,
        whisperModel: null,
        detectTools: () => ({ whisper: { kind: "whisper-cli", bin: "/bin/whisper-cli" }, ffmpeg: "/bin/ffmpeg" }),
        run: async () => ({ stdout: "[BLANK_AUDIO]\n", stderr: "" }),
      },
    );
    assert.equal(empty.ok, false);
    if (!empty.ok) assert.equal(empty.reason, "empty");

    // сбой процесса — временные файлы всё равно удаляются
    const failed = await transcribeVoice(
      { audio: Buffer.from("x"), ext: ".oga", durationSec: 5 },
      {
        tmpDir: tmpRoot,
        detectTools: () => ({ whisper: { kind: "whisper-cli", bin: "/bin/whisper-cli" }, ffmpeg: "/bin/ffmpeg" }),
        run: async () => {
          throw new Error("ffmpeg: invalid data");
        },
      },
    );
    assert.equal(failed.ok, false);
    if (!failed.ok) {
      assert.equal(failed.reason, "error");
      assert.match(failed.message, /invalid data/);
    }
    assert.deepEqual(fs.readdirSync(tmpRoot), [], "временные файлы удалены даже после ошибки");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
