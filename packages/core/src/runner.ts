import pLimit from "p-limit";
import {
  OpenRouterClient,
  RateLimited,
  ClientError,
  type ChatMessage,
  type OpenRouterClientOptions,
  type ProviderRouting,
  type ResponseFormatMode,
} from "./client.js";
import {
  buildGlanceSchema,
  buildResponseSchema,
  looksLikeRefusal,
  parseFeedback,
  parseGlance,
} from "./responseSchema.js";
import {
  buildGlanceMessages,
  buildLandingFullMessages,
  renderRepairPrompt,
  renderSystemPrompt,
  renderUserPrompt,
} from "./prompts.js";
import type { LoadedArtifact } from "./artifact.js";
import { claudeCliCall, ClaudeCliError, type ClaudeCliOptions } from "./claudeCli.js";
import type { EvaluationTask, Persona, PersonaResult } from "./types.js";

export interface RunEvaluationOptions {
  task: EvaluationTask;
  personas: Persona[];
  artifactContent: string;
  /** Screenshots for `landing_page` (see loadArtifact). Ignored by text kinds. */
  artifactImages?: LoadedArtifact["images"];
  modelOverride?: string | null;
  reasoningOverride?: Record<string, unknown> | null;
  /** Called as each persona finishes. Use this to stream results to disk or DB. */
  onPersonaResult?: (result: PersonaResult) => void | Promise<void>;
  /** Called when overall progress advances (count completed). */
  onProgress?: (completed: number, total: number) => void;
  /** Override the OpenRouter client (test injection). */
  clientOptions?: OpenRouterClientOptions;
  client?: OpenRouterClient;
  /** claude-cli provider: working dir for `claude -p` (screenshots must be under it). Defaults to process.cwd(). */
  cliCwd?: string;
  /** Optional signal to cancel the run early. */
  signal?: AbortSignal;
  /** Backoff bounds for retried calls (test injection). */
  retryPolicy?: RetryPolicy;
}

export interface RunEvaluationOutput {
  successes: PersonaResult[];
  failures: PersonaResult[];
  manifest: Record<string, unknown>;
}

function resolveModel(persona: Persona, task: EvaluationTask, override?: string | null): string {
  if (override) return override;
  if (persona.frontmatter.model_hints?.model) return persona.frontmatter.model_hints.model;
  return task.model.default;
}

function resolveTemperature(persona: Persona, task: EvaluationTask): number {
  if (persona.frontmatter.model_hints?.temperature != null) {
    return persona.frontmatter.model_hints.temperature;
  }
  return task.model.temperature;
}

function resolveMaxTokens(persona: Persona, task: EvaluationTask): number {
  if (persona.frontmatter.model_hints?.max_tokens != null) {
    return persona.frontmatter.model_hints.max_tokens;
  }
  return task.model.max_tokens;
}

async function callWithRetries(
  client: OpenRouterClient,
  args: {
    messages: ChatMessage[];
    model: string;
    temperature: number;
    maxTokens: number;
    responseSchema: unknown;
    reasoning?: Record<string, unknown> | null;
    provider?: ProviderRouting | null;
    responseFormat?: ResponseFormatMode;
  },
  maxAttempts: number,
  signal?: AbortSignal,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
  stats?: RetryStats,
) {
  const attempts = Math.max(1, maxAttempts);
  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted) throw new ClientError("aborted");
    try {
      return await client.chat({
        messages: args.messages,
        model: args.model,
        temperature: args.temperature,
        maxTokens: args.maxTokens,
        responseSchema: args.responseSchema,
        reasoning: args.reasoning ?? null,
        ...(args.provider ? { provider: args.provider } : {}),
        ...(args.responseFormat ? { responseFormat: args.responseFormat } : {}),
      });
    } catch (e) {
      // Client errors (bad request, real 402s) and programming errors are not retried.
      if (e instanceof ClientError || e instanceof TypeError || attempt >= attempts) throw e;
      if (stats) {
        const key = e instanceof RateLimited ? (e.kind === "in_flight_402" ? "in_flight_402" : "rate_limited_429") : "other";
        stats[key]++;
      }
      await (policy.sleep ?? sleep)(retryDelayMs(attempt, e, policy));
    }
  }
}

/**
 * Wait before retry number `attempt`: randomized exponential backoff, raised to
 * Retry-After when the server sent one, never above the ceiling. The two are
 * not added: the wait is max(backoff, min(retryAfter, ceiling)).
 */
export function retryDelayMs(attempt: number, err: unknown, policy: RetryPolicy): number {
  const jitter = 1 + (policy.random ?? Math.random)();
  const backoff = Math.min(policy.maxTimeoutMs, Math.round(policy.minTimeoutMs * 2 ** (attempt - 1) * jitter));
  const ra = err instanceof RateLimited && err.retryAfter != null && err.retryAfter > 0 ? err.retryAfter * 1000 : 0;
  return Math.max(backoff, Math.min(ra, policy.maxTimeoutMs));
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface RetryPolicy {
  minTimeoutMs: number;
  maxTimeoutMs: number;
  /** Test injection: replaces the timer between attempts. */
  sleep?: (ms: number) => Promise<void>;
  /** Test injection: jitter source in [0, 1). */
  random?: () => number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = { minTimeoutMs: 2000, maxTimeoutMs: 60_000 };

/** Retries taken during a run, by cause. */
export interface RetryStats {
  rate_limited_429: number;
  in_flight_402: number;
  other: number;
}

export type Usage = Record<string, unknown>;

export function mergeUsage(a: Usage | undefined, b: Usage | undefined): Usage | undefined {
  if (!a) return b;
  if (!b) return a;
  const merged: Usage = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const v1 = a[k];
    const v2 = b[k];
    if (typeof v1 === "number" && typeof v2 === "number") merged[k] = v1 + v2;
    else merged[k] = v2 !== undefined ? v2 : v1;
  }
  return merged;
}

export interface CallArgs {
  model: string;
  temperature: number;
  maxTokens: number;
  reasoning: Record<string, unknown> | null;
  provider?: ProviderRouting | null;
  responseFormat?: ResponseFormatMode;
  maxAttempts: number;
  signal?: AbortSignal;
  retryPolicy: RetryPolicy;
  retryStats: RetryStats;
}

/** Which upstream served an OpenRouter call, and why it stopped. */
export interface Served {
  provider?: string;
  finish_reason?: string;
}

type StructuredOutcome<T> =
  | { ok: true; value: T; raw: string; usage: Usage | undefined; wallMs: number; served?: Served }
  | { ok: false; errorKind: string; error: string; raw?: string; usage?: Usage | undefined; wallMs?: number };

/** Where calls go: the OpenRouter HTTP API, or the local Claude Code CLI. */
export type JudgeBackend =
  | { kind: "openrouter"; client: OpenRouterClient }
  | { kind: "claude-cli"; options: ClaudeCliOptions; imagePaths: ReadonlyMap<string, string> };

export type Completer = (
  messages: ChatMessage[],
  maxAttempts: number,
) => Promise<{ text: string; usage: Usage | undefined; served?: Served }>;

export function makeCompleter(backend: JudgeBackend, responseSchema: unknown, args: CallArgs): Completer {
  if (backend.kind === "claude-cli") {
    const options = { ...backend.options, model: args.model };
    return async (messages) => {
      const r = await claudeCliCall(options, messages, responseSchema, backend.imagePaths);
      return { text: r.text, usage: r.usage };
    };
  }
  return async (messages, maxAttempts) => {
    const resp = await callWithRetries(
      backend.client,
      {
        messages,
        model: args.model,
        temperature: args.temperature,
        maxTokens: args.maxTokens,
        responseSchema,
        reasoning: args.reasoning,
        provider: args.provider ?? null,
        responseFormat: args.responseFormat,
      },
      maxAttempts,
      args.signal,
      args.retryPolicy,
      args.retryStats,
    );
    const served: Served = {};
    if (typeof resp.provider === "string") served.provider = resp.provider;
    const fr = resp.choices?.[0] as { finish_reason?: unknown } | undefined;
    if (typeof fr?.finish_reason === "string") served.finish_reason = fr.finish_reason;
    return { text: OpenRouterClient.extractText(resp), usage: resp.usage as Usage | undefined, served };
  };
}

function classifyError(e: unknown): { errorKind: string; error: string } {
  const err = e as Error;
  if (err instanceof ClaudeCliError) return { errorKind: "cli_error", error: err.message };
  // Model returned no content (e.g. reasoning used the whole max_tokens budget).
  if (/^no (content|choices|message)/.test(err.message ?? "")) return { errorKind: "empty_content", error: err.message };
  const isClient =
    err instanceof ClientError ||
    err.name === "ClientError" ||
    err.name === "AbortError" ||
    (e as { originalError?: Error }).originalError?.name === "ClientError";
  return { errorKind: isClient ? "client_error" : "retry_exhausted", error: err.message ?? String(e) };
}

/**
 * One structured call: request, refusal check, parse, and a single repair
 * round if the first response doesn't parse.
 */
async function structuredCall<T>(
  backend: JudgeBackend,
  persona: Persona,
  messages: ChatMessage[],
  responseSchema: unknown,
  parse: (raw: string) => T,
  args: CallArgs,
): Promise<StructuredOutcome<T>> {
  const complete = makeCompleter(backend, responseSchema, args);
  const t0 = Date.now();
  let first;
  try {
    first = await complete(messages, args.maxAttempts);
  } catch (e) {
    return { ok: false, ...classifyError(e), wallMs: Date.now() - t0 };
  }

  const rawText = first.text;
  const usage = first.usage;
  if (looksLikeRefusal(rawText)) {
    return { ok: false, errorKind: "refusal", error: "refusal", raw: rawText, usage, wallMs: Date.now() - t0 };
  }

  try {
    return { ok: true, value: parse(rawText), raw: rawText, usage, wallMs: Date.now() - t0, served: first.served };
  } catch (e) {
    const errMsg = (e as Error).message;
    const repairMessages: ChatMessage[] = [
      ...messages,
      { role: "assistant", content: rawText },
      { role: "user", content: renderRepairPrompt(persona, rawText, errMsg) },
    ];
    try {
      const repair = await complete(repairMessages, 2);
      const value = parse(repair.text);
      return {
        ok: true,
        value,
        raw: `${rawText}\n---REPAIRED---\n${repair.text}`,
        usage: mergeUsage(usage, repair.usage),
        wallMs: Date.now() - t0,
        served: repair.served,
      };
    } catch (repairE) {
      return {
        ok: false,
        errorKind: "unparseable",
        error: `${errMsg}; repair failed: ${(repairE as Error).message}`,
        raw: rawText,
        usage,
        wallMs: Date.now() - t0,
      };
    }
  }
}

export function resolveReasoning(
  task: Pick<EvaluationTask, "model">,
  reasoningOverride: Record<string, unknown> | undefined | null,
): Record<string, unknown> | null {
  if (reasoningOverride !== undefined && reasoningOverride !== null) return reasoningOverride;
  if (!task.model.reasoning) return null;
  const r = task.model.reasoning;
  const compact: Record<string, unknown> = {};
  if (r.effort != null) compact.effort = r.effort;
  if (r.max_tokens != null) compact.max_tokens = r.max_tokens;
  if (r.exclude != null) compact.exclude = r.exclude;
  if (r.enabled != null) compact.enabled = r.enabled;
  return Object.keys(compact).length ? compact : null;
}

export function resolveProvider(task: Pick<EvaluationTask, "model">): ProviderRouting | null {
  const routing: ProviderRouting = {};
  if (task.model.provider_order) routing.order = task.model.provider_order;
  if (task.model.allow_fallbacks != null) routing.allow_fallbacks = task.model.allow_fallbacks;
  return Object.keys(routing).length ? routing : null;
}

function failure(
  persona: Persona,
  meta: Record<string, unknown>,
  outcome: Extract<StructuredOutcome<unknown>, { ok: false }>,
  extra: Record<string, unknown> = {},
): PersonaResult {
  const payload: Record<string, unknown> = { ...meta, ...extra, error_kind: outcome.errorKind };
  if (outcome.errorKind === "refusal") {
    payload.raw_response = outcome.raw;
  } else {
    payload.error = outcome.error;
    if (outcome.raw !== undefined) payload.raw_response = outcome.raw;
  }
  // Top-level usage is everything this sample spent (every completed pass plus the failing call),
  // so aggregate totals include it. usage_scope marks that, so readers don't add passes.* again.
  if (outcome.usage !== undefined) payload.usage = outcome.usage;
  payload.usage_scope = "total";
  return {
    personaSlug: persona.frontmatter.slug,
    sample: typeof meta.sample === "number" ? meta.sample : undefined,
    success: false,
    payload,
    error: outcome.error,
  };
}

async function runOne(
  backend: JudgeBackend,
  persona: Persona,
  task: EvaluationTask,
  artifact: LoadedArtifact,
  responseSchema: unknown,
  modelOverride: string | undefined | null,
  reasoningOverride: Record<string, unknown> | undefined | null,
  sample: number,
  signal: AbortSignal | undefined,
  retry: { policy: RetryPolicy; stats: RetryStats },
): Promise<PersonaResult> {
  const started = new Date().toISOString();
  const model = resolveModel(persona, task, modelOverride);
  const temperature = resolveTemperature(persona, task);
  const args: CallArgs = {
    model,
    temperature,
    maxTokens: resolveMaxTokens(persona, task),
    reasoning: resolveReasoning(task, reasoningOverride),
    provider: resolveProvider(task),
    responseFormat: task.model.response_format,
    maxAttempts: task.runner.retry_max_attempts,
    signal,
    retryPolicy: retry.policy,
    retryStats: retry.stats,
  };

  const meta = {
    persona_slug: persona.frontmatter.slug,
    persona_name: persona.frontmatter.name,
    category: persona.frontmatter.category,
    secondary_categories: persona.frontmatter.secondary_categories,
    model,
    temperature,
    sample,
    started_at: started,
  };
  const parse = (raw: string) => parseFeedback(raw, task);

  if (task.artifact.kind === "landing_page") {
    return runLandingPage(backend, persona, task, artifact, responseSchema, args, meta);
  }

  const messages: ChatMessage[] = [
    { role: "system", content: renderSystemPrompt(persona, { kind: task.artifact.kind, title: task.artifact.title ?? null }) },
    { role: "user", content: renderUserPrompt(persona, task, artifact.content) },
  ];
  const out = await structuredCall(backend, persona, messages, responseSchema, parse, args);
  if (!out.ok) return failure(persona, meta, out);

  const ok: Record<string, unknown> = {
    ...meta,
    finished_at: new Date().toISOString(),
    feedback: out.value,
    usage: out.usage,
    wall_ms: out.wallMs,
  };
  if (out.served) ok.served = out.served;
  if (task.output.keep_raw_responses) ok.raw_response = out.raw;
  return { personaSlug: persona.frontmatter.slug, sample: meta.sample as number, success: true, payload: ok };
}

/** Two passes: a five-second glance at the fold, then the full page with the glance quoted back. */
async function runLandingPage(
  backend: JudgeBackend,
  persona: Persona,
  task: EvaluationTask,
  artifact: LoadedArtifact,
  responseSchema: unknown,
  args: CallArgs,
  meta: Record<string, unknown>,
): Promise<PersonaResult> {
  const keepRaw = task.output.keep_raw_responses;
  const glanceMessages = buildGlanceMessages(persona, task, artifact);
  const withFacts = Boolean(task.artifact.glance_facts);
  const glance = await structuredCall(
    backend,
    persona,
    glanceMessages,
    buildGlanceSchema(withFacts),
    (raw) => parseGlance(raw, withFacts),
    args,
  );
  if (!glance.ok) return failure(persona, meta, glance, { failed_pass: "glance" });

  const glancePass: Record<string, unknown> = { parsed: glance.value, usage: glance.usage, wall_ms: glance.wallMs };
  if (glance.served) glancePass.served = glance.served;
  if (keepRaw) glancePass.raw_response = glance.raw;

  const fullMessages = buildLandingFullMessages(persona, task, artifact, glance.value);
  const full = await structuredCall(backend, persona, fullMessages, responseSchema, (raw) => parseFeedback(raw, task), args);
  if (!full.ok) {
    const total = { ...full, usage: mergeUsage(glance.usage, full.usage) };
    return failure(persona, meta, total, { failed_pass: "full", glance: glance.value, passes: { glance: glancePass } });
  }

  const fullPass: Record<string, unknown> = { usage: full.usage, wall_ms: full.wallMs };
  if (full.served) fullPass.served = full.served;
  if (keepRaw) fullPass.raw_response = full.raw;
  const ok: Record<string, unknown> = {
    ...meta,
    finished_at: new Date().toISOString(),
    glance: glance.value,
    feedback: full.value,
    usage: mergeUsage(glance.usage, full.usage),
    wall_ms: glance.wallMs + full.wallMs,
    passes: { glance: glancePass, full: fullPass },
  };
  if (keepRaw) ok.raw_response = full.raw;
  return { personaSlug: persona.frontmatter.slug, sample: meta.sample as number, success: true, payload: ok };
}

export async function runEvaluation(opts: RunEvaluationOptions): Promise<RunEvaluationOutput> {
  const { task, personas, artifactContent, artifactImages, modelOverride, reasoningOverride, onPersonaResult, onProgress, signal } = opts;
  const artifactImagesList = artifactImages ?? [];
  const backend: JudgeBackend =
    task.model.provider === "claude-cli"
      ? {
          kind: "claude-cli",
          options: {
            model: task.model.default,
            effort: task.model.effort,
            timeoutMs: task.runner.timeout_seconds * 1000,
            cwd: opts.cliCwd ?? process.cwd(),
          },
          imagePaths: new Map(artifactImagesList.map((i) => [i.dataUrl, i.path])),
        }
      : {
          kind: "openrouter",
          client:
            opts.client ??
            new OpenRouterClient({
              ...opts.clientOptions,
              timeoutMs: opts.clientOptions?.timeoutMs ?? task.runner.timeout_seconds * 1000,
            }),
        };

  const responseSchema = buildResponseSchema(task);
  const artifact: LoadedArtifact = { content: artifactContent, images: artifactImagesList };
  const limit = pLimit(task.runner.concurrency);
  const retry = {
    policy: opts.retryPolicy ?? DEFAULT_RETRY_POLICY,
    stats: { rate_limited_429: 0, in_flight_402: 0, other: 0 } as RetryStats,
  };

  let completed = 0;
  const successes: PersonaResult[] = [];
  const failures: PersonaResult[] = [];

  const repeats = task.runner.repeats;
  const jobs = personas.flatMap((p) => Array.from({ length: repeats }, (_, i) => ({ p, sample: i + 1 })));
  const tasks = jobs.map(({ p, sample }) =>
    limit(async () => {
      let result: PersonaResult;
      try {
        result = await runOne(
          backend,
          p,
          task,
          artifact,
          responseSchema,
          modelOverride ?? null,
          reasoningOverride ?? null,
          sample,
          signal,
          retry,
        );
      } catch (e) {
        result = {
          personaSlug: p.frontmatter.slug,
          sample,
          success: false,
          payload: {
            persona_slug: p.frontmatter.slug,
            persona_name: p.frontmatter.name,
            category: p.frontmatter.category,
            sample,
            error_kind: "unexpected",
            error: (e as Error).message,
          },
          error: (e as Error).message,
        };
      }
      if (onPersonaResult) await onPersonaResult(result);
      completed++;
      onProgress?.(completed, jobs.length);
      (result.success ? successes : failures).push(result);
      return result;
    }),
  );

  await Promise.all(tasks);

  const manifest = {
    task_name: task.name,
    task_description: task.description ?? null,
    artifact_path: task.artifact.path,
    artifact_title: task.artifact.title ?? null,
    artifact_kind: task.artifact.kind,
    artifact_url: task.artifact.url ?? null,
    model_default: task.model.default,
    model_provider: task.model.provider,
    model_effort: task.model.provider === "claude-cli" ? task.model.effort : null,
    model_override: modelOverride ?? null,
    rubric: task.rubric,
    extra_questions: task.extra_questions,
    n_personas_requested: personas.length,
    repeats,
    glance_facts: task.artifact.glance_facts ?? null,
    n_successes: successes.length,
    n_failures: failures.length,
    failure_summary: failures.map((f) => ({ persona: f.personaSlug, sample: f.sample ?? 1, error: f.error })),
    retries: retry.stats,
    completed_at: new Date().toISOString(),
  };

  return { successes, failures, manifest };
}
