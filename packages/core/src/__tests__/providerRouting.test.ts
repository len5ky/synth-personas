import { describe, it, expect } from "vitest";
import { OpenRouterClient, RateLimited, retryAfterSeconds, type ChatRequest } from "../client.js";
import { DEFAULT_RETRY_POLICY, retryDelayMs, runEvaluation } from "../runner.js";
import { EvaluationTaskSchema, type Persona } from "../types.js";

function capture(status = 200, body: unknown = { choices: [{ message: { content: "{}" } }] }) {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { bodies, client: new OpenRouterClient({ apiKey: "test", fetchImpl }) };
}

const base: ChatRequest = {
  model: "m",
  messages: [{ role: "user", content: "hi" }],
  maxTokens: 100,
  responseSchema: { type: "object" },
  responseSchemaName: "fb",
};

describe("OpenRouterClient payload", () => {
  it("default payload is unchanged: strict json_schema, no provider key", async () => {
    const { bodies, client } = capture();
    await client.chat(base);
    expect(bodies[0]).toEqual({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      temperature: 0.7,
      max_tokens: 100,
      response_format: { type: "json_schema", json_schema: { name: "fb", strict: true, schema: { type: "object" } } },
    });
    expect(Object.keys(bodies[0]!)).toEqual(["model", "messages", "temperature", "max_tokens", "response_format"]);
  });

  it("json_object mode sends JSON mode and provider routing", async () => {
    const { bodies, client } = capture();
    await client.chat({
      ...base,
      responseFormat: "json_object",
      provider: { order: ["Xiaomi", "Novita"], allow_fallbacks: false },
      reasoning: { enabled: true },
    });
    expect(bodies[0]!.response_format).toEqual({ type: "json_object" });
    expect(bodies[0]!.provider).toEqual({ order: ["Xiaomi", "Novita"], allow_fallbacks: false });
    expect(bodies[0]!.reasoning).toEqual({ enabled: true });
  });

  it("none mode sends no response_format", async () => {
    const { bodies, client } = capture();
    await client.chat({ ...base, responseFormat: "none" });
    expect("response_format" in bodies[0]!).toBe(false);
  });

  it("only json_schema mode retries a 400 with json_object", async () => {
    const a = capture(400, { error: "bad" });
    await expect(a.client.chat(base)).rejects.toThrow(/400/);
    expect(a.bodies).toHaveLength(2);
    const b = capture(400, { error: "bad" });
    await expect(b.client.chat({ ...base, responseFormat: "json_object" })).rejects.toThrow(/400/);
    expect(b.bodies).toHaveLength(1);
  });
});

const persona: Persona = {
  frontmatter: {
    name: "Dev Person",
    slug: "dev-person",
    category: "dev_audience",
    secondary_categories: [],
    tags: [],
    affiliations: [],
    sources_consulted: [],
    style_notes: null,
    expertise_weight: 1,
    confidence: "high",
    disclaimers: [],
    last_updated: null,
  },
  body: "## Background\nShips CLIs.",
};

function task(model: Record<string, unknown>) {
  return EvaluationTaskSchema.parse({
    name: "t",
    artifact: { path: "/nonexistent", kind: "document" },
    rubric: [{ name: "clarity", description: "Clear?" }],
    model,
  });
}

const feedback = {
  overall_take: "fine",
  scores: { clarity: { score: 6, rationale: "ok" } },
  answers: {},
  memorable_quote: "q",
  confidence: "high",
};

describe("task model routing fields", () => {
  it("default task sends no provider key and a json_schema response_format", async () => {
    const { bodies, client } = capture(200, { choices: [{ message: { content: JSON.stringify(feedback) } }] });
    const out = await runEvaluation({ task: task({}), personas: [persona], artifactContent: "doc", client });
    expect(out.failures).toEqual([]);
    expect("provider" in bodies[0]!).toBe(false);
    expect((bodies[0]!.response_format as { type: string }).type).toBe("json_schema");
  });

  it("provider_order, allow_fallbacks and response_format reach the payload; served is recorded", async () => {
    const { bodies, client } = capture(200, {
      provider: "Xiaomi",
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify(feedback) } }],
    });
    const t = task({ provider_order: ["Xiaomi", "Novita"], allow_fallbacks: false, response_format: "json_object" });
    const out = await runEvaluation({ task: t, personas: [persona], artifactContent: "doc", client });
    expect(out.failures).toEqual([]);
    expect(bodies[0]!.provider).toEqual({ order: ["Xiaomi", "Novita"], allow_fallbacks: false });
    expect(bodies[0]!.response_format).toEqual({ type: "json_object" });
    expect(out.successes[0]!.payload.served).toEqual({ provider: "Xiaomi", finish_reason: "stop" });
  });

  it("retries a 402 in_flight_budget_exhausted, honors Retry-After, and counts it", async () => {
    const inFlight = {
      error: { code: 402, message: "in-flight", metadata: { reason: "in_flight_budget_exhausted", headers: { "Retry-After": "0.05" } } },
    };
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      if (calls === 1) return new Response(JSON.stringify(inFlight), { status: 402 });
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(feedback) } }] }), { status: 200 });
    }) as typeof fetch;
    const t0 = Date.now();
    const out = await runEvaluation({
      task: task({}),
      personas: [persona],
      artifactContent: "doc",
      client: new OpenRouterClient({ apiKey: "test", fetchImpl }),
      retryPolicy: { minTimeoutMs: 1, maxTimeoutMs: 1000 },
    });
    expect(out.failures).toEqual([]);
    expect(calls).toBe(2);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(45);
    expect(out.manifest.retries).toEqual({ rate_limited_429: 0, in_flight_402: 1, other: 0 });
  });

  it("waits max(backoff, capped Retry-After) before the next attempt, not their sum", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      if (calls === 1) return new Response("{}", { status: 429, headers: { "Retry-After": "120" } });
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(feedback) } }] }), { status: 200 });
    }) as typeof fetch;
    const waits: number[] = [];
    const out = await runEvaluation({
      task: task({}),
      personas: [persona],
      artifactContent: "doc",
      client: new OpenRouterClient({ apiKey: "test", fetchImpl }),
      retryPolicy: { ...DEFAULT_RETRY_POLICY, random: () => 0.99, sleep: async (ms) => void waits.push(ms) },
    });
    expect(out.failures).toEqual([]);
    expect(waits).toEqual([60_000]);
    expect((out.manifest.retries as { rate_limited_429: number }).rate_limited_429).toBe(1);
  });

  it("reads a 429's Retry-After from the error body when the header is absent", async () => {
    const waitsFor = async (minTimeoutMs: number) => {
      let calls = 0;
      const fetchImpl = (async () => {
        calls++;
        if (calls === 1) {
          const body = { error: { code: 429, message: "slow down", metadata: { headers: { "Retry-After": "17" } } } };
          return new Response(JSON.stringify(body), { status: 429 });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(feedback) } }] }), { status: 200 });
      }) as typeof fetch;
      const waits: number[] = [];
      const out = await runEvaluation({
        task: task({}),
        personas: [persona],
        artifactContent: "doc",
        client: new OpenRouterClient({ apiKey: "test", fetchImpl }),
        retryPolicy: { minTimeoutMs, maxTimeoutMs: 60_000, random: () => 0, sleep: async (ms) => void waits.push(ms) },
      });
      expect(out.failures).toEqual([]);
      return waits;
    };
    expect(await waitsFor(2000)).toEqual([17_000]); // backoff 2 s < Retry-After 17 s
    expect(await waitsFor(30_000)).toEqual([30_000]); // backoff 30 s > Retry-After 17 s
    expect(retryAfterSeconds(null, JSON.stringify({ error: { metadata: { headers: { "Retry-After": "17" } } } }))).toBe(17);
    expect(retryAfterSeconds("5", JSON.stringify({ error: { metadata: { headers: { "Retry-After": "17" } } } }))).toBe(5);
    expect(retryAfterSeconds("", "{}")).toBeUndefined();
  });

  it("retryDelayMs: backoff alone, Retry-After as a floor, ceiling as a cap", () => {
    const p = { minTimeoutMs: 2000, maxTimeoutMs: 60_000, random: () => 0 };
    expect(retryDelayMs(1, new Error("x"), p)).toBe(2000);
    expect(retryDelayMs(3, new Error("x"), p)).toBe(8000);
    expect(retryDelayMs(1, new RateLimited("429", 10), p)).toBe(10_000);
    expect(retryDelayMs(4, new RateLimited("429", 10), p)).toBe(16_000);
    expect(retryDelayMs(1, new RateLimited("402", 120, "in_flight_402"), p)).toBe(60_000);
    expect(retryDelayMs(10, new Error("x"), p)).toBe(60_000);
  });

  it("retries a 200 that carries no choices", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      if (calls === 1) return new Response(JSON.stringify({ error: { message: "upstream died", code: 502 } }), { status: 200 });
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(feedback) } }] }), { status: 200 });
    }) as typeof fetch;
    const out = await runEvaluation({
      task: task({}),
      personas: [persona],
      artifactContent: "doc",
      client: new OpenRouterClient({ apiKey: "test", fetchImpl }),
      retryPolicy: { minTimeoutMs: 1, maxTimeoutMs: 5 },
    });
    expect(out.failures).toEqual([]);
    expect(calls).toBe(2);
    expect((out.manifest.retries as { other: number }).other).toBe(1);
  });

  it("does not retry other 402s or 400s and labels them client_error", async () => {
    for (const [status, body] of [
      [402, { error: { code: 402, message: "Insufficient credits" } }],
      [400, { error: "bad" }],
    ] as const) {
      let calls = 0;
      const fetchImpl = (async () => {
        calls++;
        return new Response(JSON.stringify(body), { status });
      }) as typeof fetch;
      const out = await runEvaluation({
        task: task({ response_format: "json_object" }),
        personas: [persona],
        artifactContent: "doc",
        client: new OpenRouterClient({ apiKey: "test", fetchImpl }),
        retryPolicy: { minTimeoutMs: 1, maxTimeoutMs: 5 },
      });
      expect(calls).toBe(1);
      expect(out.failures[0]?.payload.error_kind).toBe("client_error");
      expect(out.failures[0]?.error).toContain(String(status));
    }
  });

  it("rejects an unknown response_format", () => {
    expect(() => task({ response_format: "xml" })).toThrow();
  });
});
