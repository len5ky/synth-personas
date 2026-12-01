/**
 * landing-critic: run one landing page past two standard judges, then compare
 * each judge against a previous critic run and tell the iterating agent what
 * moved, what to fix next, and what the personas said.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { formatCI, meanCI, scoreGlanceFacts, type FactName, type MeanCI } from "./landingMetrics.js";
import type { GlanceFeedback } from "./responseSchema.js";
import type { ArtifactImageRole, ExtraQuestion, GlanceFacts, RubricItem } from "./types.js";

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

export interface JudgeSpec {
  id: string;
  model: Record<string, unknown>;
  runner: Record<string, unknown>;
}

/** The standard judges. Every sample is in flight at once (concurrency = personas x repeats). */
export const STANDARD_JUDGES: readonly JudgeSpec[] = [
  {
    id: "flash",
    model: { default: "google/gemini-3.8-flash", temperature: 0.7, max_tokens: 4000 },
    runner: { repeats: 2, concurrency: 20, retry_max_attempts: 6, timeout_seconds: 120 },
  },
  {
    id: "mimo",
    model: {
      default: "xiaomi/mimo-v2.5",
      temperature: 0.7,
      max_tokens: 10000,
      response_format: "json_object",
      provider_order: ["Xiaomi", "StreamLake"],
      allow_fallbacks: false,
      reasoning: { enabled: false },
    },
    runner: { repeats: 4, concurrency: 40, retry_max_attempts: 6, timeout_seconds: 180 },
  },
];

export interface CriticPage {
  captureDir: string;
  url?: string | null;
  title?: string | null;
  facts?: GlanceFacts | null;
}

const CAPTURE_IMAGES: Array<[string, ArtifactImageRole]> = [
  ["fold-1440.png", "fold_desktop"],
  ["fold-390.png", "fold_mobile"],
  ["full-1440.png", "full_desktop"],
  ["full-390.png", "full_mobile"],
];

/**
 * One raw task object per judge: the standard file's rubric, questions and
 * persona selection, plus the page and the judge's model/runner blocks.
 * `files` lists the file names present in the capture dir.
 */
export function buildTasks(
  standard: Record<string, unknown>,
  page: CriticPage,
  files: readonly string[],
  judges: readonly JudgeSpec[] = STANDARD_JUDGES,
): Record<string, Record<string, unknown>> {
  const images = CAPTURE_IMAGES.filter(([f]) => files.includes(f)).map(([f, role]) => ({ path: join(page.captureDir, f), role }));
  const artifact: Record<string, unknown> = { kind: "landing_page", path: page.captureDir, images };
  if (page.title) artifact.title = page.title;
  if (page.url) artifact.url = page.url;
  if (page.facts) artifact.glance_facts = page.facts;
  const out: Record<string, Record<string, unknown>> = {};
  for (const j of judges) {
    out[j.id] = {
      name: `${String(standard.name ?? "landing-critic")}-${j.id}`,
      description: standard.description ?? null,
      artifact,
      persona_selection: standard.persona_selection ?? {},
      model: j.model,
      rubric: standard.rubric,
      extra_questions: standard.extra_questions ?? [],
      runner: j.runner,
      output: { keep_raw_responses: true, synthesis: false },
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Runs and paired comparison
// ---------------------------------------------------------------------------

export interface CriticSample {
  persona_slug: string;
  persona_name?: string;
  sample?: number;
  glance?: Partial<GlanceFeedback>;
  feedback?: {
    overall_take?: string;
    memorable_quote?: string;
    scores?: Record<string, { score?: number; rationale?: string }>;
    answers?: Record<string, string>;
  };
  usage?: { cost?: number } | null;
}

export interface JudgeRun {
  judge: string;
  dir: string;
  samples: CriticSample[];
  failures: number;
  cost: number;
  facts: GlanceFacts | null;
}

/**
 * What one stored sample cost. A success's root usage already merges both
 * passes, and so does a failure written with usage_scope "total" (current
 * runner). Older failure records kept only the failing call at the root and
 * the completed passes (e.g. a paid glance before a failed full pass) under
 * passes.*.usage, so for those the passes are added.
 */
export function sampleCost(d: { usage?: { cost?: number } | null; passes?: unknown; usage_scope?: unknown }, failed: boolean): number {
  const c = (u: unknown): number => {
    const v = (u as { cost?: unknown } | null | undefined)?.cost;
    return typeof v === "number" ? v : 0;
  };
  let total = c(d.usage);
  if (failed && d.usage_scope !== "total" && d.passes && typeof d.passes === "object") {
    for (const p of Object.values(d.passes as Record<string, { usage?: unknown } | null>)) total += c(p?.usage);
  }
  return total;
}

/** Load a run dir's personas/*.json (successes and .error.json failures) and manifest facts. */
export async function loadJudgeRun(judge: string, dir: string): Promise<JudgeRun> {
  const files = (await fs.readdir(join(dir, "personas"))).filter((f) => f.endsWith(".json")).sort();
  const samples: CriticSample[] = [];
  let failures = 0;
  let cost = 0;
  for (const f of files) {
    const d = JSON.parse(await fs.readFile(join(dir, "personas", f), "utf-8")) as CriticSample & { passes?: unknown };
    const failed = f.endsWith(".error.json");
    cost += sampleCost(d, failed);
    if (failed) failures++;
    else samples.push(d);
  }
  let facts: GlanceFacts | null = null;
  try {
    const manifest = JSON.parse(await fs.readFile(join(dir, "manifest.json"), "utf-8")) as { glance_facts?: GlanceFacts | null };
    facts = manifest.glance_facts ?? null;
  } catch {
    // no manifest: no recall rows
  }
  return { judge, dir, samples, failures, cost, facts };
}

export type Metric<S> = (s: S) => number | null;

/** Each persona's mean over its samples. */
export function perPersonaMeans<S extends { persona_slug: string }>(samples: readonly S[], metric: Metric<S>): Map<string, number> {
  const acc = new Map<string, number[]>();
  for (const s of samples) {
    const v = metric(s);
    if (v === null) continue;
    if (!acc.has(s.persona_slug)) acc.set(s.persona_slug, []);
    acc.get(s.persona_slug)!.push(v);
  }
  return new Map([...acc].map(([k, vs]) => [k, vs.reduce((a, b) => a + b, 0) / vs.length]));
}

export interface PairedRow {
  metric: string;
  old: MeanCI | null;
  new: MeanCI | null;
  diff: MeanCI | null;
  /** The paired 95% CI of (new - old) per persona excludes zero. */
  detected: boolean;
  per_persona: Record<string, { old: number; new: number; diff: number }>;
}

const round = (x: number): number => Math.round(x * 1000) / 1000;

/** Paired comparison over personas present in both runs; CIs are over per-persona means. */
export function pairedCompare<S extends { persona_slug: string }>(
  name: string,
  oldSamples: readonly S[],
  newSamples: readonly S[],
  metric: Metric<S>,
  newMetric: Metric<S> = metric,
): PairedRow {
  const o = perPersonaMeans(oldSamples, metric);
  const n = perPersonaMeans(newSamples, newMetric);
  const per: PairedRow["per_persona"] = {};
  for (const [slug, ov] of o) {
    const nv = n.get(slug);
    if (nv !== undefined) per[slug] = { old: round(ov), new: round(nv), diff: round(nv - ov) };
  }
  const diff = meanCI(Object.values(per).map((p) => p.diff));
  return {
    metric: name,
    old: meanCI([...o.values()]),
    new: meanCI([...n.values()]),
    diff,
    detected:
      diff !== null && diff.n > 1 && diff.ci95_low !== null && diff.ci95_high !== null && (diff.ci95_low > 0 || diff.ci95_high < 0),
    per_persona: per,
  };
}

// ---------------------------------------------------------------------------
// Scoreboard
// ---------------------------------------------------------------------------

export type MetricKind = "rubric" | "glance" | "choice" | "recall";

export interface MetricDef {
  id: string;
  kind: MetricKind;
  /** Value for one sample; `facts` are the facts of the run the sample belongs to. */
  value: (s: CriticSample, facts: GlanceFacts | null) => number | null;
}

const FACTS: FactName[] = ["price", "trial", "platforms", "account_required"];

/** Rubric items, gut_trust, would_scroll, every option of every forced-choice question, recall per fact. */
export function criticMetrics(rubric: readonly RubricItem[], questions: readonly ExtraQuestion[], factNames: readonly FactName[] = FACTS): MetricDef[] {
  const defs: MetricDef[] = rubric.map((r) => ({
    id: r.name,
    kind: "rubric" as const,
    value: (s) => (typeof s.feedback?.scores?.[r.name]?.score === "number" ? s.feedback.scores[r.name]!.score! : null),
  }));
  defs.push({ id: "gut_trust", kind: "glance", value: (s) => (typeof s.glance?.gut_trust === "number" ? s.glance.gut_trust : null) });
  defs.push({
    id: "would_scroll rate",
    kind: "glance",
    value: (s) => (typeof s.glance?.would_scroll === "boolean" ? Number(s.glance.would_scroll) : null),
  });
  for (const q of questions) {
    for (const opt of q.options ?? []) {
      defs.push({
        id: `${q.id}: "${opt}"`,
        kind: "choice",
        value: (s) => {
          const a = s.feedback?.answers?.[q.id];
          return typeof a === "string" ? Number(a === opt) : null;
        },
      });
    }
  }
  for (const f of factNames) {
    defs.push({
      id: `recall: ${f}`,
      kind: "recall",
      value: (s, facts) => {
        if (!facts || facts[f] === undefined || !s.glance) return null;
        return scoreGlanceFacts(facts, s.glance)[f]?.score ?? null;
      },
    });
  }
  return defs;
}

export type Verdict = "up" | "down" | "none";

export interface JudgeCell {
  current: MeanCI | null;
  delta?: MeanCI | null;
  verdict?: Verdict;
}

export interface ScoreRow {
  metric: string;
  kind: MetricKind;
  judges: Record<string, JudgeCell>;
  joint?: JointVerdict;
}

export interface JointVerdict {
  kind: "confirmed" | "weak" | "conflict" | "none";
  direction?: "up" | "down";
  /** The judges that detected a change (weak) or all of them (confirmed). */
  judges?: string[];
}

export function verdictOf(row: PairedRow): Verdict {
  if (!row.detected || !row.diff) return "none";
  return row.diff.mean > 0 ? "up" : "down";
}

/**
 * confirmed: every judge detects the same direction; weak: some do; conflict:
 * opposite directions; none. A null verdict means that judge has no previous
 * run to compare with: confirmed and conflict then need judges we don't have,
 * so the result is at most weak.
 */
export function jointVerdict(verdicts: Record<string, Verdict | null>): JointVerdict {
  const complete = Object.values(verdicts).every((v) => v !== null);
  const detected = Object.entries(verdicts).filter(([, v]) => v !== null && v !== "none") as Array<[string, "up" | "down"]>;
  if (detected.length === 0) return { kind: "none" };
  const judges = detected.map(([j]) => j);
  const dirs = new Set(detected.map(([, v]) => v));
  if (dirs.size > 1) return complete ? { kind: "conflict", judges } : { kind: "weak", judges };
  const direction = detected[0]![1];
  if (complete && detected.length === Object.keys(verdicts).length) return { kind: "confirmed", direction, judges };
  return { kind: "weak", direction, judges };
}

export function jointLabel(j: JointVerdict): string {
  if (j.kind === "none") return "none";
  if (j.kind === "conflict") return "conflict";
  if (j.kind === "weak") return `weak (${j.judges!.join(", ")})${j.direction ? ` ${j.direction}` : ""}`;
  return `confirmed ${j.direction}`;
}

/** One row per metric; with `prev` (same judge ids) also a paired delta, a verdict and the joint verdict. */
export function scoreboard(metrics: readonly MetricDef[], runs: readonly JudgeRun[], prev?: readonly JudgeRun[] | null): ScoreRow[] {
  const rows: ScoreRow[] = [];
  for (const m of metrics) {
    const judges: Record<string, JudgeCell> = {};
    const verdicts: Record<string, Verdict | null> = {};
    let any = false;
    for (const run of runs) {
      const cur = (s: CriticSample) => m.value(s, run.facts);
      const current = meanCI([...perPersonaMeans(run.samples, cur).values()]);
      if (current) any = true;
      const cell: JudgeCell = { current };
      const p = prev?.find((r) => r.judge === run.judge);
      if (p) {
        const row = pairedCompare(m.id, p.samples, run.samples, (s) => m.value(s, p.facts), cur);
        cell.delta = row.diff;
        cell.verdict = verdictOf(row);
        verdicts[run.judge] = cell.verdict;
      } else {
        verdicts[run.judge] = null;
      }
      judges[run.judge] = cell;
    }
    if (!any) continue;
    const row: ScoreRow = { metric: m.id, kind: m.kind, judges };
    if (prev) row.joint = jointVerdict(verdicts);
    rows.push(row);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Fix next, voices
// ---------------------------------------------------------------------------

export interface FixNextItem {
  rubric: string;
  /** Mean over judges of each judge's mean, normalized to 0-1 on the rubric scale. */
  normalized: number;
  by_judge: Record<string, number>;
  rationales: Array<{ persona: string; judge: string; score: number; text: string }>;
}

const clip = (s: string, n: number): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`;
};

/** The `count` lowest rubric items, each with up to 3 rationales from its lowest-scoring samples (one per persona). */
export function fixNext(rubric: readonly RubricItem[], runs: readonly JudgeRun[], count = 3): FixNextItem[] {
  const items: FixNextItem[] = [];
  for (const r of rubric) {
    const [lo, hi] = r.scale;
    const norm = (v: number) => (v - lo) / (hi - lo);
    const byJudge: Record<string, number> = {};
    const pool: FixNextItem["rationales"] = [];
    for (const run of runs) {
      const score = (s: CriticSample) => s.feedback?.scores?.[r.name]?.score;
      const means = [...perPersonaMeans(run.samples, (s) => (typeof score(s) === "number" ? score(s)! : null)).values()];
      if (means.length === 0) continue;
      byJudge[run.judge] = round(norm(means.reduce((a, b) => a + b, 0) / means.length));
      for (const s of run.samples) {
        const sc = score(s);
        const text = s.feedback?.scores?.[r.name]?.rationale;
        if (typeof sc === "number" && typeof text === "string" && text.trim()) {
          pool.push({ persona: s.persona_slug, judge: run.judge, score: sc, text: clip(text, 240) });
        }
      }
    }
    const vals = Object.values(byJudge);
    if (vals.length === 0) continue;
    pool.sort((a, b) => a.score - b.score || a.persona.localeCompare(b.persona));
    const seen = new Set<string>();
    const rationales = pool.filter((p) => (seen.has(p.persona) ? false : (seen.add(p.persona), true))).slice(0, 3);
    items.push({ rubric: r.name, normalized: round(vals.reduce((a, b) => a + b, 0) / vals.length), by_judge: byJudge, rationales });
  }
  return items.sort((a, b) => a.normalized - b.normalized).slice(0, count);
}

export interface Voice {
  persona: string;
  gut_reaction: string | null;
  overall_take: string | null;
  memorable_quote: string | null;
}

/** Earliest sample for a persona (sample 1 when present). */
function firstSample(run: JudgeRun | undefined, slug: string): CriticSample | undefined {
  return run?.samples.filter((s) => s.persona_slug === slug).sort((a, b) => (a.sample ?? 1) - (b.sample ?? 1))[0];
}

/** Per persona: gut_reaction and overall_take from the first judge, memorable_quote from the second. */
export function voices(runs: readonly JudgeRun[], limit = 10): Voice[] {
  const [a, b] = runs;
  const slugs = [...new Set(runs.flatMap((r) => r.samples.map((s) => s.persona_slug)))].sort();
  return slugs.slice(0, limit).map((slug) => {
    const sa = firstSample(a, slug);
    const sb = firstSample(b ?? a, slug);
    return {
      persona: slug,
      gut_reaction: sa?.glance?.gut_reaction ?? null,
      overall_take: sa?.feedback?.overall_take ?? null,
      memorable_quote: sb?.feedback?.memorable_quote ?? null,
    };
  });
}

// ---------------------------------------------------------------------------
// critic.json / critic.md
// ---------------------------------------------------------------------------

export interface CriticMeta {
  title: string | null;
  url: string | null;
  capture_dir: string;
  run_dir: string;
  prev_run_dir: string | null;
  judges: Array<{
    id: string;
    model: string;
    run_dir: string;
    samples_ok: number;
    samples_failed: number;
    /** Includes what failed samples spent on the passes that completed. */
    cost_usd: number;
    wall_s: number;
    retries?: Record<string, number>;
  }>;
  total_wall_s: number;
  /** Judges that ran now but have no run dir under prev_run_dir (filled by buildCritic). */
  prev_missing_judges?: string[];
}

/**
 * Judges whose run produced no successful sample. A critic built without them
 * would silently drop a judge, so the caller must not write one.
 */
export function zeroSuccessJudges(judges: CriticMeta["judges"]): Array<{ id: string; failed: number }> {
  return judges.filter((j) => j.samples_ok === 0).map((j) => ({ id: j.id, failed: j.samples_failed }));
}

export type JudgeOutcome<T> = { id: string; wall_s: number } & ({ ok: true; value: T } | { ok: false; error: string });

/**
 * Run every judge to completion even if another one throws: each job runs
 * (and writes its own outputs) independently, and a rejection is recorded
 * rather than propagated.
 */
export async function settleJudges<T>(jobs: ReadonlyArray<{ id: string; run: () => Promise<T> }>, now: () => number = () => performance.now()): Promise<JudgeOutcome<T>[]> {
  return Promise.all(
    jobs.map(async ({ id, run }): Promise<JudgeOutcome<T>> => {
      const t0 = now();
      try {
        const value = await run();
        return { id, ok: true, value, wall_s: (now() - t0) / 1000 };
      } catch (e) {
        return { id, ok: false, error: (e as Error)?.stack ?? String(e), wall_s: (now() - t0) / 1000 };
      }
    }),
  );
}

export interface Critic {
  meta: CriticMeta;
  scoreboard: ScoreRow[];
  fix_next: FixNextItem[];
  voices: Voice[];
  /** Metrics where the judges' verdicts differ (with a previous run only). */
  disagreements: string[];
}

export function buildCritic(
  meta: CriticMeta,
  rubric: readonly RubricItem[],
  questions: readonly ExtraQuestion[],
  runs: readonly JudgeRun[],
  prev?: readonly JudgeRun[] | null,
): Critic {
  const dead = zeroSuccessJudges(meta.judges);
  if (dead.length > 0) {
    throw new Error(`no successful samples from ${dead.map((d) => `${d.id} (${d.failed} failed)`).join(", ")}; refusing to build a critic`);
  }
  const board = scoreboard(criticMetrics(rubric, questions), runs, prev);
  const disagreements = prev
    ? board
        .filter((r) => new Set(Object.values(r.judges).flatMap((c) => (c.verdict ? [c.verdict] : []))).size > 1)
        .map((r) => r.metric)
    : [];
  const prevMissing = prev ? runs.filter((r) => !prev.some((p) => p.judge === r.judge)).map((r) => r.judge) : [];
  return {
    meta: { ...meta, prev_missing_judges: prevMissing },
    scoreboard: board,
    fix_next: fixNext(rubric, runs),
    voices: voices(runs),
    disagreements,
  };
}

const withCI = (c: MeanCI, f: (x: number) => string): string =>
  c.ci95_low === null ? `${f(c.mean)} [${formatCI(c)}]` : `${f(c.mean)} [${formatCI(c, f, ", ")}]`;
const cell = (c: MeanCI | null | undefined, digits: number): string => (c ? withCI(c, (x) => x.toFixed(digits)) : "-");
const signed = (c: MeanCI | null | undefined, digits: number): string =>
  c ? withCI(c, (x) => (x > 0 ? "+" : "") + x.toFixed(digits)) : "-";
const md = (s: string | null): string => (s ?? "-").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

export function renderCriticMd(c: Critic): string {
  const L: string[] = [];
  const m = c.meta;
  const judgeIds = m.judges.map((j) => j.id);
  const hasPrev = m.prev_run_dir !== null;
  L.push(`# Landing critic: ${m.title ?? m.url ?? m.capture_dir}`, "");
  if (m.url) L.push(`- URL: ${m.url}`);
  L.push(`- Capture: ${m.capture_dir}`, `- Run: ${m.run_dir}`, `- Compared with: ${m.prev_run_dir ?? "baseline (no previous run)"}`);
  if (m.prev_missing_judges?.length) {
    L.push(
      `- **Previous run has no ${m.prev_missing_judges.join(", ")} dir**: no delta for ${m.prev_missing_judges.length > 1 ? "those judges" : "that judge"}, so JOINT is at most "weak".`,
    );
  }
  for (const j of m.judges) {
    const retries = j.retries ? Object.values(j.retries).reduce((a, b) => a + b, 0) : 0;
    L.push(
      `- ${j.id} (${j.model}): ${j.samples_ok}/${j.samples_ok + j.samples_failed} samples succeeded, $${j.cost_usd.toFixed(3)} (including failed samples), ${j.wall_s.toFixed(1)} s wall, ${retries} retries`,
    );
  }
  L.push(`- Total wall time: ${m.total_wall_s.toFixed(1)} s`, "");

  L.push("## Scoreboard", "");
  L.push(
    hasPrev
      ? "Mean [95% CI over persona means]; delta is new minus previous, paired by persona. A verdict needs the delta CI to exclude 0."
      : "Mean [95% CI over persona means].",
    "",
  );
  const head = ["metric", ...judgeIds.flatMap((j) => (hasPrev ? [j, `${j} delta`] : [j]))];
  if (hasPrev) head.push("JOINT");
  L.push(`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`);
  // With a previous run, rows where no judge detected a change are folded into one line (critic.json keeps them).
  const unchanged = (r: ScoreRow) => hasPrev && Object.values(r.judges).every((jc) => (jc.verdict ?? "none") === "none");
  for (const r of c.scoreboard.filter((row) => !unchanged(row))) {
    const digits = r.kind === "rubric" || r.metric === "gut_trust" ? 1 : 2;
    const cells = [r.metric];
    for (const j of judgeIds) {
      const jc = r.judges[j];
      cells.push(cell(jc?.current, digits));
      if (hasPrev) cells.push(jc?.delta ? `${signed(jc.delta, digits)} ${jc.verdict ?? "none"}` : "-");
    }
    if (hasPrev) cells.push(r.joint ? jointLabel(r.joint) : "none");
    L.push(`| ${cells.map((x) => md(x)).join(" | ")} |`);
  }
  const hidden = c.scoreboard.filter(unchanged).map((r) => r.metric);
  if (hidden.length > 0) L.push("", `${hidden.length} other metrics unchanged: ${hidden.join(", ")}`);
  L.push("");

  L.push("## Fix next", "");
  for (const f of c.fix_next) {
    const per = Object.entries(f.by_judge).map(([j, v]) => `${j} ${v.toFixed(2)}`).join(", ");
    L.push(`### ${f.rubric} (normalized ${f.normalized.toFixed(2)}; ${per})`, "");
    for (const q of f.rationales) L.push(`- **${q.persona}** (${q.judge}, ${q.score}): "${q.text}"`);
    L.push("");
  }

  L.push("## Persona voices", "");
  L.push("gut reaction | overall take | memorable quote", "");
  for (const v of c.voices) L.push(`- **${v.persona}**: ${md(v.gut_reaction)} | ${md(v.overall_take)} | ${md(v.memorable_quote)}`);
  L.push("");

  if (hasPrev) {
    L.push("## Judge disagreements", "");
    if (c.disagreements.length === 0) L.push("None: every judge reached the same verdict on every metric.");
    else for (const d of c.disagreements) L.push(`- ${d}`);
    L.push("");
  }
  return L.join("\n");
}
