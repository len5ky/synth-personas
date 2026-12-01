#!/usr/bin/env bun
/**
 * Compare two judges that scored the same page with the same personas
 * (e.g. Claude Opus via claude-cli vs Gemini via OpenRouter). Scales may
 * differ, so this compares rank order, shares and verdicts, not raw means.
 *
 *   scripts/compare-judges.ts <runA> <labelA> <runB> <labelB> [--out <basename>]
 *
 * Writes <runA>/<basename>.md and .json (default basename judge-comparison). If comparison.json exists in
 * both run dirs (from compare-landing-runs.ts), the old-vs-new verdicts are
 * compared too. Speed: per-call wall_ms when recorded, else each sample's
 * finished_at − started_at; panel wall clock = last finish − first start.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";

interface Sample {
  persona_slug: string;
  started_at?: string;
  finished_at?: string;
  wall_ms?: number;
  passes?: Record<string, { wall_ms?: number; usage?: Record<string, unknown> }>;
  feedback?: { scores?: Record<string, { score?: number }>; answers?: Record<string, string> };
  glance?: { gut_trust?: number; first_click?: string };
  usage?: Record<string, unknown> | null;
}

interface RunData {
  dir: string;
  label: string;
  samples: Sample[];
  rubric: Array<{ name: string; scale: [number, number] }>;
  model: string;
  provider: string;
}

async function loadRun(dir: string, label: string): Promise<RunData> {
  const manifest = JSON.parse(await fs.readFile(join(dir, "manifest.json"), "utf-8")) as Record<string, unknown>;
  const files = (await fs.readdir(join(dir, "personas"))).filter((f) => f.endsWith(".json") && !f.endsWith(".error.json"));
  const samples: Sample[] = [];
  for (const f of files.sort()) samples.push(JSON.parse(await fs.readFile(join(dir, "personas", f), "utf-8")) as Sample);
  return {
    dir,
    label,
    samples,
    rubric: manifest.rubric as RunData["rubric"],
    model: String(manifest.model_default),
    provider: String(manifest.model_provider ?? "openrouter"),
  };
}

const r3 = (x: number): number => Math.round(x * 1000) / 1000;

function quantile(values: number[], q: number): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return r3(s[lo]! + (s[hi]! - s[lo]!) * (pos - lo));
}

function num(v: unknown): number {
  return typeof v === "number" ? v : 0;
}

function speed(run: RunData) {
  const callMs = run.samples.flatMap((s) =>
    Object.values(s.passes ?? {}).flatMap((p) => (typeof p.wall_ms === "number" ? [p.wall_ms] : [])),
  );
  const sampleMs = run.samples.flatMap((s) => {
    if (typeof s.wall_ms === "number") return [s.wall_ms];
    if (s.started_at && s.finished_at) return [Date.parse(s.finished_at) - Date.parse(s.started_at)];
    return [];
  });
  const starts = run.samples.flatMap((s) => (s.started_at ? [Date.parse(s.started_at)] : []));
  const ends = run.samples.flatMap((s) => (s.finished_at ? [Date.parse(s.finished_at)] : []));
  return {
    n_samples: run.samples.length,
    per_call_s: { p50: sec(quantile(callMs, 0.5)), p95: sec(quantile(callMs, 0.95)), n: callMs.length },
    per_sample_two_passes_s: { p50: sec(quantile(sampleMs, 0.5)), p95: sec(quantile(sampleMs, 0.95)) },
    panel_wall_s: starts.length && ends.length ? r3((Math.max(...ends) - Math.min(...starts)) / 1000) : null,
  };
}

const sec = (ms: number | null): number | null => (ms === null ? null : r3(ms / 1000));

function usageTotals(run: RunData) {
  const t = { prompt_tokens: 0, completion_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, input_tokens: 0, thinking_tokens: 0, cost_usd: 0 };
  for (const s of run.samples) {
    const u = s.usage ?? {};
    t.prompt_tokens += num(u.prompt_tokens);
    t.completion_tokens += num(u.completion_tokens);
    t.cache_read_input_tokens += num(u.cache_read_input_tokens);
    t.cache_creation_input_tokens += num(u.cache_creation_input_tokens);
    t.input_tokens += num(u.input_tokens);
    t.thinking_tokens += num(u.thinking_tokens);
    t.cost_usd += num(u.cost);
  }
  t.cost_usd = r3(t.cost_usd);
  return t;
}

/** Rubric means normalized to 0–1 so different scales line up. */
function rubricMeans(run: RunData): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of run.rubric) {
    const vals = run.samples.flatMap((s) => {
      const v = s.feedback?.scores?.[r.name]?.score;
      return typeof v === "number" ? [v] : [];
    });
    const m = vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length);
    out[r.name] = r3((m - r.scale[0]) / (r.scale[1] - r.scale[0]));
  }
  return out;
}

function ranks(values: Record<string, number>): Record<string, number> {
  const sorted = Object.entries(values).sort(([, a], [, b]) => b - a);
  const out: Record<string, number> = {};
  sorted.forEach(([k], i) => (out[k] = i + 1));
  return out;
}

/** Spearman's rho without tie correction (ties are rare on means). */
function spearman(a: Record<string, number>, b: Record<string, number>): number {
  const keys = Object.keys(a);
  const n = keys.length;
  const d2 = keys.reduce((s, k) => s + (a[k]! - b[k]!) ** 2, 0);
  return r3(1 - (6 * d2) / (n * (n * n - 1)));
}

function intentShares(run: RunData): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of run.samples) {
    const a = s.feedback?.answers?.buying_intent;
    if (a) out[a] = (out[a] ?? 0) + 1;
  }
  const n = Object.values(out).reduce((x, y) => x + y, 0);
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, r3(v / n)]));
}

/** Per persona: rank personas by their overall mean (0–1) under each judge, then Spearman across personas. */
function personaAgreement(a: RunData, b: RunData): { rho: number; n: number } {
  const mean = (run: RunData): Record<string, number> => {
    const acc: Record<string, number[]> = {};
    for (const s of run.samples) {
      for (const r of run.rubric) {
        const v = s.feedback?.scores?.[r.name]?.score;
        if (typeof v === "number") (acc[s.persona_slug] ??= []).push((v - r.scale[0]) / (r.scale[1] - r.scale[0]));
      }
    }
    return Object.fromEntries(Object.entries(acc).map(([k, v]) => [k, v.reduce((x, y) => x + y, 0) / v.length]));
  };
  const ma = mean(a);
  const mb = mean(b);
  const common = Object.keys(ma).filter((k) => k in mb);
  const pick = (m: Record<string, number>) => Object.fromEntries(common.map((k) => [k, m[k]!]));
  return { rho: spearman(ranks(pick(ma)), ranks(pick(mb))), n: common.length };
}

interface CompMetric {
  metric: string;
  diff_mean: number | null;
  diff_ci95_low: number | null;
  diff_ci95_high: number | null;
  detected: boolean;
}

async function verdicts(dir: string): Promise<CompMetric[] | null> {
  try {
    const j = JSON.parse(await fs.readFile(join(dir, "comparison.json"), "utf-8")) as { metrics: CompMetric[] };
    return j.metrics;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const outIdx = argv.indexOf("--out");
  const base = outIdx === -1 ? "judge-comparison" : argv[outIdx + 1] ?? "judge-comparison";
  const [dirA, labelA, dirB, labelB] = outIdx === -1 ? argv : argv.filter((_, i) => i !== outIdx && i !== outIdx + 1);
  if (!dirA || !labelA || !dirB || !labelB) {
    console.error("usage: compare-judges.ts <runA> <labelA> <runB> <labelB>");
    process.exit(2);
  }
  const A = await loadRun(dirA, labelA);
  const B = await loadRun(dirB, labelB);
  const meansA = rubricMeans(A);
  const meansB = rubricMeans(B);
  const rankA = ranks(meansA);
  const rankB = ranks(meansB);
  const rubricRho = spearman(rankA, rankB);
  const pa = personaAgreement(A, B);
  const intentA = intentShares(A);
  const intentB = intentShares(B);
  const vA = await verdicts(dirA);
  const vB = await verdicts(dirB);

  const L: string[] = [`# Judge comparison: ${A.label} vs ${B.label}`, ""];
  L.push(`- **${A.label}**: \`${A.dir}\` (${A.provider}, ${A.model}, ${A.samples.length} samples, scale ${A.rubric[0]?.scale.join("–")})`);
  L.push(`- **${B.label}**: \`${B.dir}\` (${B.provider}, ${B.model}, ${B.samples.length} samples, scale ${B.rubric[0]?.scale.join("–")})`, "");
  L.push("Scales differ, so rubric means are normalized to 0–1 ((mean − min) / (max − min)) and compared by rank.", "");
  L.push("## Rubric rank order", "");
  L.push(`| Rubric | ${A.label} (0–1) | rank | ${B.label} (0–1) | rank |`, "|---|---|---|---|---|");
  for (const r of A.rubric) L.push(`| ${r.name} | ${meansA[r.name]} | ${rankA[r.name]} | ${meansB[r.name]} | ${rankB[r.name]} |`);
  L.push("", `Spearman rho over rubric means: **${rubricRho}**. Across personas (overall mean per persona): rho ${pa.rho} (n = ${pa.n}).`, "");
  L.push("## Buying intent shares", "");
  const opts = [...new Set([...Object.keys(intentA), ...Object.keys(intentB)])];
  L.push(`| Answer | ${A.label} | ${B.label} |`, "|---|---|---|");
  for (const o of opts) L.push(`| ${o} | ${((intentA[o] ?? 0) * 100).toFixed(0)}% | ${((intentB[o] ?? 0) * 100).toFixed(0)}% |`);
  L.push("");
  if (vA && vB) {
    L.push("## Old vs new verdicts (paired CI excludes zero)", "");
    L.push(`| Metric | ${A.label} diff [CI] | ${A.label} | ${B.label} diff [CI] | ${B.label} | Agree? |`, "|---|---|---|---|---|---|");
    const dir = (m: CompMetric) => (m.detected ? (m.diff_mean! > 0 ? "new higher" : "new lower") : "none");
    for (const m of vA) {
      const o = vB.find((x) => x.metric === m.metric);
      if (!o) continue;
      L.push(
        `| ${m.metric} | ${m.diff_mean} [${m.diff_ci95_low}, ${m.diff_ci95_high}] | ${dir(m)} | ${o.diff_mean} [${o.diff_ci95_low}, ${o.diff_ci95_high}] | ${dir(o)} | ${dir(m) === dir(o) ? "yes" : "**no**"} |`,
      );
    }
    L.push("");
  }
  const sA = speed(A);
  const sB = speed(B);
  const uA = usageTotals(A);
  const uB = usageTotals(B);
  L.push("## Speed and usage (this page's run only)", "");
  L.push(`| | ${A.label} | ${B.label} |`, "|---|---|---|");
  L.push(`| per call p50 / p95 (s) | ${sA.per_call_s.p50 ?? "n/a"} / ${sA.per_call_s.p95 ?? "n/a"} | ${sB.per_call_s.p50 ?? "n/a"} / ${sB.per_call_s.p95 ?? "n/a"} |`);
  L.push(`| per sample, both passes, p50 / p95 (s) | ${sA.per_sample_two_passes_s.p50} / ${sA.per_sample_two_passes_s.p95} | ${sB.per_sample_two_passes_s.p50} / ${sB.per_sample_two_passes_s.p95} |`);
  L.push(`| panel wall clock (s) | ${sA.panel_wall_s} | ${sB.panel_wall_s} |`);
  L.push(`| prompt / completion tokens | ${uA.prompt_tokens} / ${uA.completion_tokens} | ${uB.prompt_tokens} / ${uB.completion_tokens} |`);
  L.push(`| reported cost (USD) | ${uA.cost_usd} | ${uB.cost_usd} |`, "");
  await fs.writeFile(join(dirA, `${base}.md`), L.join("\n"), "utf-8");
  const json = {
    a: { label: A.label, dir: A.dir, speed: sA, usage: uA, rubric_norm_means: meansA, rubric_ranks: rankA, intent_shares: intentA },
    b: { label: B.label, dir: B.dir, speed: sB, usage: uB, rubric_norm_means: meansB, rubric_ranks: rankB, intent_shares: intentB },
    rubric_rank_spearman: rubricRho,
    persona_rank_spearman: pa,
  };
  await fs.writeFile(join(dirA, `${base}.json`), JSON.stringify(json, null, 2), "utf-8");
  console.log(`judge comparison: ${join(dirA, `${base}.md`)}`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.stack ?? e.message : String(e));
  process.exit(1);
});
