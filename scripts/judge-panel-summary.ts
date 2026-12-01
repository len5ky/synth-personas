#!/usr/bin/env bun
/**
 * Several judges side by side on the same old-vs-new experiment.
 *
 *   scripts/judge-panel-summary.ts <outDir> <label>=<newRunDir> [<label>=<newRunDir> ...]
 *
 * Each new-page run dir must hold comparison.json (compare-landing-runs.ts).
 * Writes <outDir>/judge-panel-summary.md and .json with:
 *   - which metrics each judge flagged as detected (paired CI excludes 0), and in which direction
 *   - between-persona sd (of persona means) and pooled within-persona sd on the new page, per rubric
 *   - how many personas gave more than one distinct buying_intent across their samples (new page)
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";

interface Metric {
  metric: string;
  diff_mean: number | null;
  diff_ci95_low: number | null;
  diff_ci95_high: number | null;
  detected: boolean;
}

interface Sample {
  persona_slug: string;
  feedback?: { scores?: Record<string, { score?: number }>; answers?: Record<string, string> };
}

const r2 = (x: number): number => Math.round(x * 100) / 100;

function sd(values: number[]): number {
  if (values.length < 2) return 0;
  const m = values.reduce((a, b) => a + b, 0) / values.length;
  return Math.sqrt(values.reduce((a, v) => a + (v - m) ** 2, 0) / (values.length - 1));
}

async function loadSamples(dir: string): Promise<Sample[]> {
  const files = (await fs.readdir(join(dir, "personas"))).filter((f) => f.endsWith(".json") && !f.endsWith(".error.json"));
  return Promise.all(files.map(async (f) => JSON.parse(await fs.readFile(join(dir, "personas", f), "utf-8")) as Sample));
}

function spread(samples: Sample[], rubric: string, scale: [number, number]) {
  const byPersona = new Map<string, number[]>();
  for (const s of samples) {
    const v = s.feedback?.scores?.[rubric]?.score;
    if (typeof v !== "number") continue;
    if (!byPersona.has(s.persona_slug)) byPersona.set(s.persona_slug, []);
    byPersona.get(s.persona_slug)!.push(v);
  }
  const groups = [...byPersona.values()];
  const means = groups.map((g) => g.reduce((a, b) => a + b, 0) / g.length);
  let ss = 0;
  let df = 0;
  for (const g of groups) {
    const m = g.reduce((a, b) => a + b, 0) / g.length;
    ss += g.reduce((a, v) => a + (v - m) ** 2, 0);
    df += g.length - 1;
  }
  const width = scale[1] - scale[0];
  const between = sd(means);
  const within = df > 0 ? Math.sqrt(ss / df) : 0;
  return {
    between_sd: r2(between),
    within_sd: r2(within),
    between_sd_pct_of_scale: r2((100 * between) / width),
    within_sd_pct_of_scale: r2((100 * within) / width),
    samples_per_persona: groups.length ? r2(groups.reduce((a, g) => a + g.length, 0) / groups.length) : 0,
  };
}

async function main(): Promise<void> {
  const [outDir, ...pairs] = process.argv.slice(2);
  if (!outDir || pairs.length === 0) {
    console.error("usage: judge-panel-summary.ts <outDir> <label>=<newRunDir> ...");
    process.exit(2);
  }
  const judges = await Promise.all(
    pairs.map(async (p) => {
      const [label, dir] = p.split("=") as [string, string];
      const comparison = JSON.parse(await fs.readFile(join(dir, "comparison.json"), "utf-8")) as { metrics: Metric[] };
      const manifest = JSON.parse(await fs.readFile(join(dir, "manifest.json"), "utf-8")) as {
        rubric: Array<{ name: string; scale: [number, number] }>;
      };
      return { label, dir, metrics: comparison.metrics, rubric: manifest.rubric, samples: await loadSamples(dir) };
    }),
  );

  const L: string[] = ["# Judges side by side: old vs new page", ""];
  for (const j of judges) L.push(`- **${j.label}**: \`${j.dir}\` (${j.samples.length} new-page samples, scale ${j.rubric[0]?.scale.join("–")})`);
  L.push("", "## Detected differences (paired 95% CI of new − old excludes 0)", "");
  L.push(`| Metric | ${judges.map((j) => j.label).join(" | ")} |`, `|---|${judges.map(() => "---").join("|")}|`);
  const verdict = (m: Metric | undefined): string =>
    !m ? "-" : m.detected ? `${m.diff_mean! > 0 ? "▲ new higher" : "▼ new lower"} (${m.diff_mean})` : `none (${m.diff_mean})`;
  const metricNames = judges[0]!.metrics.map((m) => m.metric);
  for (const name of metricNames) L.push(`| ${name} | ${judges.map((j) => verdict(j.metrics.find((m) => m.metric === name))).join(" | ")} |`);

  const spreads: Record<string, Record<string, ReturnType<typeof spread>>> = {};
  L.push("", "## Spread on the new page (sd in scale points and as % of the scale width)", "");
  L.push("| Judge | Rubric | samples/persona | between-persona sd | within-persona sd | between % | within % |", "|---|---|---|---|---|---|---|");
  for (const j of judges) {
    spreads[j.label] = {};
    for (const r of j.rubric) {
      const s = spread(j.samples, r.name, r.scale);
      spreads[j.label]![r.name] = s;
      if (r.name === "trust_and_proof" || r.name === "design_quality") {
        L.push(`| ${j.label} | ${r.name} | ${s.samples_per_persona} | ${s.between_sd} | ${s.within_sd} | ${s.between_sd_pct_of_scale}% | ${s.within_sd_pct_of_scale}% |`);
      }
    }
  }

  const intentSwitchers: Record<string, { personas_with_multiple_intents: number; personas: number }> = {};
  L.push("", "## Buying-intent consistency on the new page", "");
  L.push("| Judge | personas with >1 distinct buying_intent | personas |", "|---|---|---|");
  for (const j of judges) {
    const by = new Map<string, Set<string>>();
    for (const s of j.samples) {
      const a = s.feedback?.answers?.buying_intent;
      if (!a) continue;
      if (!by.has(s.persona_slug)) by.set(s.persona_slug, new Set());
      by.get(s.persona_slug)!.add(a);
    }
    const multi = [...by.values()].filter((v) => v.size > 1).length;
    intentSwitchers[j.label] = { personas_with_multiple_intents: multi, personas: by.size };
    L.push(`| ${j.label} | ${multi} | ${by.size} |`);
  }
  L.push("");
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(join(outDir, "judge-panel-summary.md"), L.join("\n"), "utf-8");
  await fs.writeFile(
    join(outDir, "judge-panel-summary.json"),
    JSON.stringify({ judges: judges.map((j) => ({ label: j.label, dir: j.dir, metrics: j.metrics })), spreads, intent_switchers: intentSwitchers }, null, 2),
    "utf-8",
  );
  console.log(`summary: ${join(outDir, "judge-panel-summary.md")}`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.stack ?? e.message : String(e));
  process.exit(1);
});
