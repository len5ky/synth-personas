import type { GlanceFeedback } from "./responseSchema.js";
import type { GlanceFacts } from "./types.js";

// ---------------------------------------------------------------------------
// Glance recall: did the persona read the facts off the fold?
// ---------------------------------------------------------------------------

export type FactName = "price" | "trial" | "platforms" | "account_required";
export type FactStatus = "correct" | "partial" | "wrong" | "not_seen";

export interface FactScore {
  status: FactStatus;
  /** 1 correct, 0 wrong/not seen, fraction for partially recalled platform lists. */
  score: number;
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, fourteen: 14, thirty: 30,
};

function isNotSeen(s: string | undefined): boolean {
  if (s === undefined) return true;
  const t = s.trim().toLowerCase();
  return t === "" || t === "not seen" || t === "none" || t === "n/a" || t === "unknown";
}

function amounts(s: string): string[] {
  return [...s.replace(/,/g, "").matchAll(/\d+(?:\.\d+)?/g)].map((m) => String(Number(m[0])));
}

function duration(s: string): { n: number; unit: string } | null {
  const m = s.toLowerCase().match(/(\d+|[a-z]+)[\s-]*(day|week|month)/);
  if (!m) return null;
  const n = /^\d+$/.test(m[1]!) ? Number(m[1]) : NUMBER_WORDS[m[1]!];
  return n === undefined ? null : { n, unit: m[2]! };
}

const PLATFORM_ALIASES: Record<string, string> = { visualstudiocode: "vscode", vscodeextension: "vscode", cursoride: "cursor", cursoreditor: "cursor" };

/** Exact match after normalization (plus a few aliases), so "Cursor CLI" does not count as the Cursor editor. */
function platformKey(s: string): string {
  const k = s.toLowerCase().replace(/[^a-z0-9]/g, "");
  return PLATFORM_ALIASES[k] ?? k;
}

export function scoreGlanceFacts(facts: GlanceFacts, g: Partial<GlanceFeedback>): Partial<Record<FactName, FactScore>> {
  const out: Partial<Record<FactName, FactScore>> = {};
  const ok: FactScore = { status: "correct", score: 1 };
  const wrong: FactScore = { status: "wrong", score: 0 };
  const notSeen: FactScore = { status: "not_seen", score: 0 };

  if (facts.price !== undefined) {
    if (isNotSeen(g.price_seen)) out.price = notSeen;
    else {
      const want = amounts(facts.price)[0];
      out.price = want !== undefined && amounts(g.price_seen!).includes(want) ? ok : wrong;
    }
  }
  if (facts.trial !== undefined) {
    if (isNotSeen(g.trial_seen)) out.trial = notSeen;
    else {
      const want = duration(facts.trial);
      const got = duration(g.trial_seen!);
      out.trial = want && got && want.n === got.n && want.unit === got.unit ? ok : wrong;
    }
  }
  if (facts.platforms !== undefined) {
    const seen = (g.platforms_seen ?? []).map(platformKey).filter(Boolean);
    if (seen.length === 0) out.platforms = notSeen;
    else {
      // correct: every expected platform and nothing else; partial: some or all expected plus
      // wrong extras; wrong: none expected. Score = found / (expected + extras).
      const expected = new Set(facts.platforms.map(platformKey));
      const seenSet = new Set(seen);
      const found = [...expected].filter((k) => seenSet.has(k)).length;
      const extras = [...seenSet].filter((k) => !expected.has(k)).length;
      const score = Math.round((found / (expected.size + extras)) * 1000) / 1000;
      const status: FactStatus = found === 0 ? "wrong" : found === expected.size && extras === 0 ? "correct" : "partial";
      out.platforms = { status, score: status === "wrong" ? 0 : score };
    }
  }
  if (facts.account_required !== undefined) {
    const seen = g.account_required_seen;
    if (seen === undefined || seen === "not seen") out.account_required = notSeen;
    else out.account_required = seen === facts.account_required ? ok : wrong;
  }
  return out;
}

export interface FactRecall {
  n: number;
  accuracy: number;
  correct: number;
  partial: number;
  wrong: number;
  not_seen: number;
}

export function aggregateRecall(facts: GlanceFacts, glances: Array<Partial<GlanceFeedback>>): Partial<Record<FactName, FactRecall>> {
  const out: Partial<Record<FactName, FactRecall>> = {};
  for (const g of glances) {
    for (const [name, sc] of Object.entries(scoreGlanceFacts(facts, g)) as Array<[FactName, FactScore]>) {
      const r = (out[name] ??= { n: 0, accuracy: 0, correct: 0, partial: 0, wrong: 0, not_seen: 0 });
      r.n++;
      r.accuracy += sc.score;
      r[sc.status]++;
    }
  }
  for (const r of Object.values(out)) r.accuracy = Math.round((r.accuracy / r.n) * 1000) / 1000;
  return out;
}

// ---------------------------------------------------------------------------
// Confidence intervals across personas.
// ---------------------------------------------------------------------------

/** Two-sided 95% Student t critical values, df 1..30. */
const T95 = [
  12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11,
  2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042,
];

export function t95(df: number): number {
  if (df < 1) return Number.NaN;
  return T95[df - 1] ?? 1.96;
}

export interface MeanCI {
  n: number;
  mean: number;
  /** null when n < 2: there is no spread to estimate. */
  sd: number | null;
  /** null when n < 2: a single persona gives no interval. */
  ci95_low: number | null;
  ci95_high: number | null;
}

const r3 = (n: number): number => Math.round(n * 1000) / 1000;

/** Mean with a t-based 95% CI (sample sd, n-1). With n < 2 the sd and bounds are null. */
export function meanCI(values: number[]): MeanCI | null {
  const n = values.length;
  if (n === 0) return null;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  if (n < 2) return { n, mean: r3(mean), sd: null, ci95_low: null, ci95_high: null };
  const sd = Math.sqrt(values.reduce((a, v) => a + (v - mean) ** 2, 0) / (n - 1));
  const half = t95(n - 1) * (sd / Math.sqrt(n));
  return { n, mean: r3(mean), sd: r3(sd), ci95_low: r3(mean - half), ci95_high: r3(mean + half) };
}

/** "low–high", or "n/a (1 persona)" when the interval is undefined. */
export function formatCI(c: Pick<MeanCI, "n" | "ci95_low" | "ci95_high">, fmt: (x: number) => string = String, sep = "–"): string {
  if (c.ci95_low === null || c.ci95_high === null) return `n/a (${c.n} persona${c.n === 1 ? "" : "s"})`;
  return `${fmt(c.ci95_low)}${sep}${fmt(c.ci95_high)}`;
}
