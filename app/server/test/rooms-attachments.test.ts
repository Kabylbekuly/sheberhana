import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  displayName,
  fileKey,
  parseRoomFileUrl,
  roomFilePath,
  saveRoomFile,
  sniffType,
  storedName,
  storedType,
  topicShotPaths,
} from "../src/rooms/attachments.ts";

// SPR-45-SERVER-TG_ROOM_MEDIA: файлы чата на диске — тип по содержимому, свои имена, путь не выходит из папки комнаты.

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);

test("sniffType: тип по сигнатуре, а не по имени; SVG, HTML-скрипт и exe — не разрешены", () => {
  assert.equal(sniffType(PNG), "image/png");
  assert.equal(sniffType(Buffer.from([0xff, 0xd8, 0xff, 0xe1])), "image/jpeg");
  assert.equal(sniffType(Buffer.from("GIF89a....")), "image/gif");
  assert.equal(sniffType(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")])), "image/webp");
  assert.equal(sniffType(Buffer.from("%PDF-1.7\n")), "application/pdf");
  assert.equal(sniffType(Buffer.from([0x50, 0x4b, 0x03, 0x04, 1])), "application/zip");
  assert.equal(sniffType(Buffer.concat([Buffer.alloc(4), Buffer.from("ftypisom")])), "video/mp4");
  assert.equal(sniffType(Buffer.concat([Buffer.alloc(4), Buffer.from("ftypqt  ")])), "video/quicktime");
  assert.equal(sniffType(Buffer.from("OggS\0\x02")), "audio/ogg");
  assert.equal(sniffType(Buffer.from("2026-12-01 ERROR: упало\n")), "text/plain");
  // svg и html — текст: отдаются как text/plain с nosniff, браузер их не исполняет
  assert.equal(sniffType(Buffer.from("<svg onload=alert(1)>")), "text/plain");
  assert.equal(sniffType(Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00])), null);
  assert.equal(sniffType(Buffer.alloc(0)), null);
});

test("имя на диске: своё, ключ Telegram — только безопасный, иначе хэш", () => {
  assert.equal(storedName("tg", "AQADabc-_1", "image/png"), "tg-AQADabc-_1.png");
  assert.match(storedName("tg", "../../x", "text/plain"), /^tg-[0-9a-f]{32}\.txt$/);
  assert.equal(fileKey("a/b"), fileKey("a/b"));
  assert.equal(storedType("tg-abc.png"), "image/png");
  assert.equal(storedType("tg-abc.svg"), null);
  assert.equal(storedType("../tg-abc.png"), null);
  assert.equal(displayName("../../etc/passwd", "x"), "passwd");
  assert.equal(displayName("..\\..\\boot.ini", "x"), "boot.ini");
  assert.equal(displayName("   ", "запасное"), "запасное");
});

test("roomFilePath: `../../x`, абсолютные пути и чужие имена не выходят из папки комнаты", () => {
  const dir = "/srv/files";
  assert.equal(roomFilePath(dir, 3, "general", "tg-abc.png"), path.resolve("/srv/files/rooms/3/general/tg-abc.png"));
  assert.equal(roomFilePath(dir, 3, "12", "site-ff.pdf"), path.resolve("/srv/files/rooms/3/12/site-ff.pdf"));
  for (const [seg, name] of [
    ["general", "../../x"],
    ["..", "tg-abc.png"],
    ["general", "../4/general/tg-abc.png"],
    ["general", "/etc/passwd"],
    ["general", "tg-abc.png/.."],
    ["0", "tg-abc.png"],
    ["general", "passwd"],
    ["general", "tg-a.b.png"],
  ] as const) {
    assert.equal(roomFilePath(dir, 3, seg, name), null, `${seg}/${name}`);
  }
});

test("parseRoomFileUrl: только адрес файлов этого проекта", () => {
  assert.deepEqual(parseRoomFileUrl(5, "/api/projects/5/room/files/general/tg-abc.png"), { seg: "general", name: "tg-abc.png" });
  assert.equal(parseRoomFileUrl(6, "/api/projects/5/room/files/general/tg-abc.png"), null);
  assert.equal(parseRoomFileUrl(5, "/api/projects/5/room/files/general/..%2F..%2Fx"), null);
  assert.equal(parseRoomFileUrl(5, "https://example.com/api/projects/5/room/files/general/tg-abc.png"), null);
  assert.equal(parseRoomFileUrl(5, undefined), null);
});

test("saveRoomFile: второй раз тот же файл не перезаписывается; topicShotPaths — только картинки темы", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-room-files-"));
  try {
    assert.equal(await saveRoomFile(dir, 1, "7", "tg-a.png", PNG), true);
    assert.equal(await saveRoomFile(dir, 1, "7", "tg-a.png", Buffer.from("другое")), false);
    assert.deepEqual(fs.readFileSync(path.join(dir, "rooms/1/7/tg-a.png")), PNG);
    await saveRoomFile(dir, 1, "7", "tg-b.txt", Buffer.from("лог"));
    assert.deepEqual(await topicShotPaths(dir, 1, 7), [path.join(dir, "rooms/1/7/tg-a.png")]);
    assert.deepEqual(await topicShotPaths(dir, 1, 8), []);
    await assert.rejects(saveRoomFile(dir, 1, "general", "../../x", PNG));
    // временных файлов не осталось
    assert.deepEqual(fs.readdirSync(path.join(dir, "rooms/1/7")).sort(), ["tg-a.png", "tg-b.txt"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
