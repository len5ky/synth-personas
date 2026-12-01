import type { ExtraQuestion, GlanceFacts, RubricItem } from "./types.js";
import type { GlanceFeedback } from "./responseSchema.js";
import { aggregateRecall, formatCI, meanCI, type FactName, type FactRecall, type MeanCI } from "./landingMetrics.js";

export interface RubricStats {
  n: number;
  mean: number;
  median: number;
  min: number;
  max: number;
  std: number;
  histogram: Record<string, number>;
}

export interface AggregateResult {
  n_successes: number;
  n_failures: number;
  rubric_overall: Record<string, RubricStats | null>;
  rubric_by_category: Record<string, Record<string, RubricStats | null>>;
  confidence_distribution: Record<string, number>;
  quotes: Array<{
    persona_slug: string | null;
    persona_name: string | null;
    category: string;
    quote: string;
    take: string;
    score_avg: number | null;
  }>;
  refusals: Array<{
    persona_slug: string | null;
    persona_name: string | null;
    category: string | null;
    error_kind: string | null;
  }>;
  /** Forced-choice questions: option → count, in option order (options nobody picked show 0). */
  option_tallies: Record<string, Record<string, number>>;
  /** Free-text extra answers, per question. */
  free_answers: Record<string, Array<{ persona_name: string | null; answer: string }>>;
  /** Landing-page pass 1; null for single-pass kinds. */
  glance: GlanceAggregate | null;
  /**
   * Per rubric: each persona's mean over its samples, then a t-based 95% CI
   * across personas. within_persona_sd is the pooled sd between repeats.
   */
  rubric_ci: Record<string, (MeanCI & { n_samples: number; within_persona_sd: number | null }) | null>;
  usage_totals: { prompt_tokens: number; completion_tokens: number; cost: number };
}

export interface GlanceAggregate {
  n: number;
  gut_trust: RubricStats | null;
  /** Share of glances that said they'd scroll on (1 - bounce proxy); null if the field wasn't asked. */
  scroll_rate: number | null;
  /** Recall accuracy per fact, when the task defines glance_facts. */
  recall: Partial<Record<FactName, FactRecall>> | null;
  /** Normalized first-click label → count, most common first. */
  first_click: Record<string, number>;
  understanding: Array<{
    persona_name: string | null;
    what_is_it: string;
    for_whom: string;
    first_click: string;
    gut_trust: number;
    gut_reaction: string;
  }>;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function mean(values: number[]): number {
  let s = 0;
  for (const v of values) s += v;
  return s / values.length;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const m = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[m - 1]! + sorted[m]!) / 2 : sorted[m]!;
}

function std(values: number[]): number {
  if (values.length === 0) return 0;
  const mu = mean(values);
  let s = 0;
  for (const v of values) s += (v - mu) ** 2;
  return Math.sqrt(s / values.length);
}

function stats(values: number[]): RubricStats | null {
  if (values.length === 0) return null;
  const hist: Record<string, number> = {};
  for (const v of values) {
    const k = String(Math.trunc(v));
    hist[k] = (hist[k] ?? 0) + 1;
  }
  return {
    n: values.length,
    mean: round3(mean(values)),
    median: median(values),
    min: Math.min(...values),
    max: Math.max(...values),
    std: round3(std(values)),
    histogram: Object.fromEntries(
      Object.entries(hist).sort(([a], [b]) => Number(a) - Number(b)),
    ),
  };
}

/** Ten decile bins (1-10, 11-20, ... 91-100) over a 1-100 value histogram. */
export function decileBins(hist: Record<string, number>): Array<{ label: string; count: number }> {
  const bins = Array.from({ length: 10 }, (_, i) => ({ label: `${i * 10 + 1}-${i * 10 + 10}`, count: 0 }));
  for (const [k, c] of Object.entries(hist)) {
    const v = Number(k);
    if (!Number.isFinite(v)) continue;
    bins[Math.min(9, Math.max(0, Math.ceil(v / 10) - 1))]!.count += c;
  }
  return bins;
}

export interface SuccessRecord {
  persona_slug?: string;
  persona_name?: string;
  category?: string;
  feedback?: {
    scores?: Record<string, { score?: number }>;
    confidence?: string;
    memorable_quote?: string;
    overall_take?: string;
    answers?: Record<string, unknown>;
  };
  glance?: Partial<GlanceFeedback>;
  sample?: number;
  usage?: UsageRecord | null;
}

export interface UsageRecord {
  prompt_tokens?: number;
  completion_tokens?: number;
  cost?: number;
}

export interface FailureRecord {
  persona_slug?: string;
  persona_name?: string;
  category?: string;
  error_kind?: string;
  usage?: UsageRecord | null;
}

function normalizeClick(s: string): string {
  return s
    .toLowerCase()
    .replace(/["'“”‘’`]/g, "")
    .replace(/\s+/g, " ")
    .replace(/[.!]+$/, "")
    .trim();
}

/** Per-persona means across samples, then a CI across personas (the independent unit). */
function rubricCI(successes: SuccessRecord[], rubricNames: string[]): AggregateResult["rubric_ci"] {
  const out: AggregateResult["rubric_ci"] = {};
  for (const name of rubricNames) {
    const byPersona = new Map<string, number[]>();
    for (const s of successes) {
      const v = s.feedback?.scores?.[name]?.score;
      if (typeof v !== "number") continue;
      const key = s.persona_slug ?? s.persona_name ?? "unknown";
      if (!byPersona.has(key)) byPersona.set(key, []);
      byPersona.get(key)!.push(v);
    }
    const groups = [...byPersona.values()];
    const ci = meanCI(groups.map((g) => g.reduce((a, b) => a + b, 0) / g.length));
    if (!ci) {
      out[name] = null;
      continue;
    }
    let ss = 0;
    let df = 0;
    for (const g of groups) {
      if (g.length < 2) continue;
      const m = g.reduce((a, b) => a + b, 0) / g.length;
      ss += g.reduce((a, v) => a + (v - m) ** 2, 0);
      df += g.length - 1;
    }
    out[name] = {
      ...ci,
      n_samples: groups.reduce((a, g) => a + g.length, 0),
      within_persona_sd: df > 0 ? round3(Math.sqrt(ss / df)) : null,
    };
  }
  return out;
}

function aggregateGlance(successes: SuccessRecord[], facts: GlanceFacts | null): GlanceAggregate | null {
  const withGlance = successes.filter((s) => s.glance);
  if (withGlance.length === 0) return null;
  const trust: number[] = [];
  const clicks: Record<string, number> = {};
  const understanding: GlanceAggregate["understanding"] = [];
  for (const s of withGlance) {
    const g = s.glance!;
    if (typeof g.gut_trust === "number") trust.push(g.gut_trust);
    const click = normalizeClick(g.first_click ?? "");
    if (click) clicks[click] = (clicks[click] ?? 0) + 1;
    understanding.push({
      persona_name: s.persona_name ?? s.persona_slug ?? null,
      what_is_it: g.what_is_it ?? "",
      for_whom: g.for_whom ?? "",
      first_click: g.first_click ?? "",
      gut_trust: g.gut_trust ?? 0,
      gut_reaction: g.gut_reaction ?? "",
    });
  }
  const scrolls = withGlance.flatMap((s) => (typeof s.glance!.would_scroll === "boolean" ? [s.glance!.would_scroll] : []));
  return {
    n: withGlance.length,
    gut_trust: stats(trust),
    scroll_rate: scrolls.length ? round3(scrolls.filter(Boolean).length / scrolls.length) : null,
    recall: facts ? aggregateRecall(facts, withGlance.map((s) => s.glance!)) : null,
    first_click: Object.fromEntries(Object.entries(clicks).sort(([, a], [, b]) => b - a)),
    understanding,
  };
}

export function aggregate(
  successes: SuccessRecord[],
  failures: FailureRecord[],
  rubricNames: string[],
  extraQuestions: ExtraQuestion[] = [],
  glanceFacts: GlanceFacts | null = null,
): AggregateResult {
  const byRubric: Record<string, number[]> = {};
  const byRubricCat: Record<string, Record<string, number[]>> = {};
  for (const n of rubricNames) {
    byRubric[n] = [];
    byRubricCat[n] = {};
  }

  const confDist: Record<string, number> = {};
  const quotes: AggregateResult["quotes"] = [];

  for (const s of successes) {
    const fb = s.feedback ?? {};
    const category = s.category ?? "unknown";
    const scoreAvgs: number[] = [];
    const scores = fb.scores ?? {};
    for (const name of rubricNames) {
      const entry = scores[name];
      if (entry && typeof entry.score === "number") {
        byRubric[name]!.push(entry.score);
        (byRubricCat[name]![category] ??= []).push(entry.score);
        scoreAvgs.push(entry.score);
      }
    }
    const conf = fb.confidence ?? "unknown";
    confDist[conf] = (confDist[conf] ?? 0) + 1;
    quotes.push({
      persona_slug: s.persona_slug ?? null,
      persona_name: s.persona_name ?? null,
      category,
      quote: fb.memorable_quote ?? "",
      take: fb.overall_take ?? "",
      score_avg:
        scoreAvgs.length > 0
          ? Math.round((scoreAvgs.reduce((a, b) => a + b, 0) / scoreAvgs.length) * 100) / 100
          : null,
    });
  }

  const rubricOverall: Record<string, RubricStats | null> = {};
  const rubricByCategory: Record<string, Record<string, RubricStats | null>> = {};
  for (const name of rubricNames) {
    rubricOverall[name] = stats(byRubric[name]!);
    rubricByCategory[name] = {};
    for (const [cat, vals] of Object.entries(byRubricCat[name]!)) {
      rubricByCategory[name]![cat] = stats(vals);
    }
  }

  const optionTallies: AggregateResult["option_tallies"] = {};
  const freeAnswers: AggregateResult["free_answers"] = {};
  for (const q of extraQuestions) {
    if (q.options) optionTallies[q.id] = Object.fromEntries(q.options.map((o) => [o, 0]));
    else freeAnswers[q.id] = [];
  }
  for (const s of successes) {
    const answers = s.feedback?.answers ?? {};
    for (const q of extraQuestions) {
      const a = answers[q.id];
      if (typeof a !== "string") continue;
      if (q.options) {
        const tally = optionTallies[q.id]!;
        tally[a] = (tally[a] ?? 0) + 1;
      } else {
        freeAnswers[q.id]!.push({ persona_name: s.persona_name ?? s.persona_slug ?? null, answer: a });
      }
    }
  }

  const usageTotals = { prompt_tokens: 0, completion_tokens: 0, cost: 0 };
  for (const r of [...successes, ...failures]) {
    const u = r.usage;
    if (!u) continue;
    usageTotals.prompt_tokens += typeof u.prompt_tokens === "number" ? u.prompt_tokens : 0;
    usageTotals.completion_tokens += typeof u.completion_tokens === "number" ? u.completion_tokens : 0;
    usageTotals.cost += typeof u.cost === "number" ? u.cost : 0;
  }
  usageTotals.cost = Math.round(usageTotals.cost * 1e6) / 1e6;

  return {
    n_successes: successes.length,
    n_failures: failures.length,
    rubric_overall: rubricOverall,
    rubric_by_category: rubricByCategory,
    confidence_distribution: confDist,
    quotes,
    refusals: failures.map((f) => ({
      persona_slug: f.persona_slug ?? null,
      persona_name: f.persona_name ?? null,
      category: f.category ?? null,
      error_kind: f.error_kind ?? null,
    })),
    option_tallies: optionTallies,
    free_answers: freeAnswers,
    glance: aggregateGlance(successes, glanceFacts),
    rubric_ci: rubricCI(successes, rubricNames),
    usage_totals: usageTotals,
  };
}

/** Make a string safe for a markdown table cell. */
function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
}

function sparkline(hist: Record<string, number>, scale: [number, number]): string {
  const blocks = "▁▂▃▄▅▆▇█";
  const [lo, hi] = scale;
  const counts: number[] = [];
  const span = hi - lo + 1;
  if (span > 20) {
    // Wide scales (e.g. 1-100): ten equal buckets.
    for (let b = 0; b < 10; b++) counts.push(0);
    for (const [k, c] of Object.entries(hist)) {
      const b = Math.min(9, Math.max(0, Math.floor(((Number(k) - lo) / span) * 10)));
      counts[b] = (counts[b] ?? 0) + c;
    }
  } else {
    for (let i = lo; i <= hi; i++) counts.push(hist[String(i)] ?? 0);
  }
  if (counts.length === 0) return "";
  const mx = Math.max(...counts) || 1;
  return counts
    .map((c) =>
      c === 0 ? "·" : blocks[Math.min(blocks.length - 1, Math.floor((c / mx) * (blocks.length - 1)))],
    )
    .join("");
}

export function renderReport(args: {
  taskName: string;
  artifactTitle?: string | null;
  aggregate: AggregateResult;
  rubric: RubricItem[];
  synthesis?: Record<string, unknown> | null;
}): string {
  const { taskName, artifactTitle, aggregate: a, rubric, synthesis } = args;
  const lines: string[] = [];
  const title = artifactTitle ?? taskName;
  lines.push(`# Persona Feedback Report — ${title}`, "");
  lines.push(`- **Task**: \`${taskName}\``);
  lines.push(`- **Personas (success / failure)**: ${a.n_successes} / ${a.n_failures}`);
  const confs = a.confidence_distribution ?? {};
  if (Object.keys(confs).length > 0) {
    lines.push(`- **Confidence distribution**: ${Object.entries(confs).map(([k, v]) => `${k}: ${v}`).join(", ")}`);
  }
  const usage = a.usage_totals;
  if (usage && (usage.cost > 0 || usage.prompt_tokens > 0)) {
    lines.push(
      `- **Usage**: ${usage.prompt_tokens} prompt + ${usage.completion_tokens} completion tokens, $${usage.cost.toFixed(4)}`,
    );
  }
  lines.push("");

  if (synthesis) {
    lines.push("## TL;DR");
    if (synthesis.tldr) {
      lines.push(String(synthesis.tldr), "");
    }
    if (synthesis.headline_score != null) {
      lines.push(`**Headline score**: ${synthesis.headline_score} / 10`, "");
    }
    for (const [label, key] of [
      ["What excited them", "what_excited_them"],
      ["What they hated", "what_they_hated"],
      ["Biggest unresolved questions", "biggest_unresolved_questions"],
    ] as const) {
      const items = (synthesis as Record<string, unknown>)[key];
      if (Array.isArray(items) && items.length > 0) {
        lines.push(`### ${label}`);
        for (const item of items) lines.push(`- ${item}`);
        lines.push("");
      }
    }
    if (synthesis.consensus_vs_dissent) {
      lines.push("### Consensus vs dissent", String(synthesis.consensus_vs_dissent), "");
    }
    const categorySignal = synthesis.category_signal as Record<string, string> | undefined;
    if (categorySignal && Object.keys(categorySignal).length > 0) {
      lines.push("### By category");
      for (const [cat, msg] of Object.entries(categorySignal)) {
        lines.push(`- **${cat}**: ${msg}`);
      }
      lines.push("");
    }
    if (synthesis.recommended_next_action) {
      lines.push("### Recommended next action", String(synthesis.recommended_next_action), "");
    }
  }

  if (a.glance) {
    const g = a.glance;
    lines.push("## First five seconds (fold only)", "");
    lines.push(`What each persona took away from the above-the-fold screenshot, before scrolling (n = ${g.n}).`, "");
    if (g.gut_trust) {
      const bins = decileBins(g.gut_trust.histogram);
      lines.push(`**Gut trust** (1–100): mean ${g.gut_trust.mean}, median ${g.gut_trust.median}`, "");
      lines.push(`| gut_trust | ${bins.map((b) => b.label).join(" | ")} |`, `|---|${bins.map(() => "---").join("|")}|`);
      lines.push(`| samples | ${bins.map((b) => b.count).join(" | ")} |`, "");
    }
    if (g.scroll_rate !== null) {
      lines.push(`**Would scroll on** (bounce proxy): ${(g.scroll_rate * 100).toFixed(0)}% of glances`, "");
    }
    if (g.recall) {
      lines.push("**Fold recall** (answers scored against artifact.glance_facts)", "");
      lines.push("| fact | n | accuracy | correct | partial | wrong | not seen |", "|---|---|---|---|---|---|---|");
      for (const [fact, r] of Object.entries(g.recall)) {
        lines.push(`| ${fact} | ${r.n} | ${r.accuracy} | ${r.correct} | ${r.partial} | ${r.wrong} | ${r.not_seen} |`);
      }
      lines.push("");
    }
    lines.push("**First click**", "", "| label | n |", "|---|---|");
    for (const [label, n] of Object.entries(g.first_click)) lines.push(`| ${cell(label)} | ${n} |`);
    lines.push("");
    lines.push("**What is it / for whom**", "");
    lines.push("| Persona | What is it | For whom | First click | Trust |", "|---|---|---|---|---|");
    for (const u of g.understanding) {
      lines.push(
        `| ${cell(u.persona_name ?? "")} | ${cell(u.what_is_it)} | ${cell(u.for_whom)} | ${cell(u.first_click)} | ${u.gut_trust} |`,
      );
    }
    lines.push("", "**Gut reactions**", "");
    for (const u of g.understanding) lines.push(`- **${u.persona_name}**: ${u.gut_reaction}`);
    lines.push("");
  }

  lines.push("## Rubric scores (overall)", "");
  lines.push("| Rubric | n | mean | median | min | max | std | distribution |");
  lines.push("|---|---|---|---|---|---|---|---|");
  for (const r of rubric) {
    const s = a.rubric_overall[r.name];
    if (!s) {
      lines.push(`| ${r.name} | 0 | - | - | - | - | - | - |`);
      continue;
    }
    const spark = sparkline(s.histogram, r.scale);
    lines.push(
      `| ${r.name} | ${s.n} | ${s.mean} | ${s.median} | ${s.min} | ${s.max} | ${s.std} | \`${spark}\` |`,
    );
  }
  lines.push("");
  lines.push("_Distribution sparkline reads left→right from the rubric scale minimum to maximum (ten buckets on scales wider than 20)._", "");

  const cis = Object.entries(a.rubric_ci ?? {}).filter(([, c]) => c && c.n_samples > c.n);
  if (cis.length > 0) {
    lines.push("### Across personas (each persona's mean over its samples)", "");
    lines.push("| Rubric | personas | samples | mean | 95% CI | between-persona sd | within-persona sd |");
    lines.push("|---|---|---|---|---|---|---|");
    for (const [name, c] of cis) {
      lines.push(
        `| ${name} | ${c!.n} | ${c!.n_samples} | ${c!.mean} | ${formatCI(c!)} | ${c!.sd ?? "n/a"} | ${c!.within_persona_sd ?? "-"} |`,
      );
    }
    lines.push("");
  }

  if (Object.keys(a.rubric_by_category).length > 0) {
    lines.push("## Rubric scores by category");
    for (const r of rubric) {
      const cats = a.rubric_by_category[r.name] ?? {};
      if (Object.keys(cats).length === 0) continue;
      lines.push(`### ${r.name}`, "");
      lines.push("| Category | n | mean | median | std |");
      lines.push("|---|---|---|---|---|");
      for (const [cat, s] of Object.entries(cats).sort(([a], [b]) => a.localeCompare(b))) {
        if (s) lines.push(`| ${cat} | ${s.n} | ${s.mean} | ${s.median} | ${s.std} |`);
      }
      lines.push("");
    }
  }

  if (a.quotes.length > 0) {
    lines.push("## Voices", "");
    const byCat = new Map<string, AggregateResult["quotes"]>();
    for (const q of a.quotes) {
      if (!byCat.has(q.category)) byCat.set(q.category, []);
      byCat.get(q.category)!.push(q);
    }
    for (const cat of [...byCat.keys()].sort()) {
      lines.push(`### ${cat}`);
      const sorted = [...byCat.get(cat)!].sort(
        (a, b) => (b.score_avg ?? 0) - (a.score_avg ?? 0),
      );
      for (const q of sorted) {
        const avgStr = q.score_avg != null ? ` (avg ${q.score_avg})` : "";
        lines.push(`- **${q.persona_name}**${avgStr}`);
        if (q.quote) lines.push(`  > ${q.quote}`);
        if (q.take) lines.push(`  ${q.take}`);
      }
      lines.push("");
    }
  }

  const tallies = Object.entries(a.option_tallies ?? {});
  if (tallies.length > 0) {
    lines.push("## Forced-choice answers", "");
    for (const [qid, tally] of tallies) {
      lines.push(`### ${qid}`, "", "| answer | n |", "|---|---|");
      for (const [opt, n] of Object.entries(tally)) lines.push(`| ${cell(opt)} | ${n} |`);
      lines.push("");
    }
  }

  const free = Object.entries(a.free_answers ?? {}).filter(([, list]) => list.length > 0);
  if (free.length > 0) {
    lines.push("## Answers", "");
    for (const [qid, list] of free) {
      lines.push(`### ${qid}`, "");
      for (const item of list) lines.push(`- **${item.persona_name}**: ${item.answer}`);
      lines.push("");
    }
  }

  if (a.refusals.length > 0) {
    lines.push("## Failures / refusals", "");
    for (const r of a.refusals) {
      lines.push(`- **${r.persona_name ?? r.persona_slug}** (${r.category}): \`${r.error_kind}\``);
    }
    lines.push("");
  }

  return lines.join("\n");
}
