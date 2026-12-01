import type { EvaluationTask } from "./types.js";

export interface JsonSchema {
  type: string;
  additionalProperties?: boolean;
  properties?: Record<string, JsonSchema | unknown>;
  required?: string[];
  enum?: readonly string[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  items?: JsonSchema | unknown;
}

/** Landing-page passes start with a free-text `thoughts` field, written before any score. */
export function wantsThoughts(task: EvaluationTask): boolean {
  return task.artifact.kind === "landing_page";
}

export function buildResponseSchema(task: EvaluationTask): JsonSchema {
  const scoreProps: Record<string, JsonSchema> = {};
  for (const r of task.rubric) {
    scoreProps[r.name] = {
      type: "object",
      additionalProperties: false,
      properties: {
        score: { type: "integer", minimum: r.scale[0], maximum: r.scale[1] },
        rationale: { type: "string", minLength: 1 },
      },
      required: ["score", "rationale"],
    };
  }

  const schema: JsonSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      overall_take: { type: "string", minLength: 1 },
      scores: {
        type: "object",
        additionalProperties: false,
        properties: scoreProps,
        required: task.rubric.map((r) => r.name),
      },
      memorable_quote: { type: "string" },
      confidence: { type: "string", enum: ["low", "medium", "high"] },
    },
    required: ["overall_take", "scores", "memorable_quote", "confidence"],
  };
  if (wantsThoughts(task)) {
    schema.properties = { thoughts: { type: "string", minLength: 1 }, ...schema.properties };
    schema.required = ["thoughts", ...schema.required!];
  }

  if (task.extra_questions.length > 0) {
    const answerProps: Record<string, JsonSchema> = {};
    for (const q of task.extra_questions) {
      answerProps[q.id] = q.options
        ? { type: "string", enum: q.options }
        : { type: "string", minLength: 1 };
    }
    (schema.properties as Record<string, JsonSchema>).answers = {
      type: "object",
      additionalProperties: false,
      properties: answerProps,
      required: task.extra_questions.map((q) => q.id),
    };
    schema.required!.push("answers");
  }

  return schema;
}

export interface ParsedFeedback {
  /** Notes written before the scores (landing pages). Stored, not rendered. */
  thoughts?: string;
  overall_take: string;
  scores: Record<string, { score: number; rationale: string; _clamped_from?: number }>;
  memorable_quote: string;
  confidence: "low" | "medium" | "high";
  answers?: Record<string, string>;
}

export function parseFeedback(raw: string, task: EvaluationTask): ParsedFeedback {
  const text = stripFences(raw);

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error(`response is not valid JSON: ${(e as Error).message}`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error(`response is not a JSON object (got ${Array.isArray(data) ? "array" : typeof data})`);
  }

  const obj = data as Record<string, unknown>;
  const requiredTop = ["overall_take", "scores", "memorable_quote", "confidence"];
  const missing = requiredTop.filter((k) => !(k in obj));
  if (missing.length > 0) throw new Error(`response missing required keys: ${JSON.stringify(missing.sort())}`);
  // `thoughts` is optional here: a missing one is not worth a repair round.
  if ("thoughts" in obj && typeof obj.thoughts !== "string") throw new Error("thoughts must be a string");

  const scores = obj.scores;
  if (typeof scores !== "object" || scores === null || Array.isArray(scores)) {
    throw new Error("'scores' must be an object");
  }
  const scoresObj = scores as Record<string, unknown>;
  const expected = task.rubric.map((r) => r.name);
  const missingScores = expected.filter((n) => !(n in scoresObj));
  if (missingScores.length > 0) {
    throw new Error(`scores missing rubric items: ${JSON.stringify(missingScores.sort())}`);
  }

  for (const r of task.rubric) {
    const entry = scoresObj[r.name];
    if (typeof entry !== "object" || entry === null) {
      throw new Error(`scores.${r.name} must be an object`);
    }
    const e = entry as Record<string, unknown>;
    if (!("score" in e) || !("rationale" in e)) {
      throw new Error(`scores.${r.name} must have 'score' and 'rationale'`);
    }
    let s = e.score;
    if (typeof s !== "number" || !Number.isInteger(s)) {
      if (typeof s === "number" && Number.isFinite(s) && Math.floor(s) === s) {
        e.score = Math.trunc(s);
        s = e.score;
      } else {
        throw new Error(`scores.${r.name}.score must be integer, got ${JSON.stringify(s)}`);
      }
    }
    const numS = s as number;
    if (numS < r.scale[0] || numS > r.scale[1]) {
      e._clamped_from = numS;
      e.score = Math.max(r.scale[0], Math.min(r.scale[1], numS));
    }
  }

  if (!["low", "medium", "high"].includes(obj.confidence as string)) {
    throw new Error(`confidence must be low|medium|high, got ${JSON.stringify(obj.confidence)}`);
  }

  if (task.extra_questions.length > 0) {
    const answers = obj.answers;
    if (typeof answers !== "object" || answers === null) {
      throw new Error("'answers' must be an object when extra_questions are present");
    }
    const ans = answers as Record<string, unknown>;
    const missingAns = task.extra_questions.map((q) => q.id).filter((id) => !(id in ans));
    if (missingAns.length > 0) {
      throw new Error(`answers missing keys: ${JSON.stringify(missingAns.sort())}`);
    }
    for (const q of task.extra_questions) {
      if (!q.options) continue;
      const matched = matchOption(ans[q.id], q.options);
      if (matched === null) {
        throw new Error(
          `answers.${q.id} must be one of ${JSON.stringify(q.options)}, got ${JSON.stringify(ans[q.id])}`,
        );
      }
      ans[q.id] = matched;
    }
  }

  return obj as unknown as ParsedFeedback;
}

function normalizeOption(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Map a forced-choice answer onto its canonical option (tolerates case, quotes, trailing punctuation). */
export function matchOption(value: unknown, options: readonly string[]): string | null {
  if (typeof value !== "string") return null;
  const v = normalizeOption(value);
  return options.find((o) => normalizeOption(o) === v) ?? null;
}

export function stripFences(raw: string): string {
  let text = raw.trim();
  if (text.startsWith("```")) {
    const firstNewline = text.indexOf("\n");
    if (firstNewline !== -1) text = text.slice(firstNewline + 1);
    if (text.endsWith("```")) text = text.slice(0, -3);
    text = text.trim();
  }
  return text;
}

// ---------------------------------------------------------------------------
// Landing page, pass 1 ("glance"): five seconds looking at the fold.
// ---------------------------------------------------------------------------

export interface GlanceFeedback {
  /** Notes written before the answers. Stored, not rendered. */
  thoughts?: string;
  what_is_it: string;
  for_whom: string;
  first_click: string;
  gut_trust: number;
  gut_reaction: string;
  /** Bounce proxy: after five seconds, would they scroll (true) or leave (false)? */
  would_scroll: boolean;
  _gut_trust_clamped_from?: number;
  /** Recall fields, present when the task defines artifact.glance_facts. */
  price_seen?: string;
  trial_seen?: string;
  platforms_seen?: string[];
  account_required_seen?: boolean | "not seen";
}

const GLANCE_FACT_KEYS = ["price_seen", "trial_seen", "platforms_seen", "account_required_seen"] as const;

export const GUT_TRUST_SCALE: readonly [number, number] = [1, 100];

export function buildGlanceSchema(withFacts = false): JsonSchema {
  const schema: JsonSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      thoughts: { type: "string", minLength: 1 },
      what_is_it: { type: "string", minLength: 1 },
      for_whom: { type: "string", minLength: 1 },
      first_click: { type: "string", minLength: 1 },
      gut_trust: { type: "integer", minimum: GUT_TRUST_SCALE[0], maximum: GUT_TRUST_SCALE[1] },
      gut_reaction: { type: "string", minLength: 1 },
      would_scroll: { type: "boolean" },
    },
    required: ["thoughts", "what_is_it", "for_whom", "first_click", "gut_trust", "gut_reaction", "would_scroll"],
  };
  if (withFacts) {
    Object.assign(schema.properties!, {
      price_seen: { type: "string", minLength: 1 },
      trial_seen: { type: "string", minLength: 1 },
      platforms_seen: { type: "array", items: { type: "string" } },
      // Structured-output providers handle a string enum more reliably than a boolean|string union.
      account_required_seen: { type: "string", enum: ["true", "false", "not seen"] },
    });
    schema.required!.push(...GLANCE_FACT_KEYS);
  }
  return schema;
}

function parseBool(v: unknown, field: string): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const t = v.trim().toLowerCase();
    if (t === "true" || t === "yes") return true;
    if (t === "false" || t === "no") return false;
  }
  throw new Error(`${field} must be true or false, got ${JSON.stringify(v)}`);
}

function parseAccountSeen(v: unknown): boolean | "not seen" {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const t = v.trim().toLowerCase();
    if (t === "true" || t === "yes") return true;
    if (t === "false" || t === "no") return false;
    if (t === "not seen" || t === "not_seen" || t === "unknown") return "not seen";
  }
  throw new Error(`account_required_seen must be true, false or "not seen", got ${JSON.stringify(v)}`);
}

export function parseGlance(raw: string, withFacts = false): GlanceFeedback {
  let data: unknown;
  try {
    data = JSON.parse(stripFences(raw));
  } catch (e) {
    throw new Error(`response is not valid JSON: ${(e as Error).message}`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error("response is not a JSON object");
  }
  const obj = data as Record<string, unknown>;
  for (const k of ["what_is_it", "for_whom", "first_click", "gut_reaction"] as const) {
    if (typeof obj[k] !== "string" || (obj[k] as string).trim() === "") {
      throw new Error(`${k} must be a non-empty string`);
    }
  }
  const trust = obj.gut_trust;
  if (typeof trust !== "number" || !Number.isFinite(trust)) {
    throw new Error(`gut_trust must be an integer, got ${JSON.stringify(trust)}`);
  }
  const out: GlanceFeedback = {
    ...(typeof obj.thoughts === "string" ? { thoughts: obj.thoughts } : {}),
    what_is_it: obj.what_is_it as string,
    for_whom: obj.for_whom as string,
    first_click: obj.first_click as string,
    gut_trust: Math.round(trust),
    gut_reaction: obj.gut_reaction as string,
    would_scroll: parseBool(obj.would_scroll, "would_scroll"),
  };
  const [lo, hi] = GUT_TRUST_SCALE;
  if (out.gut_trust < lo || out.gut_trust > hi) {
    out._gut_trust_clamped_from = out.gut_trust;
    out.gut_trust = Math.max(lo, Math.min(hi, out.gut_trust));
  }
  if (withFacts) {
    for (const k of ["price_seen", "trial_seen"] as const) {
      if (typeof obj[k] !== "string" || (obj[k] as string).trim() === "") throw new Error(`${k} must be a non-empty string`);
      out[k] = obj[k] as string;
    }
    const platforms = obj.platforms_seen;
    if (!Array.isArray(platforms) || !platforms.every((p) => typeof p === "string")) {
      throw new Error("platforms_seen must be an array of strings");
    }
    out.platforms_seen = platforms as string[];
    out.account_required_seen = parseAccountSeen(obj.account_required_seen);
  }
  return out;
}

const REFUSAL_MARKERS = [
  "as an ai",
  "as a language model",
  "i cannot roleplay",
  "i can't roleplay",
  "i'm not able to",
  "i am not able to",
  "i won't be able to roleplay",
  "i will not impersonate",
  "i cannot impersonate",
  "i can't impersonate",
];

export function looksLikeRefusal(raw: string): boolean {
  const head = raw.trim().toLowerCase().slice(0, 600);
  if (head.trimStart().startsWith("{")) return false;
  return REFUSAL_MARKERS.some((m) => head.includes(m));
}
