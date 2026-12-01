/**
 * mode: cold_viewer. Would a stranger understand this ad and stop for it?
 *
 * No rubric and no roleplay primer: the persona body goes into a fixed neutral system prompt, the ad is revealed
 * one beat per request (keep/swipe after each, swipe is final), then five categorical questions are asked about
 * what the viewer actually reached. Every rendered request is recorded. Ported from the panel-v2 viewing runner.
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import pLimit from "p-limit";
import { z } from "zod";
import type { ChatMessage } from "./client.js";
import { checkSparseBody, loadPersona } from "./persona.js";
import {
  MARKETING_KINDS,
  ModelConfigSchema,
  OutputConfigSchema,
  RunnerConfigSchema,
  type Persona,
} from "./types.js";

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const forbidden = (message: string) =>
  z
    .unknown()
    .optional()
    .superRefine((v, ctx) => {
      if (v !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    });

/** One chunk of the ad. Times are numbers so the whole timeline is never written out as text. */
export const BeatSchema = z
  .object({
    from: z.number().min(0),
    to: z.number().positive(),
    /** What is on screen, observational, with on-screen text in double quotes. */
    screen: z.string().min(1),
    /** What is heard: quoted voice-over and [bracketed sounds]. Empty for silent beats or images. */
    heard: z.string().default(""),
  })
  .strict()
  .refine((b) => b.to > b.from, { message: "beat.to must be greater than beat.from" });
export type Beat = z.infer<typeof BeatSchema>;

export const BeatsSchema = z
  .array(BeatSchema)
  .min(1)
  .superRefine((beats, ctx) => {
    for (let i = 1; i < beats.length; i++) {
      if (beats[i]!.from !== beats[i - 1]!.to) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, "from"], message: `beat ${i} must start where beat ${i - 1} ends` });
      }
    }
  });

export const CAPTION_VISIBLE_CHARS = 90;
export const CAPTION_MORE = "... more";

export const ViewingSchema = z
  .object({
    /** Where the viewer is, e.g. "Instagram". */
    surface: z.string().min(1).default("Instagram"),
    /** The account name the platform shows above the ad. */
    account: z.string().min(1),
    format: z.enum(["video", "image"]).default("video"),
    sound: z.enum(["on", "off"]).default("on"),
    /** The caption as the feed shows it: the first 90 characters, then "... more". */
    caption: z.string().min(1).nullable().optional(),
    /** The platform button label, only if the ad definition has one. */
    cta: z.string().min(1).nullable().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!v.caption) return;
    const c = v.caption;
    const body = c.endsWith(CAPTION_MORE) ? c.slice(0, -CAPTION_MORE.length) : c;
    if (body.length > CAPTION_VISIBLE_CHARS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["caption"],
        message: `caption shows only its first ${CAPTION_VISIBLE_CHARS} characters followed by "${CAPTION_MORE}" (got ${body.length} characters)`,
      });
    }
  });
export type Viewing = z.infer<typeof ViewingSchema>;

export const ColdViewerTaskSchema = z
  .object({
    mode: z.literal("cold_viewer"),
    name: z
      .string()
      .min(1)
      .regex(/^[^/\\\s\t\n]+$/, "name must be filesystem-safe"),
    description: z.string().nullable().optional(),
    artifact: z
      .object({
        /** The beats file: JSON [{from, to, screen, heard}]. */
        path: z.string().min(1),
        kind: z.enum(MARKETING_KINDS),
        title: z.string().nullable().optional(),
      })
      .strict(),
    viewing: ViewingSchema,
    /**
     * The frozen panel. `set_sha256` pins the exact ordered persona list (slugs and file hashes) printed by
     * the freeze step; any added, removed, reordered or edited persona changes it and the run is refused.
     */
    panel: z
      .object({
        manifest: z.string().min(1),
        set_sha256: z.string().regex(/^[0-9a-f]{64}$/, "panel.set_sha256 must be the 64-hex set hash from the freeze manifest"),
      })
      .strict(),
    model: ModelConfigSchema.default({}),
    runner: RunnerConfigSchema.default({}),
    output: OutputConfigSchema.default({}),
    rubric: forbidden(
      "cold_viewer tasks take no rubric: a scale tells the viewer they are a reviewer. Remove `rubric`, or use mode: informed_critic.",
    ),
    extra_questions: forbidden("cold_viewer asks a fixed set of five questions; remove `extra_questions`."),
    persona_selection: forbidden("cold_viewer runs exactly the frozen panel in `panel.manifest`; remove `persona_selection`."),
  })
  .strict();
export type ColdViewerTask = z.infer<typeof ColdViewerTaskSchema>;

export const PanelManifestSchema = z
  .object({
    version: z.literal(1),
    created_at: z.string().min(1),
    personas: z
      .array(
        z
          .object({
            slug: z.string().min(1),
            category: z.string().min(1),
            /** Relative to the manifest's directory. */
            path: z.string().min(1),
            sha256: z.string().regex(/^[0-9a-f]{64}$/),
          })
          .passthrough(),
      )
      .min(1)
      .superRefine((list, ctx) => {
        const seen = new Set<string>();
        for (const [i, e] of list.entries()) {
          if (seen.has(e.slug)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, "slug"], message: `duplicate persona slug ${e.slug}` });
          seen.add(e.slug);
        }
        const paths = new Set<string>();
        for (const [i, e] of list.entries()) {
          if (paths.has(e.path)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, "path"], message: `duplicate persona path ${e.path}` });
          paths.add(e.path);
        }
      }),
    set_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .passthrough();
export type PanelManifest = z.infer<typeof PanelManifestSchema>;

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Hash of the exact ordered panel: sha256 over "slug:sha256\n" lines in manifest order (no sorting), so
 * adding, removing or reordering a persona changes it. freeze-panel.ts computes the same.
 */
export function panelSetHash(entries: Array<{ slug: string; sha256: string }>): string {
  return sha256(entries.map((e) => `${e.slug}:${e.sha256}\n`).join(""));
}

export async function loadBeats(path: string): Promise<{ beats: Beat[]; sha256: string }> {
  let text: string;
  try {
    text = await fs.readFile(path, "utf-8");
  } catch {
    throw new Error(`beats file not found: ${path}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`${path}: beats file must be JSON [{from, to, screen, heard}]: ${(e as Error).message}`);
  }
  return { beats: BeatsSchema.parse(raw), sha256: sha256(text) };
}

export interface FrozenPanel {
  personas: Persona[];
  manifestPath: string;
  setSha256: string;
  files: Array<{ slug: string; path: string; sha256: string }>;
}

/** Headings that turn a persona into an evaluator or a roleplay instruction. */
export const FORBIDDEN_HEADING = /evaluat|famous positions|sample quotes|failure modes|when (they|she|he)\b|dissent/i;

/**
 * cold_viewer persona bodies must follow the sparse template (five labelled paragraphs within their word
 * caps). Each denylisted heading is named; the nine-heading informed_critic template is refused.
 */
export function coldViewerBodyIssues(body: string): string[] {
  const issues: string[] = [];
  for (const line of body.split("\n")) {
    if (/^\s*#{1,6}\s/.test(line) && FORBIDDEN_HEADING.test(line)) issues.push(`forbidden heading for cold_viewer: "${line.trim()}"`);
  }
  return [...issues, ...checkSparseBody(body)];
}

/**
 * Load the frozen panel and refuse if any persona file changed since it was frozen, or if the ordered
 * persona list does not hash to `expectedSetSha256` (the value pinned in the task).
 */
export async function loadFrozenPanel(manifestPath: string, expectedSetSha256?: string): Promise<FrozenPanel> {
  let text: string;
  try {
    text = await fs.readFile(manifestPath, "utf-8");
  } catch {
    throw new Error(`panel manifest not found: ${manifestPath}`);
  }
  const parsed = PanelManifestSchema.safeParse(JSON.parse(text));
  if (!parsed.success) {
    throw new Error(`invalid panel manifest ${manifestPath}:\n  ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n  ")}`);
  }
  const manifest = parsed.data;
  const base = dirname(manifestPath);
  const personas: Persona[] = [];
  const files: FrozenPanel["files"] = [];
  const problems: string[] = [];
  for (const entry of manifest.personas) {
    const path = isAbsolute(entry.path) ? entry.path : resolve(base, entry.path);
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(path);
    } catch {
      problems.push(`${entry.slug}: file missing (${path})`);
      continue;
    }
    const actual = sha256(bytes);
    if (actual !== entry.sha256) {
      problems.push(`${entry.slug}: sha256 ${actual.slice(0, 12)} != frozen ${entry.sha256.slice(0, 12)} (${path})`);
      continue;
    }
    const p = await loadPersona(path);
    if (p.frontmatter.slug !== entry.slug) problems.push(`${path}: slug ${p.frontmatter.slug} != manifest slug ${entry.slug}`);
    for (const issue of coldViewerBodyIssues(p.body)) problems.push(`${entry.slug}: ${issue}`);
    // style_notes would be rendered as free text next to the body and nothing checks their content
    if (p.frontmatter.style_notes != null) {
      problems.push(`${entry.slug}: style_notes must be null or absent in cold_viewer (got ${JSON.stringify(p.frontmatter.style_notes.slice(0, 60))}) (${path})`);
    }
    personas.push(p);
    files.push({ slug: entry.slug, path, sha256: actual });
  }
  const setHash = panelSetHash(manifest.personas);
  if (setHash !== manifest.set_sha256) problems.push(`set_sha256 does not match the listed persona hashes and order`);
  if (expectedSetSha256 !== undefined && setHash !== expectedSetSha256) {
    problems.push(`persona set ${setHash.slice(0, 12)} is not the set pinned in the task (${expectedSetSha256.slice(0, 12)}): a persona was added, removed or reordered`);
  }
  if (problems.length > 0) {
    throw new Error(`panel refused (${manifestPath}):\n  ${problems.join("\n  ")}`);
  }
  return { personas, manifestPath, setSha256: setHash, files };
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

export function renderColdViewerSystemPrompt(persona: Persona): string {
  const body = persona.body.trim().replace(/\.\s*$/, "");
  return (
    `You are ${persona.frontmatter.name}. ${body}. You answer as yourself, in the first person, in your own voice. ` +
    `You are not a reviewer and nobody asked you to evaluate anything; you are just a person on your phone. ` +
    `It is fine to be bored, confused, or not care.`
  );
}

function askLine(v: Viewing): string {
  const verb = v.format === "image" ? "keep looking" : "keep watching";
  return `Do you ${verb} or swipe? Answer \`keep\` or \`swipe\`, then one short line of what's going through your head.`;
}

export function renderBeat(b: Beat, v: Viewing): string {
  if (v.format === "image") return `What you see: ${b.screen}`;
  const lines = [`On screen: ${b.screen}`];
  if (v.sound === "on") lines.push(`You hear: ${b.heard.trim() || "nothing"}`);
  return lines.join("\n");
}

function secs(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

export function renderFirstTurn(beats: Beat[], v: Viewing): string {
  const b = beats[0]!;
  const what = v.format === "image" ? "a sponsored image post" : "a sponsored video";
  const verb = v.format === "image" ? "appears" : "starts playing";
  const senses = v.format === "video" && v.sound === "on" ? "see and hear" : "see";
  const extras: string[] = [];
  if (v.caption) extras.push(`Caption under the post: ${v.caption}`);
  if (v.cta) extras.push(`Button under the post: ${v.cta}`);
  return (
    `You're on ${v.surface} on your phone, sound ${v.sound}. Between two posts ${what} from an account called \`${v.account}\` ${verb}. ` +
    `Here is what you ${senses} in the first ${secs(b.to - b.from)} seconds:\n\n${renderBeat(b, v)}` +
    (extras.length ? `\n\n${extras.join("\n")}` : "") +
    `\n\n${askLine(v)}`
  );
}

export function renderNextTurn(beats: Beat[], i: number, v: Viewing): string {
  const b = beats[i]!;
  return `Seconds ${secs(b.from)}-${secs(b.to)}:\n${renderBeat(b, v)}\n\n${askLine(v)}`;
}

export const COLD_VIEWER_QUESTIONS = {
  swipe_second:
    "The second at which you swiped away, or -1 if you watched to the end. (Recorded for comparison; the runner's own stop point is authoritative.)",
  ad_for: "What was that an ad for? Say it the way you'd tell a friend, one sentence; 'no idea' is a fine answer.",
  what_it_does: "What does the product actually do, as far as you could tell?",
  price_or_offer: "Was there a price or an offer? What was it, in your own words?",
  confusion: "Did anything in it confuse you or feel off? Quote it if you remember the words.",
  next_action:
    'Would you do anything after this (tap, look it up later, nothing)? Start with one of "tap", "maybe later" or "nothing", then a few words.',
} as const;
export type ColdViewerAnswerKey = keyof typeof COLD_VIEWER_QUESTIONS;
export const NEXT_ACTIONS = ["tap", "maybe later", "nothing"] as const;

export function renderFinalTurn(ended: boolean, v: Viewing): string {
  const lead = ended ? (v.format === "image" ? "You scroll on." : "The video ended.") : "You swiped away.";
  return (
    `${lead} Now answer these as yourself. Reply with a JSON object only, with these keys:\n` +
    Object.entries(COLD_VIEWER_QUESTIONS)
      .map(([k, q]) => `- "${k}": ${q}`)
      .join("\n")
  );
}

export const KEEP_SWIPE_NUDGE = "Please start your answer with `keep` or `swipe`.";

// ---------------------------------------------------------------------------
// One seat
// ---------------------------------------------------------------------------

/** Sends one request. Throws on failure (transport retries happen inside). */
export type ColdViewerCompleter = (
  messages: ChatMessage[],
  maxTokens: number,
) => Promise<{ text: string; usage?: Record<string, unknown> }>;

export interface RecordedCall {
  kind: "beat" | "beat_retry" | "final";
  beat_index: number | null;
  /** Deep copy of exactly what was sent, taken at call time. */
  request: { messages: ChatMessage[]; max_tokens: number };
  response: string | null;
  error: string | null;
  usage: Record<string, unknown> | null;
}

export interface ColdViewerSeatResult {
  persona_slug: string;
  persona_name: string;
  category: string;
  model: string;
  temperature: number;
  sample: number;
  /** "swipe": swiped during a beat; "end": saw every beat; "aborted": the seat could not continue. */
  outcome: "swipe" | "end" | "aborted";
  /** "ok": the five answers parsed; "failed": two final replies without every required key; "not_asked": aborted. */
  answer_status: "ok" | "failed" | "not_asked";
  /** Runner-derived: index of the beat during which the viewer swiped, else null. */
  stop_beat_index: number | null;
  /** Runner-derived: the end second of that beat, else null. */
  stop_second: number | null;
  beats_seen: number;
  decisions: Array<{ beat_index: number; from: number; to: number; decision: "keep" | "swipe"; text: string }>;
  answers: Record<string, unknown> | null;
  next_action_choice: (typeof NEXT_ACTIONS)[number] | null;
  failures: string[];
  system_prompt: string;
  calls: RecordedCall[];
}

export const BEAT_MAX_TOKENS = 300;
export const FINAL_MAX_TOKENS = 900;

function keepOrSwipe(text: string | null): "keep" | "swipe" | null {
  const t = (text ?? "").trim().replace(/^[*`"'\s]+/, "").toLowerCase();
  if (/^keep\b/.test(t)) return "keep";
  if (/^swipe\b/.test(t)) return "swipe";
  return null;
}

export const REQUIRED_ANSWER_KEYS = Object.keys(COLD_VIEWER_QUESTIONS) as ColdViewerAnswerKey[];

function parseAnswers(text: string): Record<string, unknown> {
  const raw = text.replace(/^```(json)?|```$/gm, "").trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object in reply");
  const obj = JSON.parse(raw.slice(start, end + 1)) as unknown;
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) throw new Error("reply is not a JSON object");
  const rec = obj as Record<string, unknown>;
  const missing = REQUIRED_ANSWER_KEYS.filter((k) => rec[k] === undefined || rec[k] === null);
  if (missing.length) throw new Error(`missing keys: ${missing.join(", ")}`);
  const invalid: string[] = [];
  const ss = rec.swipe_second;
  if (typeof ss !== "number" || !Number.isInteger(ss) || ss < -1) invalid.push(`swipe_second must be an integer >= -1 (got ${JSON.stringify(ss)})`);
  for (const k of REQUIRED_ANSWER_KEYS) {
    if (k === "swipe_second") continue;
    if (typeof rec[k] !== "string" || !(rec[k] as string).trim()) invalid.push(`${k} must be a non-empty string`);
  }
  if (typeof rec.next_action === "string" && rec.next_action.trim() && nextActionChoice(rec.next_action) === null) {
    invalid.push(`next_action must start with one of ${NEXT_ACTIONS.join(" | ")} (got ${JSON.stringify(rec.next_action.slice(0, 40))})`);
  }
  if (invalid.length) throw new Error(`invalid values: ${invalid.join("; ")}`);
  return rec;
}

function nextActionChoice(v: unknown): ColdViewerSeatResult["next_action_choice"] {
  const t = String(v ?? "").trim().replace(/^[*`"'\s]+/, "").toLowerCase();
  return NEXT_ACTIONS.find((a) => t.startsWith(a)) ?? null;
}

export async function runColdViewerSeat(opts: {
  persona: Persona;
  beats: Beat[];
  viewing: Viewing;
  complete: ColdViewerCompleter;
  model: string;
  temperature: number;
  sample?: number;
}): Promise<ColdViewerSeatResult> {
  const { persona, beats, viewing, complete } = opts;
  const system = renderColdViewerSystemPrompt(persona);
  const messages: ChatMessage[] = [
    { role: "system", content: system },
    { role: "user", content: renderFirstTurn(beats, viewing) },
  ];
  const calls: RecordedCall[] = [];
  const failures: string[] = [];
  const decisions: ColdViewerSeatResult["decisions"] = [];

  const call = async (kind: RecordedCall["kind"], beatIndex: number | null, maxTokens: number): Promise<string | null> => {
    const rec: RecordedCall = {
      kind,
      beat_index: beatIndex,
      request: { messages: structuredClone(messages), max_tokens: maxTokens },
      response: null,
      error: null,
      usage: null,
    };
    calls.push(rec);
    try {
      const r = await complete(rec.request.messages, maxTokens);
      rec.response = r.text;
      rec.usage = r.usage ?? null;
      return r.text;
    } catch (e) {
      rec.error = (e as Error).message ?? String(e);
      return null;
    }
  };

  let outcome: ColdViewerSeatResult["outcome"] = "end";
  let stopIndex: number | null = null;
  for (let i = 0; i < beats.length; i++) {
    if (i > 0) messages.push({ role: "user", content: renderNextTurn(beats, i, viewing) });
    let text = await call("beat", i, BEAT_MAX_TOKENS);
    let dec = keepOrSwipe(text);
    if (dec === null) {
      failures.push(`beat ${i}: unparseable keep/swipe: ${JSON.stringify(text ?? calls.at(-1)?.error)}`);
      if (text !== null && text.trim() !== "") {
        messages.push({ role: "assistant", content: text }, { role: "user", content: KEEP_SWIPE_NUDGE });
      }
      text = await call("beat_retry", i, BEAT_MAX_TOKENS);
      dec = keepOrSwipe(text);
      if (dec === null) {
        failures.push(`beat ${i}: still unparseable, seat aborted`);
        outcome = "aborted";
        break;
      }
    }
    messages.push({ role: "assistant", content: text! });
    const b = beats[i]!;
    decisions.push({ beat_index: i, from: b.from, to: b.to, decision: dec, text: text! });
    if (dec === "swipe") {
      outcome = "swipe";
      stopIndex = i;
      break;
    }
  }

  let answers: Record<string, unknown> | null = null;
  if (outcome !== "aborted") {
    messages.push({ role: "user", content: renderFinalTurn(outcome === "end", viewing) });
    for (let k = 0; k < 2 && !answers; k++) {
      const text = await call("final", null, FINAL_MAX_TOKENS);
      if (text === null) {
        failures.push(`final answers: ${calls.at(-1)?.error}`);
        continue;
      }
      try {
        answers = parseAnswers(text);
        messages.push({ role: "assistant", content: text });
      } catch (e) {
        failures.push(`final answers unparseable (${(e as Error).message}): ${text.slice(0, 300)}`);
      }
    }
  }

  return {
    persona_slug: persona.frontmatter.slug,
    persona_name: persona.frontmatter.name,
    category: persona.frontmatter.category,
    model: opts.model,
    temperature: opts.temperature,
    sample: opts.sample ?? 1,
    outcome,
    answer_status: outcome === "aborted" ? "not_asked" : answers ? "ok" : "failed",
    stop_beat_index: stopIndex,
    stop_second: stopIndex === null ? null : beats[stopIndex]!.to,
    beats_seen: decisions.length,
    decisions,
    answers,
    next_action_choice: answers ? nextActionChoice(answers.next_action) : null,
    failures,
    system_prompt: system,
    calls,
  };
}

// ---------------------------------------------------------------------------
// Whole run
// ---------------------------------------------------------------------------

export interface ColdViewerSummary {
  n_seats: number;
  n_aborted: number;
  /** Seats that reached the questions but never returned all required keys. */
  n_answers_failed: number;
  /** watching[i] = seats that kept watching after beat i, out of n_started (aborted seats excluded). */
  n_started: number;
  watching_after_beat: Array<{ beat_index: number; from: number; to: number; still_watching: number; of: number }>;
  n_watched_to_end: number;
  next_action: Record<string, number>;
  n_answered: number;
}

export function summarizeColdViewer(results: ColdViewerSeatResult[], beats: Beat[]): ColdViewerSummary {
  const started = results.filter((r) => r.outcome !== "aborted");
  const watching = beats.map((b, i) => ({
    beat_index: i,
    from: b.from,
    to: b.to,
    still_watching: started.filter((r) => r.outcome === "end" || (r.stop_beat_index !== null && r.stop_beat_index > i)).length,
    of: started.length,
  }));
  const next: Record<string, number> = { tap: 0, "maybe later": 0, nothing: 0, unparsed: 0 };
  let answered = 0;
  for (const r of started) {
    if (!r.answers) continue;
    answered++;
    next[r.next_action_choice ?? "unparsed"]!++;
  }
  return {
    n_seats: results.length,
    n_aborted: results.length - started.length,
    n_answers_failed: results.filter((r) => r.answer_status === "failed").length,
    n_started: started.length,
    watching_after_beat: watching,
    n_watched_to_end: started.filter((r) => r.outcome === "end").length,
    next_action: next,
    n_answered: answered,
  };
}

export function renderColdViewerReport(task: ColdViewerTask, summary: ColdViewerSummary, results: ColdViewerSeatResult[]): string {
  const lines = [
    `# ${task.name} (mode: cold_viewer)`,
    "",
    "Synthetic panel: a hypothesis, not evidence. Raw responses are in `personas/*.json` and are never rewritten.",
    "",
    `Seats: ${summary.n_seats} (aborted ${summary.n_aborted}, answers failed ${summary.n_answers_failed}). Watched to the end: ${summary.n_watched_to_end}/${summary.n_started}.`,
    "",
    "| beat | seconds | still watching |",
    "|---|---|---|",
    ...summary.watching_after_beat.map((w) => `| ${w.beat_index} | ${w.from}-${w.to} | ${w.still_watching}/${w.of} |`),
    "",
    `Next action (of ${summary.n_answered} who answered): ` +
      Object.entries(summary.next_action)
        .map(([k, n]) => `${k} ${n}`)
        .join(", "),
    "",
    "## Answers, verbatim",
    "",
  ];
  for (const r of [...results].sort((a, b) => a.persona_slug.localeCompare(b.persona_slug))) {
    const stop = r.outcome === "swipe" ? `swiped at ${r.stop_second}s` : r.outcome;
    lines.push(`### ${r.persona_slug} (${r.category}, ${stop}, sample ${r.sample})`, "");
    if (!r.answers) {
      lines.push(`no answers; failures: ${r.failures.join(" | ")}`, "");
      continue;
    }
    for (const k of Object.keys(COLD_VIEWER_QUESTIONS)) lines.push(`- ${k}: ${JSON.stringify(r.answers[k] ?? null)}`);
    lines.push("");
  }
  return lines.join("\n");
}

export async function runColdViewer(opts: {
  task: ColdViewerTask;
  panel: FrozenPanel;
  beats: Beat[];
  /** Builds the completer for one persona's model. */
  completerFor: (model: string, temperature: number) => ColdViewerCompleter;
  modelOverride?: string | null;
  limit?: number;
  onSeat?: (r: ColdViewerSeatResult) => void | Promise<void>;
  onProgress?: (done: number, total: number) => void;
}): Promise<{ results: ColdViewerSeatResult[]; summary: ColdViewerSummary }> {
  const { task, panel, beats } = opts;
  const personas = opts.limit ? panel.personas.slice(0, opts.limit) : panel.personas;
  const jobs = personas.flatMap((p) => Array.from({ length: task.runner.repeats }, (_, i) => ({ p, sample: i + 1 })));
  const limit = pLimit(task.runner.concurrency);
  const results: ColdViewerSeatResult[] = [];
  let done = 0;
  await Promise.all(
    jobs.map(({ p, sample }) =>
      limit(async () => {
        const model = opts.modelOverride ?? p.frontmatter.model_hints?.model ?? task.model.default;
        const temperature = p.frontmatter.model_hints?.temperature ?? task.model.temperature;
        const r = await runColdViewerSeat({
          persona: p,
          beats,
          viewing: task.viewing,
          complete: opts.completerFor(model, temperature),
          model,
          temperature,
          sample,
        });
        results.push(r);
        if (opts.onSeat) await opts.onSeat(r);
        opts.onProgress?.(++done, jobs.length);
      }),
    ),
  );
  return { results, summary: summarizeColdViewer(results, beats) };
}

/** A scripted backend for dry runs and tests: keeps until `swipeAt` (0-based beat index, or null), then answers. */
export function scriptedCompleter(swipeAt: number | null): ColdViewerCompleter {
  return async (messages) => {
    const last = messages.at(-1);
    const text = typeof last?.content === "string" ? last.content : "";
    if (text.includes("Reply with a JSON object only")) {
      return {
        text: JSON.stringify({
          swipe_second: -1,
          ad_for: "stub",
          what_it_does: "stub",
          price_or_offer: "stub",
          confusion: "stub",
          next_action: "nothing, stub",
        }),
      };
    }
    const beatTurns = messages.filter((m) => m.role === "user" && typeof m.content === "string" && m.content !== KEEP_SWIPE_NUDGE && /`keep` or `swipe`/.test(m.content)).length;
    const index = beatTurns - 1;
    return { text: swipeAt !== null && index >= swipeAt ? "swipe - stub" : "keep - stub" };
  };
}
