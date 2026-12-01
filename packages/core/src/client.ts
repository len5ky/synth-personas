export const API_BASE = "https://openrouter.ai/api/v1";

export class RateLimited extends Error {
  readonly retryAfter: number | undefined;
  /** "429" for a plain rate limit, "in_flight_402" for OpenRouter's in-flight budget check. */
  readonly kind: "429" | "in_flight_402";
  constructor(message: string, retryAfter?: number, kind: "429" | "in_flight_402" = "429") {
    super(message);
    this.name = "RateLimited";
    this.retryAfter = retryAfter;
    this.kind = kind;
  }
}

/** Retry-After in seconds, from the header or from OpenRouter's error metadata.headers. */
export function retryAfterSeconds(header: string | null, body: string): number | undefined {
  const fromHeader = header != null && header.trim() !== "" ? Number(header) : NaN;
  if (Number.isFinite(fromHeader)) return fromHeader;
  try {
    const parsed = JSON.parse(body) as { error?: { metadata?: { headers?: Record<string, unknown> } } };
    const v = Number(parsed.error?.metadata?.headers?.["Retry-After"]);
    return Number.isFinite(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderError";
  }
}

export class ClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClientError";
  }
}

export class TransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransportError";
  }
}

export interface TextPart {
  type: "text";
  text: string;
}

export interface ImagePart {
  type: "image_url";
  image_url: { url: string };
}

export type ContentPart = TextPart | ImagePart;

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  /** A plain string for text-only messages; an array of parts for multimodal ones. */
  content: string | ContentPart[];
}

/** A text segment or an image (data URL or https URL) in a multimodal message. */
export type MessageSegment = string | { imageUrl: string };

/**
 * Build message content from segments. Text-only input collapses to a plain
 * string, so text artifact kinds send exactly what they always sent.
 */
export function buildMessageContent(segments: MessageSegment[]): string | ContentPart[] {
  if (segments.every((s) => typeof s === "string")) return (segments as string[]).join("");
  const parts: ContentPart[] = [];
  for (const s of segments) {
    if (typeof s === "string") {
      if (s.length > 0) parts.push({ type: "text", text: s });
    } else {
      parts.push({ type: "image_url", image_url: { url: s.imageUrl } });
    }
  }
  return parts;
}

export interface ChatRequest {
  messages: ChatMessage[];
  model: string;
  temperature?: number;
  maxTokens?: number | null;
  responseSchema?: unknown;
  responseSchemaName?: string;
  reasoning?: Record<string, unknown> | null;
  /** OpenRouter provider routing (payload.provider); omitted when null/undefined. */
  provider?: ProviderRouting | null;
  /** How responseSchema is enforced. json_schema (default): strict schema; json_object: JSON mode only; none: no response_format. */
  responseFormat?: ResponseFormatMode;
  extraParams?: Record<string, unknown>;
}

export type ResponseFormatMode = "json_schema" | "json_object" | "none";

export interface ProviderRouting {
  order?: string[];
  allow_fallbacks?: boolean;
}

export interface ChatResponse {
  choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
  usage?: Record<string, number | undefined>;
  [k: string]: unknown;
}

export interface OpenRouterClientOptions {
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  httpReferer?: string;
  xTitle?: string;
  fetchImpl?: typeof fetch;
}

export class OpenRouterClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly headers: Record<string, string>;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: OpenRouterClientOptions = {}) {
    const apiKey = opts.apiKey ?? process.env.OPENROUTER_API_KEY;
    if (!apiKey) {
      throw new Error(
        "OPENROUTER_API_KEY not set (pass via options.apiKey or environment variable).",
      );
    }
    this.apiKey = apiKey;
    this.baseUrl = (opts.baseUrl ?? API_BASE).replace(/\/$/, "");
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.headers = {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
    };
    if (opts.httpReferer) this.headers["HTTP-Referer"] = opts.httpReferer;
    if (opts.xTitle ?? "synth-personas") this.headers["X-Title"] = opts.xTitle ?? "synth-personas";
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const payload: Record<string, unknown> = {
      model: req.model,
      messages: req.messages,
      temperature: req.temperature ?? 0.7,
    };
    if (req.maxTokens != null) payload.max_tokens = req.maxTokens;
    if (req.reasoning) payload.reasoning = req.reasoning;
    if (req.provider) payload.provider = req.provider;
    if (req.extraParams) Object.assign(payload, req.extraParams);

    const mode = req.responseFormat ?? "json_schema";
    if (req.responseSchema != null && mode === "json_object") {
      payload.response_format = { type: "json_object" };
    } else if (req.responseSchema != null && mode === "json_schema") {
      payload.response_format = {
        type: "json_schema",
        json_schema: {
          name: req.responseSchemaName ?? "response",
          strict: true,
          schema: req.responseSchema,
        },
      };
    }

    let resp = await this.send(payload);
    if (resp.status === 400 && req.responseSchema != null && mode === "json_schema") {
      payload.response_format = { type: "json_object" };
      resp = await this.send(payload);
    }
    return this.handle(resp);
  }

  private async send(payload: Record<string, unknown>): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const resp = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: this.headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      // Read the body under the same timeout: OpenRouter can send headers early
      // and stream keep-alive whitespace for minutes before the JSON arrives.
      const text = await resp.text();
      return new Response(text, { status: resp.status, headers: resp.headers });
    } catch (e) {
      throw new TransportError(`network failure: ${(e as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async handle(resp: Response): Promise<ChatResponse> {
    if (resp.status === 429) {
      const body = await resp.text();
      throw new RateLimited(`429: ${body.slice(0, 500)}`, retryAfterSeconds(resp.headers.get("Retry-After"), body));
    }
    if (resp.status === 402) {
      // OpenRouter's in-flight budget check is transient at high concurrency: retry it like a 429.
      const body = await resp.text();
      if (body.includes("in_flight_budget_exhausted")) {
        throw new RateLimited(`402: ${body.slice(0, 500)}`, retryAfterSeconds(resp.headers.get("Retry-After"), body), "in_flight_402");
      }
      throw new ClientError(`402: ${body.slice(0, 500)}`);
    }
    if (resp.status >= 500 && resp.status < 600) {
      throw new ProviderError(`${resp.status}: ${(await resp.text()).slice(0, 500)}`);
    }
    if (resp.status >= 400 && resp.status < 500) {
      throw new ClientError(`${resp.status}: ${(await resp.text()).slice(0, 500)}`);
    }
    let body: ChatResponse;
    try {
      body = (await resp.json()) as ChatResponse;
    } catch (e) {
      throw new ClientError(`failed to parse JSON response: ${(e as Error).message}`);
    }
    // A 200 with no choices is an upstream failure reported in-band (usually an `error` object): retry it.
    if (!Array.isArray(body.choices) || body.choices.length === 0) {
      throw new ProviderError(`200 without choices: ${JSON.stringify(body).slice(0, 500)}`);
    }
    return body;
  }

  static extractText(response: ChatResponse): string {
    const choices = response.choices ?? [];
    if (choices.length === 0) throw new Error("no choices in response");
    const msg = choices[0]?.message;
    if (!msg) throw new Error("no message in choice[0]");
    const content = msg.content;
    if (content == null) throw new Error("no content in choice[0].message");
    if (Array.isArray(content)) {
      return content.map((p) => (typeof p === "object" && p && "text" in p ? p.text ?? "" : "")).join("");
    }
    return content;
  }
}
