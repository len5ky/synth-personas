#!/usr/bin/env bun
/**
 * Changelog between two landing-page captures, from their outline.md files.
 *
 *   scripts/outline-diff.ts <oldCaptureDir> <newCaptureDir> [--append <report.md>]
 *
 * Compares title, meta description, word count, headings, link/button
 * labels, and the first 300 words (word-level diff).
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";

export interface Outline {
  title: string;
  meta: string;
  words: number;
  headings: string[];
  ctas: string[];
  first300: string[];
}

export function parseOutline(md: string): Outline {
  const field = (label: string): string => md.match(new RegExp(`\\*\\*${label}\\*\\*: (.*)`))?.[1]?.trim() ?? "";
  const section = (name: string): string[] => {
    const start = md.indexOf(`## ${name}`);
    if (start === -1) return [];
    const rest = md.slice(start).split("\n").slice(1);
    const end = rest.findIndex((l) => l.startsWith("## "));
    return (end === -1 ? rest : rest.slice(0, end)).map((l) => l.trim()).filter(Boolean);
  };
  return {
    title: field("Document title"),
    meta: field("Meta description"),
    words: Number(field("Visible word count")) || 0,
    headings: section("Headings (in order)").filter((l) => l.startsWith("- ")).map((l) => l.slice(2)),
    ctas: section("Links and buttons")
      .filter((l) => l.startsWith("- "))
      .map((l) => l.slice(2).replace(/ → .*$/, "")),
    first300: section("First 300 words of visible text").join(" ").split(/\s+/).filter(Boolean),
  };
}

function setDiff(a: string[], b: string[]): { removed: string[]; added: string[] } {
  const sa = new Set(a);
  const sb = new Set(b);
  return { removed: a.filter((x) => !sb.has(x)), added: b.filter((x) => !sa.has(x)) };
}

/** Word-level LCS diff, returned as runs of removed/added text. */
function wordDiff(a: string[], b: string[]): Array<{ op: "-" | "+"; text: string }> {
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: Array<{ op: "-" | "+"; text: string }> = [];
  // Runs never merge across unchanged words: `group` bumps on every match.
  let group = 0;
  const groups: number[] = [];
  const push = (op: "-" | "+", w: string) => {
    const k = out.findIndex((r, idx) => r.op === op && groups[idx] === group);
    if (k !== -1) out[k]!.text += ` ${w}`;
    else {
      out.push({ op, text: w });
      groups.push(group);
    }
  };
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      i++;
      j++;
      group++;
      continue;
    }
    if (j < m && (i >= n || dp[i]![j + 1]! >= dp[i + 1]![j]!)) push("+", b[j++]!);
    else push("-", a[i++]!);
  }
  return out;
}

export function outlineChangelog(oldMd: string, newMd: string): string {
  const o = parseOutline(oldMd);
  const n = parseOutline(newMd);
  const lines: string[] = ["## Page changelog (old → new outline)", ""];
  if (o.title !== n.title) lines.push(`- **Title**: "${o.title}" → "${n.title}"`);
  if (o.meta !== n.meta) lines.push(`- **Meta description**: "${o.meta}" → "${n.meta}"`);
  lines.push(`- **Visible words**: ${o.words} → ${n.words} (${n.words - o.words >= 0 ? "+" : ""}${n.words - o.words})`);
  const h = setDiff(o.headings, n.headings);
  lines.push(`- **Headings**: ${o.headings.length} → ${n.headings.length}`);
  for (const x of h.removed) lines.push(`  - removed: ${x}`);
  for (const x of h.added) lines.push(`  - added: ${x}`);
  const c = setDiff(o.ctas, n.ctas);
  lines.push(`- **Links and buttons**: ${o.ctas.length} → ${n.ctas.length}`);
  for (const x of c.removed) lines.push(`  - removed: ${x}`);
  for (const x of c.added) lines.push(`  - added: ${x}`);
  lines.push(`- **Opening text, old**: "${o.first300.slice(0, 45).join(" ")}…"`);
  lines.push(`- **Opening text, new**: "${n.first300.slice(0, 45).join(" ")}…"`);
  const d = wordDiff(o.first300, n.first300);
  lines.push(`- **First 300 words**: ${d.length === 0 ? "unchanged" : `${d.length} changed runs (first 12 shown)`}`);
  for (const r of d.slice(0, 12)) {
    const text = r.text.length > 220 ? `${r.text.slice(0, 220)}…` : r.text;
    lines.push(`  - ${r.op === "-" ? "removed" : "added"}: "${text}"`);
  }
  lines.push("");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const appendIdx = args.indexOf("--append");
  const appendTo = appendIdx !== -1 ? args[appendIdx + 1] : undefined;
  const positional = appendIdx === -1 ? args : args.filter((_, i) => i !== appendIdx && i !== appendIdx + 1);
  const [oldDir, newDir] = positional;
  if (!oldDir || !newDir) {
    console.error("usage: outline-diff.ts <oldCaptureDir> <newCaptureDir> [--append <report.md>]");
    process.exit(2);
  }
  const log = outlineChangelog(
    await fs.readFile(join(oldDir, "outline.md"), "utf-8"),
    await fs.readFile(join(newDir, "outline.md"), "utf-8"),
  );
  console.log(log);
  if (appendTo) await fs.appendFile(appendTo, `\n${log}`, "utf-8");
}

if (process.argv[1]?.endsWith("outline-diff.ts")) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
