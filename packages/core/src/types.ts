import { z } from "zod";

export const ModelHintsSchema = z
  .object({
    model: z.string().min(1).nullable().optional(),
    temperature: z.number().min(0).max(2).nullable().optional(),
    max_tokens: z.number().int().positive().nullable().optional(),
  })
  .strict();
export type ModelHints = z.infer<typeof ModelHintsSchema>;

const slugSchema = z
  .string()
  .min(1)
  .regex(/^[a-z0-9-]+$/, "slug must be lowercase kebab-case alnum");

export const ProvenanceEntrySchema = z
  .object({
    /** Body section the claim sits in, e.g. "work" or "tools". */
    section: z.string().min(1).optional(),
    claim: z.string().min(1),
    /** Source file (and optional line or anchor), e.g. "voc-mining.md:L120". */
    source: z.string().min(1),
    /** Exact excerpt from the source that supports the claim. */
    excerpt: z.string().min(1),
  })
  .strict();
export type ProvenanceEntry = z.infer<typeof ProvenanceEntrySchema>;

export const PersonaFrontmatterSchema = z
  .object({
    name: z.string().min(1),
    slug: slugSchema,
    category: z.string().min(1),
    secondary_categories: z.array(z.string()).default([]),
    tags: z.array(z.string()).default([]),
    affiliations: z.array(z.string()).default([]),
    sources_consulted: z.array(z.string()).default([]),
    model_hints: ModelHintsSchema.optional(),
    style_notes: z.string().nullable().optional(),
    expertise_weight: z.number().min(0).max(2).default(1.0),
    confidence: z.enum(["high", "medium", "low"]).default("medium"),
    disclaimers: z.array(z.string()).default([]),
    /** Where each substantive claim in the body came from. Kept for audit; never rendered into any prompt. */
    provenance: z.array(ProvenanceEntrySchema).optional(),
    last_updated: z
      .union([z.string(), z.date()])
      .nullable()
      .optional()
      .transform((v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ?? null)),
  })
  .strict();
export type PersonaFrontmatter = z.infer<typeof PersonaFrontmatterSchema>;

export interface Persona {
  frontmatter: PersonaFrontmatter;
  body: string;
  sourcePath?: string;
}

export const RubricItemSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .regex(/^[A-Za-z0-9_]+$/, "rubric name must be snake_case alnum"),
    description: z.string().min(1),
    scale: z.tuple([z.number().int(), z.number().int()]).default([1, 10]),
    /** Score → what that score looks like, e.g. {"3": "...", "6": "...", "9": "..."}. Rendered into the prompt. */
    anchors: z.record(z.string().regex(/^\d+$/, "anchor keys must be integer scores"), z.string().min(1)).optional(),
  })
  .strict()
  .refine((r) => r.scale[0] < r.scale[1], {
    message: "scale low must be < high",
  })
  .refine(
    (r) => Object.keys(r.anchors ?? {}).every((k) => Number(k) >= r.scale[0] && Number(k) <= r.scale[1]),
    { message: "anchor scores must lie within the rubric scale" },
  );
export type RubricItem = z.infer<typeof RubricItemSchema>;

export const ExtraQuestionSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .regex(/^[A-Za-z0-9_]+$/, "extra_question id must be snake_case alnum"),
    prompt: z.string().min(1),
    /** Forced choice: when present the answer must be exactly one of these strings. */
    options: z.array(z.string().min(1)).min(2).optional(),
  })
  .strict()
  .refine((q) => !q.options || new Set(q.options).size === q.options.length, {
    message: "extra_question options must be unique",
  });
export type ExtraQuestion = z.infer<typeof ExtraQuestionSchema>;

export const PersonaSelectionSchema = z
  .object({
    categories: z.array(z.string()).default([]),
    tags_any: z.array(z.string()).default([]),
    tags_all: z.array(z.string()).default([]),
    include_slugs: z.array(z.string()).default([]),
    exclude_slugs: z.array(z.string()).default([]),
    limit: z.number().int().positive().nullable().optional(),
    shuffle: z.boolean().default(false),
  })
  .strict();
export type PersonaSelection = z.infer<typeof PersonaSelectionSchema>;

export const ReasoningConfigSchema = z
  .object({
    effort: z.enum(["low", "medium", "high"]).nullable().optional(),
    max_tokens: z.number().int().positive().nullable().optional(),
    exclude: z.boolean().nullable().optional(),
    /** false turns reasoning off (OpenRouter `reasoning.enabled`); for models that ignore effort/max_tokens caps. */
    enabled: z.boolean().nullable().optional(),
  })
  .strict();
export type ReasoningConfig = z.infer<typeof ReasoningConfigSchema>;

export const ModelConfigSchema = z
  .object({
    /** openrouter: HTTP API (default). claude-cli: local `claude -p`, billed to the Claude subscription. */
    provider: z.enum(["openrouter", "claude-cli"]).default("openrouter"),
    /** claude-cli only. low and max are deliberately not allowed. */
    effort: z.enum(["medium", "high"]).default("medium"),
    default: z.string().min(1).default("google/gemini-3-flash-preview"),
    temperature: z.number().min(0).max(2).default(0.7),
    max_tokens: z.number().int().positive().default(2000),
    reasoning: ReasoningConfigSchema.nullable().optional(),
    /** OpenRouter provider.order; e.g. to avoid slow structured-output providers. */
    provider_order: z.array(z.string().min(1)).min(1).optional(),
    /** OpenRouter provider.allow_fallbacks. */
    allow_fallbacks: z.boolean().optional(),
    /** json_schema (default, strict schema), json_object (JSON mode, schema only in the prompt) or none. */
    response_format: z.enum(["json_schema", "json_object", "none"]).optional(),
  })
  .strict();
export type ModelConfig = z.infer<typeof ModelConfigSchema>;

export const RunnerConfigSchema = z
  .object({
    concurrency: z.number().int().positive().default(10),
    retry_max_attempts: z.number().int().positive().default(5),
    timeout_seconds: z.number().int().positive().default(120),
    /** Run each persona this many times; every sample is stored and aggregated. */
    repeats: z.number().int().positive().default(1),
  })
  .strict();
export type RunnerConfig = z.infer<typeof RunnerConfigSchema>;

export const ARTIFACT_IMAGE_ROLES = ["fold_desktop", "fold_mobile", "full_desktop", "full_mobile"] as const;
export type ArtifactImageRole = (typeof ARTIFACT_IMAGE_ROLES)[number];

export const ArtifactImageSchema = z
  .object({
    /** Relative to the evaluation file (resolved to absolute by loadTask). */
    path: z.string().min(1),
    role: z.enum(ARTIFACT_IMAGE_ROLES),
  })
  .strict();
export type ArtifactImage = z.infer<typeof ArtifactImageSchema>;

/** Ground truth a visitor should be able to read off the fold; pass-1 recall is scored against it. */
export const GlanceFactsSchema = z
  .object({
    price: z.string().min(1).optional(),
    trial: z.string().min(1).optional(),
    platforms: z.array(z.string().min(1)).min(1).optional(),
    account_required: z.boolean().optional(),
  })
  .strict();
export type GlanceFacts = z.infer<typeof GlanceFactsSchema>;

export const ArtifactConfigSchema = z
  .object({
    /** For kind `landing_page`: the capture dir holding outline.md (or the outline file itself). */
    path: z.string().min(1),
    kind: z.string().default("artifact"),
    title: z.string().nullable().optional(),
    url: z.string().url().nullable().optional(),
    images: z.array(ArtifactImageSchema).optional(),
    /** `landing_page` only: facts the glance pass is asked to recall and scored against. */
    glance_facts: GlanceFactsSchema.optional(),
  })
  .strict()
  .superRefine((a, ctx) => {
    if (a.kind !== "landing_page") return;
    const roles = new Set((a.images ?? []).map((i) => i.role));
    for (const required of ["fold_desktop", "full_desktop"] as const) {
      if (!roles.has(required)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `landing_page artifact needs an image with role ${required}`,
        });
      }
    }
  });
export type ArtifactConfig = z.infer<typeof ArtifactConfigSchema>;

export const OutputConfigSchema = z
  .object({
    dir: z.string().default("./runs"),
    keep_raw_responses: z.boolean().default(true),
    synthesis: z.boolean().default(false),
    synthesis_model: z.string().nullable().optional(),
  })
  .strict();
export type OutputConfig = z.infer<typeof OutputConfigSchema>;

/**
 * Experiment modes.
 * - cold_viewer: would a stranger understand the artifact and stop for it. No rubric, neutral persona prompt,
 *   incremental reveal, categorical questions. See coldViewer.ts.
 * - informed_critic: expert critique with a rubric (the original behaviour).
 */
export const TASK_MODES = ["cold_viewer", "informed_critic"] as const;
export type TaskMode = (typeof TASK_MODES)[number];

/** Marketing artifact kinds. A task with one of these kinds must state its mode. */
export const MARKETING_KINDS = ["sponsored_post", "ad_script", "hook", "landing_first_screen"] as const;

export function marketingKindNeedsModeMessage(kind: string): string {
  return (
    `artifact.kind "${kind}" is a marketing artifact, so the task must set a mode: ` +
    `"mode: cold_viewer" (would a stranger understand it and stop; no rubric, incremental reveal) or ` +
    `"mode: informed_critic" (expert critique with a rubric).`
  );
}

export const EvaluationTaskSchema = z
  .object({
    /** Only informed_critic uses this schema; cold_viewer tasks parse with ColdViewerTaskSchema. */
    mode: z.literal("informed_critic").optional(),
    name: z
      .string()
      .min(1)
      .regex(/^[^/\\\s\t\n]+$/, "name must be filesystem-safe"),
    description: z.string().nullable().optional(),
    artifact: ArtifactConfigSchema,
    persona_selection: PersonaSelectionSchema.default({}),
    model: ModelConfigSchema.default({}),
    rubric: z.array(RubricItemSchema).min(1),
    extra_questions: z.array(ExtraQuestionSchema).default([]),
    runner: RunnerConfigSchema.default({}),
    output: OutputConfigSchema.default({}),
  })
  .strict()
  .superRefine((task, ctx) => {
    if (task.mode === undefined && (MARKETING_KINDS as readonly string[]).includes(task.artifact.kind)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["mode"], message: marketingKindNeedsModeMessage(task.artifact.kind) });
    }
    const names = task.rubric.map((r) => r.name);
    if (new Set(names).size !== names.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate rubric names: ${names.join(", ")}` });
    }
    const ids = task.extra_questions.map((q) => q.id);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate extra_question ids: ${ids.join(", ")}` });
    }
  });
export type EvaluationTask = z.infer<typeof EvaluationTaskSchema>;

export interface PersonaResult {
  personaSlug: string;
  /** 1-based sample index (always 1 when runner.repeats is 1). */
  sample?: number;
  success: boolean;
  payload: Record<string, unknown>;
  error?: string | null;
}

export interface PersonaResultPayload {
  persona_slug: string;
  persona_name: string;
  category: string;
  secondary_categories: string[];
  model: string;
  temperature: number;
  started_at: string;
  finished_at?: string;
  feedback?: Record<string, unknown>;
  usage?: Record<string, unknown> | null;
  raw_response?: string;
  error_kind?: string;
  error?: string;
}
