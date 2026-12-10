// Репортёр node:test: копит время файлов (сумма duration_ms событий верхнего уровня) и в конце выдаёт
// JSON { "<абсолютный путь>": ms }. Подключается через --test-reporter=<этот файл> (см. nodeReporterArgs).
interface TestEvent {
  type: string;
  data?: { file?: string; nesting?: number; details?: { duration_ms?: number } };
}

export default async function* timingsReporter(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  const files: Record<string, number> = {};
  for await (const event of source) {
    if (event.type !== "test:pass" && event.type !== "test:fail") continue;
    const d = event.data;
    if (!d?.file || d.nesting !== 0) continue;
    const ms = Number(d.details?.duration_ms);
    if (!Number.isFinite(ms)) continue;
    files[d.file] = (files[d.file] ?? 0) + ms;
  }
  yield JSON.stringify(files);
}
