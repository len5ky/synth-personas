#!/usr/bin/env bun
/**
 * Capture a landing page for the `landing_page` evaluation kind.
 *
 *   scripts/capture-landing.ts <url> <outDir>
 *   The root package.json `capture` script runs this file, e.g. `npm run capture -- https://example.com evaluations/captures/example`
 *   (or `bun run capture -- ...` where bun is the package manager).
 *
 * Writes into <outDir>:
 *   fold-1440.png   desktop viewport (1440x900), above the fold only
 *   fold-390.png    mobile viewport (390x844), above the fold only
 *   full-1440.png   desktop full page (downscaled until it fits MAX_FULL_BYTES)
 *   full-390.png    mobile full page (same budget)
 *   outline.md      DOM outline: title, headings, links/buttons, word count,
 *                   image alts, first 300 words of visible text
 *
 * Chromium: set CHROMIUM_PATH to a chrome binary, otherwise the Playwright
 * default is used, then any ~/.cache/ms-playwright/chromium-* build found.
 */
import { existsSync, promises as fs, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";

const MAX_FULL_BYTES = 2 * 1024 * 1024;
const MAX_FULL_HEIGHT_CSS = 20_000;

interface OutlineLink {
  kind: "link" | "button";
  label: string;
  href: string | null;
}

interface Outline {
  title: string;
  metaDescription: string | null;
  headings: Array<{ level: number; text: string }>;
  links: OutlineLink[];
  wordCount: number;
  imageAlts: string[];
  first300: string;
}

function findChromium(): string | undefined {
  const fromEnv = process.env.CHROMIUM_PATH;
  if (fromEnv) return fromEnv;
  const bundled = chromium.executablePath();
  if (bundled && existsSync(bundled)) return undefined; // Playwright finds it itself
  const homes = new Set([homedir(), process.env.USER ? `/home/${process.env.USER}` : ""]);
  for (const home of homes) {
    const cache = join(home, ".cache", "ms-playwright");
    if (!home || !existsSync(cache)) continue;
    const builds = readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse();
    for (const b of builds) {
      const bin = join(cache, b, "chrome-linux64", "chrome");
      if (existsSync(bin)) return bin;
    }
  }
  throw new Error("no Chromium found: set CHROMIUM_PATH or install one with `playwright install chromium` (via npx or bunx)");
}

async function openPage(
  browser: Browser,
  url: string,
  viewport: { width: number; height: number },
  opts: { mobile?: boolean; scale?: number } = {},
): Promise<Page> {
  const ctx = await browser.newContext({
    viewport,
    deviceScaleFactor: opts.scale ?? 1,
    isMobile: opts.mobile ?? false,
    hasTouch: opts.mobile ?? false,
  });
  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: "networkidle", timeout: 60_000 });
  // Let entrance animations and web fonts settle.
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(1200);
  return page;
}

/** Scroll through the page so lazy images and reveal-on-scroll sections render, then return to top. */
async function scrollThrough(page: Page): Promise<void> {
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  const step = page.viewportSize()?.height ?? 900;
  for (let y = 0; y < Math.min(height, MAX_FULL_HEIGHT_CSS); y += step) {
    await page.evaluate((top) => window.scrollTo(0, top), y);
    await page.waitForTimeout(250);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForLoadState("networkidle").catch(() => undefined);
  await page.waitForTimeout(600);
}

async function extractOutline(page: Page): Promise<Outline> {
  return page.evaluate((): Outline => {
    const visible = (el: Element): boolean => {
      const he = el as HTMLElement;
      if (he.getClientRects().length === 0) return false;
      const style = window.getComputedStyle(he);
      return style.visibility !== "hidden" && style.display !== "none";
    };
    const clean = (s: string | null | undefined): string => (s ?? "").replace(/\s+/g, " ").trim();

    const headings = Array.from(document.querySelectorAll("h1,h2,h3,h4,h5,h6"))
      .filter(visible)
      .map((h) => ({ level: Number(h.tagName.slice(1)), text: clean((h as HTMLElement).innerText) }))
      .filter((h) => h.text.length > 0);

    const links: OutlineLink[] = [];
    const seen = new Set<string>();
    for (const el of Array.from(document.querySelectorAll("a[href], button, [role='button']"))) {
      if (!visible(el)) continue;
      const he = el as HTMLElement;
      const label = clean(he.innerText) || clean(he.getAttribute("aria-label")) || clean(he.getAttribute("title"));
      const isLink = el.tagName === "A";
      const href = isLink ? (el as HTMLAnchorElement).href : null;
      const key = `${label}|${href ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      links.push({ kind: isLink ? "link" : "button", label: label || "(no label)", href });
    }

    const text = clean(document.body.innerText);
    const words = text.split(" ").filter(Boolean);
    const imageAlts = Array.from(document.querySelectorAll("img"))
      .filter(visible)
      .map((img) => clean(img.getAttribute("alt")) || "(no alt)");

    return {
      title: clean(document.title),
      metaDescription: clean(document.querySelector("meta[name='description']")?.getAttribute("content")) || null,
      headings,
      links,
      wordCount: words.length,
      imageAlts,
      first300: words.slice(0, 300).join(" "),
    };
  });
}

function renderOutline(url: string, o: Outline): string {
  const lines: string[] = [];
  lines.push(`# Page outline`, "");
  lines.push(`- **URL**: ${url}`);
  lines.push(`- **Document title**: ${o.title || "(none)"}`);
  if (o.metaDescription) lines.push(`- **Meta description**: ${o.metaDescription}`);
  lines.push(`- **Visible word count**: ${o.wordCount}`, "");
  lines.push(`## Headings (in order)`, "");
  if (o.headings.length === 0) lines.push("(no headings)");
  for (const h of o.headings) lines.push(`- H${h.level}: ${h.text}`);
  lines.push("", `## Links and buttons`, "");
  if (o.links.length === 0) lines.push("(none)");
  for (const l of o.links) lines.push(`- [${l.kind}] ${l.label}${l.href ? ` → ${l.href}` : ""}`);
  lines.push("", `## Image alt texts`, "");
  if (o.imageAlts.length === 0) lines.push("(no images)");
  for (const a of o.imageAlts) lines.push(`- ${a}`);
  lines.push("", `## First 300 words of visible text`, "", o.first300, "");
  return lines.join("\n");
}

/** Full page: shrink the device scale until the PNG fits the byte budget. */
async function captureFull(
  browser: Browser,
  url: string,
  path: string,
  viewport: { width: number; height: number },
  mobile: boolean,
): Promise<void> {
  const name = basename(path);
  for (const scale of [1, 0.75, 0.5, 0.35]) {
    const page = await openPage(browser, url, viewport, { scale, mobile });
    await scrollThrough(page);
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    const clipHeight = Math.min(height, MAX_FULL_HEIGHT_CSS);
    const buf = await page.screenshot({
      fullPage: true,
      clip: clipHeight === height ? undefined : { x: 0, y: 0, width: viewport.width, height: clipHeight },
    });
    await page.context().close();
    await fs.writeFile(path, buf);
    console.log(`${name}: scale ${scale}, ${height}px tall, ${(buf.length / 1024).toFixed(0)} KB`);
    if (buf.length <= MAX_FULL_BYTES) return;
  }
}

async function main(): Promise<void> {
  const [url, outArg] = process.argv.slice(2);
  if (!url || !outArg) {
    console.error("usage: capture-landing.ts <url> <outDir>");
    process.exit(2);
  }
  const outDir = resolve(outArg);
  await fs.mkdir(outDir, { recursive: true });

  const browser = await chromium.launch({ headless: true, executablePath: findChromium() });
  try {
    // Desktop: fold, outline, then full page.
    const desk = await openPage(browser, url, { width: 1440, height: 900 });
    await desk.screenshot({ path: join(outDir, "fold-1440.png") });
    await scrollThrough(desk);
    const outline = await extractOutline(desk);
    await fs.writeFile(join(outDir, "outline.md"), renderOutline(url, outline), "utf-8");
    await desk.context().close();

    // Mobile fold.
    const mob = await openPage(browser, url, { width: 390, height: 844 }, { mobile: true });
    await mob.screenshot({ path: join(outDir, "fold-390.png") });
    await mob.context().close();

    await captureFull(browser, url, join(outDir, "full-1440.png"), { width: 1440, height: 900 }, false);
    await captureFull(browser, url, join(outDir, "full-390.png"), { width: 390, height: 844 }, true);

    console.log(`captured ${url} → ${outDir}`);
    console.log(`  headings: ${outline.headings.length}, links/buttons: ${outline.links.length}, words: ${outline.wordCount}`);
  } finally {
    await browser.close();
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.stack ?? e.message : String(e));
  process.exit(1);
});
