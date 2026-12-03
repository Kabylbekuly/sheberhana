import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import { describe, expect, it } from "vitest";

// vitest запускается из app/web
const WEB_ROOT = process.cwd();
const SRC = join(WEB_ROOT, "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === "test" ? [] : files(p);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [p] : [];
  });
}

describe("сборка сайта не привязана к адресу сервиса", () => {
  const sources = files(SRC).map((p) => [p, readFileSync(p, "utf-8")] as const);

  it("в исходниках нет жёстких адресов сервиса и портов", () => {
    expect(sources.length).toBeGreaterThan(0);
    for (const [p, text] of sources) {
      expect(text, p).not.toMatch(/127\.0\.0\.1|localhost|:431[01]\b/);
    }
  });

  it("запросы не отключают куки того же адреса", () => {
    for (const [p, text] of sources) {
      expect(text, p).not.toMatch(/credentials:\s*["']omit["']/);
    }
  });
});

describe("PWA: manifest, service worker и сборка", () => {
  it("index.html ссылается на manifest.webmanifest и иконку", () => {
    const html = readFileSync(join(WEB_ROOT, "index.html"), "utf-8");
    expect(html).toMatch(/<link[^>]+rel=["']manifest["'][^>]+href=["']\/manifest\.webmanifest["']/);
    expect(html).toMatch(/<meta[^>]+name=["']theme-color["'][^>]+content=["']#111318["']/);
  });

  it("manifest.webmanifest описывает sheberhana в тёмной теме с иконками 192/512 и maskable", () => {
    const raw = readFileSync(join(WEB_ROOT, "public", "manifest.webmanifest"), "utf-8");
    const manifest = JSON.parse(raw) as {
      name: string;
      short_name: string;
      display: string;
      start_url: string;
      theme_color: string;
      background_color: string;
      icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
    };
    expect(manifest.name).toBe("sheberhana");
    expect(manifest.short_name).toBe("sheberhana");
    expect(manifest.display).toBe("standalone");
    expect(manifest.start_url).toBe("/");
    expect(manifest.theme_color).toBe("#111318");
    expect(manifest.background_color).toBe("#111318");
    expect(manifest.icons.some((i) => i.sizes.includes("192x192"))).toBe(true);
    expect(manifest.icons.some((i) => i.sizes.includes("512x512"))).toBe(true);
    expect(manifest.icons.some((i) => i.purpose?.includes("maskable"))).toBe(true);
    for (const icon of manifest.icons) {
      expect(existsSync(join(WEB_ROOT, "public", icon.src.replace(/^\//, ""))), icon.src).toBe(true);
    }
  });

  it("сборка Vite кладёт manifest.webmanifest, иконки и sw.js, а index.html сохраняет ссылку", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "sheberhana-web-build-"));
    try {
      await build({
        root: WEB_ROOT,
        logLevel: "silent",
        build: { outDir, emptyOutDir: true, minify: false, sourcemap: false },
      });
      expect(existsSync(join(outDir, "manifest.webmanifest"))).toBe(true);
      expect(existsSync(join(outDir, "sw.js"))).toBe(true);
      expect(existsSync(join(outDir, "icon.svg"))).toBe(true);
      expect(existsSync(join(outDir, "icon-maskable.svg"))).toBe(true);
      const builtHtml = readFileSync(join(outDir, "index.html"), "utf-8");
      expect(builtHtml).toMatch(/<link[^>]+rel=["']manifest["'][^>]+href=["']\/manifest\.webmanifest["']/);
      const builtSw = readFileSync(join(outDir, "sw.js"), "utf-8");
      expect(builtSw).toContain('addEventListener("push"');
      expect(builtSw).toContain('addEventListener("notificationclick"');
      expect(builtSw).not.toMatch(/addEventListener\(["']fetch["']/);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 30000);
});
