#!/usr/bin/env bun
/**
 * Between-subjects comparison of two landing_page runs (same personas, one
 * page version each, runner.repeats samples per persona).
 *
 *   compare-landing-runs.ts <oldRunDir> <newRunDir> <oldCaptureDir> <newCaptureDir> [--themes <themes.json>]
 *
 * --themes: JSON array of {"theme": "...", "pattern": "<regex>", "flags": "i"}
 * used to group the free-text answers (first match wins, unmatched → "Other").
 * Without it a small generic landing-page theme list is used.
 *
 * Writes <newRunDir>/comparison.md and <newRunDir>/comparison.json.
 * A difference counts as detected only when the paired 95% CI of the
 * per-persona difference (new − old, each persona's mean over its samples)
 * excludes zero.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { aggregateRecall, formatCI, type MeanCI } from "../packages/core/src/landingMetrics.ts";
import { decileBins } from "../packages/core/src/aggregate.ts";
import { pairedCompare, type PairedRow } from "../packages/core/src/landingCritic.ts";
import type { GlanceFeedback } from "../packages/core/src/responseSchema.ts";
import type { ExtraQuestion, GlanceFacts, RubricItem } from "../packages/core/src/types.ts";
import { outlineChangelog } from "./outline-diff.ts";

interface Sample {
  persona_slug: string;
  persona_name: string;
  sample?: number;
  glance?: Partial<GlanceFeedback>;
  feedback?: { scores?: Record<string, { score?: number }>; answers?: Record<string, string> };
  usage?: { cost?: number } | null;
}

interface Run {
  dir: string;
  title: string | null;
  samples: Sample[];
  failures: number;
  rubric: RubricItem[];
  questions: ExtraQuestion[];
  facts: GlanceFacts | null;
  cost: number;
}

async function loadRun(dir: string): Promise<Run> {
  const manifest = JSON.parse(await fs.readFile(join(dir, "manifest.json"), "utf-8")) as Record<string, unknown>;
  const files = (await fs.readdir(join(dir, "personas"))).filter((f) => f.endsWith(".json")).sort();
  const samples: Sample[] = [];
  let failures = 0;
  let cost = 0;
  for (const f of files) {
    const d = JSON.parse(await fs.readFile(join(dir, "personas", f), "utf-8")) as Sample;
    cost += typeof d.usage?.cost === "number" ? d.usage.cost : 0;
    if (f.endsWith(".error.json")) failures++;
    else samples.push(d);
  }
  return {
    dir,
    title: typeof manifest.artifact_title === "string" && manifest.artifact_title ? manifest.artifact_title : null,
    samples,
    failures,
    rubric: manifest.rubric as RubricItem[],
    questions: manifest.extra_questions as ExtraQuestion[],
    facts: (manifest.glance_facts as GlanceFacts | null) ?? null,
    cost,
  };
}

type Metric = (s: Sample) => number | null;

type Row = PairedRow;

const compare = (name: string, oldRun: Run, newRun: Run, metric: Metric): Row => pairedCompare(name, oldRun.samples, newRun.samples, metric);

const round = (x: number): number => Math.round(x * 1000) / 1000;
const ci = (c: MeanCI | null): string => (c ? `${c.mean} [${formatCI(c, String, ", ")}]` : "-");
const pct = (x: number): string => `${(x * 100).toFixed(0)}%`;

function tally(values: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([, a], [, b]) => b - a));
}

const normClick = (s: string): string => s.toLowerCase().replace(/["'“”‘’`]/g, "").replace(/\s+/g, " ").replace(/[.!]+$/, "").trim();

type Themes = Array<[string, RegExp]>;

/** Generic rule-based themes for the free-text answers; first match wins. Override with --themes. */
const DEFAULT_THEMES: Themes = [
  ["Show it working (demo, video, screenshots, examples)", /video|gif|demo|recording|screenshot|diagram|example|snippet/i],
  ["Trust and proof (source, reviews, who is behind it, security)", /source|github|audit|review|testimonial|case stud|security|privacy|who is behind|company/i],
  ["Pricing and plans", /pric|cost|free tier|trial|\bplan|subscription|lifetime|invoic/i],
  ["Clarity (what it is, who it is for)", /unclear|confus|jargon|explain|what it does|who it is for|headline/i],
  ["Layout and clutter", /clutter|busy|layout|hero|cta|too much|breathe/i],
  ["Name and brand", /\bname\b|brand|wordmark/i],
];

/** Loads a --themes file. The g and y flags are dropped: they make repeated RegExp.test calls stateful. */
export async function loadThemes(path: string): Promise<Themes> {
  const raw = JSON.parse(await fs.readFile(path, "utf-8")) as unknown;
  if (!Array.isArray(raw)) throw new Error(`${path}: expected a JSON array of {theme, pattern, flags?}`);
  return raw.map((t: { theme?: unknown; pattern?: unknown; flags?: unknown }, i): [string, RegExp] => {
    if (typeof t.theme !== "string" || typeof t.pattern !== "string") throw new Error(`${path}[${i}]: needs string "theme" and "pattern"`);
    return [t.theme, new RegExp(t.pattern, typeof t.flags === "string" ? t.flags.replace(/[gy]/g, "") : "i")];
  });
}

/** Page title for the report: the run's artifact_title, else the capture outline's document title. */
function pageTitle(run: Run, outline: string): string {
  return run.title ?? outline.match(/^- \*\*Document title\*\*: (.+)$/m)?.[1]?.trim() ?? "Landing page";
}

function cluster(items: Array<{ who: string; text: string }>, themes: Themes): Array<{ theme: string; items: Array<{ who: string; text: string }> }> {
  const groups = new Map<string, Array<{ who: string; text: string }>>();
  for (const it of items) {
    const theme = themes.find(([, re]) => re.test(it.text))?.[0] ?? "Other";
    if (!groups.has(theme)) groups.set(theme, []);
    groups.get(theme)!.push(it);
  }
  return [...groups].map(([theme, list]) => ({ theme, items: list })).sort((a, b) => b.items.length - a.items.length);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const ti = args.indexOf("--themes");
  const themesPath = ti >= 0 ? args[ti + 1] : undefined;
  if (ti >= 0) args.splice(ti, 2);
  const [oldDir, newDir, oldCap, newCap] = args;
  if (!oldDir || !newDir || !oldCap || !newCap || args.length !== 4 || (ti >= 0 && !themesPath)) {
    console.error("usage: compare-landing-runs.ts <oldRunDir> <newRunDir> <oldCaptureDir> <newCaptureDir> [--themes <themes.json>]");
    process.exit(2);
  }
  const themes = themesPath ? await loadThemes(themesPath) : DEFAULT_THEMES;
  const themesSource = themesPath ? `theme file \`${themesPath}\`` : "the default theme list in compare-landing-runs.ts";
  const oldRun = await loadRun(oldDir);
  const newRun = await loadRun(newDir);
  const intentQ = newRun.questions.find((q) => q.id === "buying_intent");
  const intentOptions = intentQ?.options ?? [];

  const rubricRows = newRun.rubric.map((r) => compare(r.name, oldRun, newRun, (s) => s.feedback?.scores?.[r.name]?.score ?? null));
  const glanceRows = [
    compare("gut_trust (1-100)", oldRun, newRun, (s) => (typeof s.glance?.gut_trust === "number" ? s.glance.gut_trust : null)),
    compare("would_scroll rate", oldRun, newRun, (s) => (typeof s.glance?.would_scroll === "boolean" ? Number(s.glance.would_scroll) : null)),
  ];
  const intent = (s: Sample): string | null => s.feedback?.answers?.buying_intent ?? null;
  const intentRows = [
    compare("share 'would pay'", oldRun, newRun, (s) => (intent(s) === null ? null : Number(intent(s) === "would pay"))),
    compare("share 'install the free version'", oldRun, newRun, (s) =>
      intent(s) === null ? null : Number(intent(s) === "install the free version"),
    ),
    compare("share install or pay", oldRun, newRun, (s) =>
      intent(s) === null ? null : Number(intent(s) === "would pay" || intent(s) === "install the free version"),
    ),
  ];

  const summarize = (run: Run) => {
    const glances = run.samples.flatMap((s) => (s.glance ? [s.glance] : []));
    const intents = run.samples.flatMap((s) => {
      const v = intent(s);
      return v !== null ? [v] : [];
    });
    const intentTally: Record<string, number> = Object.fromEntries(intentOptions.map((o) => [o, intents.filter((x) => x === o).length]));
    const trustValues: Record<string, number> = {};
    for (const g of glances) if (typeof g.gut_trust === "number") trustValues[String(g.gut_trust)] = (trustValues[String(g.gut_trust)] ?? 0) + 1;
    const trust: Record<string, number> = Object.fromEntries(decileBins(trustValues).map((b) => [b.label, b.count]));
    return {
      run_dir: run.dir,
      n_samples: run.samples.length,
      n_failures: run.failures,
      n_personas: new Set(run.samples.map((s) => s.persona_slug)).size,
      cost_usd: round(run.cost),
      glance_facts: run.facts,
      recall: run.facts ? aggregateRecall(run.facts, glances) : null,
      first_click: tally(glances.map((g) => normClick(g.first_click ?? ""))),
      gut_trust_histogram: trust,
      scroll_rate: glances.length ? round(glances.filter((g) => g.would_scroll === true).length / glances.length) : null,
      buying_intent: intentTally,
      share_would_pay: intents.length ? round((intentTally["would pay"] ?? 0) / intents.length) : null,
      share_install_free: intents.length ? round((intentTally["install the free version"] ?? 0) / intents.length) : null,
    };
  };
  const perVersion = { old: summarize(oldRun), new: summarize(newRun) };

  const who = (s: Sample): string => `${s.persona_name}${s.sample ? ` (s${s.sample})` : ""}`;
  const stopped = cluster(newRun.samples.map((s) => ({ who: who(s), text: s.feedback?.answers?.what_stopped_you ?? "" })), themes);
  const changes = cluster(newRun.samples.map((s) => ({ who: who(s), text: s.feedback?.answers?.one_change ?? "" })), themes);
  const newOutline = await fs.readFile(join(newCap, "outline.md"), "utf-8");
  const changelog = outlineChangelog(await fs.readFile(join(oldCap, "outline.md"), "utf-8"), newOutline);

  // ---------------- markdown ----------------
  const L: string[] = [];
  const nOld = oldRun.samples.length;
  const nNew = newRun.samples.length;
  L.push(`# ${pageTitle(newRun, newOutline)}: old vs new page (between-subjects)`, "");
  L.push(
    `Each of the ${perVersion.new.n_personas} personas saw one version per session and was never told another existed. ` +
      `Old: ${nOld} samples (${oldRun.failures} failures). New: ${nNew} samples (${newRun.failures} failures). ` +
      `Means and 95% CIs are over per-persona means (t, df = personas − 1). The difference column is paired: each persona's new mean minus its old mean. ` +
      `A difference is **detected** only if that paired CI excludes zero; otherwise it reads "no detectable difference at n=${Math.min(nOld, nNew)}".`,
    "",
  );
  L.push(`- Old run: \`${oldRun.dir}\` ($${oldRun.cost.toFixed(4)})`);
  L.push(`- New run: \`${newRun.dir}\` ($${newRun.cost.toFixed(4)})`, "");

  const verdict = (r: Row): string =>
    r.detected ? `**detected** (${r.diff!.mean > 0 ? "new higher" : "new lower"})` : `no detectable difference at n=${Math.min(nOld, nNew)}`;
  const table = (rows: Row[]) => {
    L.push("| Metric | Old mean [95% CI] | New mean [95% CI] | Paired diff new − old [95% CI] | Verdict |");
    L.push("|---|---|---|---|---|");
    for (const r of rows) L.push(`| ${r.metric} | ${ci(r.old)} | ${ci(r.new)} | ${ci(r.diff)} | ${verdict(r)} |`);
    L.push("");
  };
  const sc = newRun.rubric[0]?.scale ?? [1, 10];
  L.push(`## Rubric (${sc[0]}–${sc[1]}, anchored)`, "");
  table(rubricRows);
  const perPersonaN = Math.round(nNew / Math.max(1, perVersion.new.n_personas));
  L.push(`### Per-persona rubric deltas (new − old, mean over ${perPersonaN} samples each)`, "");
  const slugs = Object.keys(rubricRows[0]?.per_persona ?? {}).sort();
  L.push(`| Persona | ${rubricRows.map((r) => r.metric).join(" | ")} |`);
  L.push(`|---|${rubricRows.map(() => "---").join("|")}|`);
  for (const slug of slugs) {
    L.push(`| ${slug} | ${rubricRows.map((r) => (r.per_persona[slug]?.diff ?? 0).toFixed(1)).join(" | ")} |`);
  }
  L.push("");

  L.push("## First five seconds (fold only)", "");
  table(glanceRows);
  L.push("### Glance recall accuracy per fact", "");
  L.push("| Fact | Old truth | Old accuracy (correct / partial / wrong / not seen) | New truth | New accuracy |");
  L.push("|---|---|---|---|---|");
  const facts = ["price", "trial", "platforms", "account_required"] as const;
  for (const f of facts) {
    const o = perVersion.old.recall?.[f];
    const n = perVersion.new.recall?.[f];
    const fmt = (r: typeof o) => (r ? `${pct(r.accuracy)} (${r.correct}/${r.partial}/${r.wrong}/${r.not_seen})` : "-");
    const truth = (run: Run) => JSON.stringify(run.facts?.[f] ?? null);
    L.push(`| ${f} | ${truth(oldRun)} | ${fmt(o)} | ${truth(newRun)} | ${fmt(n)} |`);
  }
  L.push("");
  L.push("### gut_trust distribution (samples)", "");
  const binLabels = Object.keys(perVersion.new.gut_trust_histogram);
  L.push(`| Version | ${binLabels.join(" | ")} |`, `|---|${binLabels.map(() => "---").join("|")}|`);
  for (const k of ["old", "new"] as const) {
    const h = perVersion[k].gut_trust_histogram;
    L.push(`| ${k} | ${binLabels.map((t) => h[t] ?? 0).join(" | ")} |`);
  }
  L.push("");
  L.push("### First click (samples)", "");
  for (const k of ["old", "new"] as const) {
    const t = perVersion[k].first_click;
    L.push(`- **${k}**: ${Object.entries(t).map(([label, c]) => `"${label}" ${c}`).join(", ")}`);
  }
  L.push("");

  L.push("## Buying intent", "");
  L.push(`| Version | ${intentOptions.join(" | ")} | share would pay | share install free |`);
  L.push(`|---|${intentOptions.map(() => "---").join("|")}|---|---|`);
  for (const k of ["old", "new"] as const) {
    const t = perVersion[k].buying_intent;
    L.push(
      `| ${k} | ${intentOptions.map((o) => t[o] ?? 0).join(" | ")} | ${pct(Number(perVersion[k].share_would_pay))} | ${pct(Number(perVersion[k].share_install_free))} |`,
    );
  }
  L.push("");
  table(intentRows);

  const themed = (title: string, groups: ReturnType<typeof cluster>) => {
    L.push(`## ${title}`, "", `_Grouped by keyword rules from ${themesSource}; verbatim._`, "");
    for (const g of groups) {
      L.push(`### ${g.theme} (${g.items.length})`, "");
      for (const it of g.items) L.push(`- **${it.who}**: ${it.text}`);
      L.push("");
    }
  };
  themed("New page: what stopped you", stopped);
  themed("New page: the one change requested", changes);
  L.push(changelog);

  await fs.writeFile(join(newDir, "comparison.md"), L.join("\n"), "utf-8");

  // ---------------- flat json ----------------
  const flat = [...rubricRows, ...glanceRows, ...intentRows].map((r) => ({
    metric: r.metric,
    old_mean: r.old?.mean ?? null,
    old_ci95_low: r.old?.ci95_low ?? null,
    old_ci95_high: r.old?.ci95_high ?? null,
    new_mean: r.new?.mean ?? null,
    new_ci95_low: r.new?.ci95_low ?? null,
    new_ci95_high: r.new?.ci95_high ?? null,
    diff_mean: r.diff?.mean ?? null,
    diff_ci95_low: r.diff?.ci95_low ?? null,
    diff_ci95_high: r.diff?.ci95_high ?? null,
    n_personas: r.diff?.n ?? 0,
    detected: r.detected,
    per_persona: r.per_persona,
  }));
  const json = {
    old: perVersion.old,
    new: perVersion.new,
    metrics: flat,
    what_stopped_you_new: stopped,
    one_change_new: changes,
    total_cost_usd: round(oldRun.cost + newRun.cost),
  };
  await fs.writeFile(join(newDir, "comparison.json"), JSON.stringify(json, null, 2), "utf-8");
  console.log(`comparison: ${join(newDir, "comparison.md")}`);
  console.log(`metrics: ${join(newDir, "comparison.json")}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.stack ?? e.message : String(e));
    process.exit(1);
  });
}
