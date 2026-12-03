/**
 * Расшифровать копию базы: `node app/server/src/backup/restore.ts <копия.db.gz.enc> <куда.db> [файл ключа]`.
 * Ключ по умолчанию — `~/.sheberhana/backup-key` (или `$SHEBERHANA_HOME/backup-key`). Полученный файл кладут на место
 * `~/.sheberhana/sheberhana.db`, остановив сервис.
 */
import fs from "node:fs";
import path from "node:path";
import { sheberhanaHome } from "../home.ts";
import { decryptBackup } from "./offsite.ts";

if (import.meta.main) {
  const [from, to, keyArg] = process.argv.slice(2);
  if (!from || !to) {
    console.error("как: node app/server/src/backup/restore.ts <копия.db.gz.enc> <куда.db> [файл ключа]");
    process.exit(2);
  }
  if (fs.existsSync(to)) {
    console.error(`${to} уже есть — укажите новый файл, чтобы ничего не затереть`);
    process.exit(2);
  }
  const keyFile = keyArg ?? path.join(sheberhanaHome(), "backup-key");
  const key = Buffer.from(fs.readFileSync(keyFile, "utf-8").trim(), "hex");
  fs.writeFileSync(to, decryptBackup(fs.readFileSync(from), key));
  console.log(`готово: ${to}`);
}
