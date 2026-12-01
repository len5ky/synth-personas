import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMessageContent, type ChatMessage, type ContentPart } from "../client.js";
import { loadArtifact, sniffImageMime, type LoadedArtifact } from "../artifact.js";
import { loadTask } from "../evaluation.js";
import { buildGlanceMessages, buildLandingFullMessages, renderUserPrompt } from "../prompts.js";
import { buildResponseSchema, parseFeedback, parseGlance, type GlanceFeedback, type JsonSchema } from "../responseSchema.js";
import { runEvaluation } from "../runner.js";
import { OpenRouterClient } from "../client.js";
import { aggregate, renderReport } from "../aggregate.js";
import { EvaluationTaskSchema, type EvaluationTask, type Persona } from "../types.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const INTENT = ["close the tab", "bookmark for later", "install the free version", "would pay"];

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

function landingTask(overrides: Partial<EvaluationTask["artifact"]> = {}): EvaluationTask {
  return EvaluationTaskSchema.parse({
    name: "landing-test",
    artifact: {
      path: "/nonexistent",
      kind: "landing_page",
      url: "https://example.com/",
      images: [
        { path: "/x/fold-1440.png", role: "fold_desktop" },
        { path: "/x/fold-390.png", role: "fold_mobile" },
        { path: "/x/full-1440.png", role: "full_desktop" },
      ],
      ...overrides,
    },
    rubric: [{ name: "visual_hierarchy", description: "Where does the eye go?" }],
    extra_questions: [
      { id: "buying_intent", prompt: "How far would you go?", options: INTENT },
      { id: "one_change", prompt: "One change?" },
    ],
    output: { keep_raw_responses: true },
  });
}

const artifact: LoadedArtifact = {
  content: "# Page outline\n- H1: OUTLINE-MARKER",
  images: [
    { role: "fold_desktop", path: "a", mimeType: "image/png", dataUrl: "data:image/png;base64,FOLD", bytes: 4 },
    { role: "fold_mobile", path: "b", mimeType: "image/png", dataUrl: "data:image/png;base64,MOBILE", bytes: 4 },
    { role: "full_desktop", path: "c", mimeType: "image/png", dataUrl: "data:image/png;base64,FULL", bytes: 4 },
  ],
};

const glance: GlanceFeedback = {
  what_is_it: "A sidebar for agent sessions",
  for_whom: "people running several coding agents",
  first_click: "Try it free first",
  gut_trust: 4,
  gut_reaction: "GUT-MARKER looks legit",
  would_scroll: true,
};

function parts(m: ChatMessage | undefined): ContentPart[] {
  if (!m || typeof m.content === "string") throw new Error("expected multimodal content");
  return m.content;
}

function imageUrls(m: ChatMessage | undefined): string[] {
  return parts(m).flatMap((p) => (p.type === "image_url" ? [p.image_url.url] : []));
}

function text(m: ChatMessage | undefined): string {
  return parts(m).flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
}

describe("extra_questions options", () => {
  it("builds an enum for option questions and a free string otherwise", () => {
    const schema = buildResponseSchema(landingTask());
    const answers = (schema.properties as Record<string, JsonSchema>).answers!;
    const props = answers.properties as Record<string, JsonSchema>;
    expect(props.buying_intent).toEqual({ type: "string", enum: INTENT });
    expect(props.one_change).toEqual({ type: "string", minLength: 1 });
    expect(answers.required).toEqual(["buying_intent", "one_change"]);
  });

  it("rejects duplicate or single options", () => {
    expect(() => EvaluationTaskSchema.parse({
      name: "x",
      artifact: { path: "p" },
      rubric: [{ name: "a", description: "d" }],
      extra_questions: [{ id: "q", prompt: "p", options: ["one"] }],
    })).toThrow();
    expect(() => EvaluationTaskSchema.parse({
      name: "x",
      artifact: { path: "p" },
      rubric: [{ name: "a", description: "d" }],
      extra_questions: [{ id: "q", prompt: "p", options: ["a", "a"] }],
    })).toThrow();
  });

  it("normalizes near-miss option answers and rejects off-list ones", () => {
    const task = landingTask();
    const base = {
      overall_take: "t",
      scores: { visual_hierarchy: { score: 5, rationale: "r" } },
      memorable_quote: "q",
      confidence: "medium",
    };
    const ok = parseFeedback(JSON.stringify({ ...base, answers: { buying_intent: "Would pay.", one_change: "x" } }), task);
    expect(ok.answers?.buying_intent).toBe("would pay");
    expect(() =>
      parseFeedback(JSON.stringify({ ...base, answers: { buying_intent: "maybe", one_change: "x" } }), task),
    ).toThrow(/must be one of/);
  });

  it("lists the options in the text-kind user prompt", () => {
    const task = { ...landingTask(), artifact: { path: "p", kind: "pitch_deck" } };
    const out = renderUserPrompt(persona, task, "BODY");
    expect(out).toContain('Answer with exactly one of: "close the tab", "bookmark for later"');
    expect(out).toContain('"buying_intent": "<exactly one of: close the tab | bookmark for later');
  });

  it("omits thoughts from non-landing prompts", () => {
    const task = { ...landingTask(), artifact: { path: "p", kind: "pitch_deck" } };
    const out = renderUserPrompt(persona, task, "BODY");
    expect(out).not.toContain("thoughts");
  });
});

describe("landing_page artifact config", () => {
  it("requires fold_desktop and full_desktop images", () => {
    expect(() => landingTask({ images: [{ path: "/x.png", role: "fold_desktop" }] })).toThrow(/full_desktop/);
  });

  it("leaves other kinds free of image requirements", () => {
    const t = EvaluationTaskSchema.parse({ name: "x", artifact: { path: "p" }, rubric: [{ name: "a", description: "d" }] });
    expect(t.artifact.images).toBeUndefined();
  });
});

describe("buildMessageContent", () => {
  it("keeps a plain string for text-only segments", () => {
    expect(buildMessageContent(["hello ", "world"])).toBe("hello world");
  });

  it("emits OpenRouter text and image_url parts when an image is present", () => {
    expect(buildMessageContent(["look:", { imageUrl: "data:image/png;base64,AAA" }, "", "now answer"])).toEqual([
      { type: "text", text: "look:" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
      { type: "text", text: "now answer" },
    ]);
  });
});

describe("loadArtifact", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await fs.mkdtemp(join(tmpdir(), "landing-test-"));
    const cap = join(dir, "captures", "site");
    await fs.mkdir(cap, { recursive: true });
    await fs.writeFile(join(cap, "outline.md"), "# Page outline\n- H1: Hello");
    await fs.writeFile(join(cap, "fold-1440.png"), PNG);
    await fs.writeFile(join(cap, "full-1440.png"), JPEG); // mislabeled on purpose
    await fs.writeFile(join(dir, "notes.md"), "plain text artifact");
    await fs.writeFile(
      join(dir, "landing.yaml"),
      [
        "name: landing",
        "artifact:",
        "  kind: landing_page",
        "  url: https://example.com/",
        "  path: ./captures/site",
        "  images:",
        "    - { path: ./captures/site/fold-1440.png, role: fold_desktop }",
        "    - { path: ./captures/site/full-1440.png, role: full_desktop }",
        "rubric:",
        "  - { name: a, description: d }",
      ].join("\n"),
    );
    await fs.writeFile(
      join(dir, "text.yaml"),
      ["name: text", "artifact: { path: ./notes.md, kind: pitch_deck }", "rubric:", "  - { name: a, description: d }"].join("\n"),
    );
  });
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("reads outline.md from the capture dir and resolves images relative to the YAML", async () => {
    const task = await loadTask(join(dir, "landing.yaml"));
    expect(task.artifact.images?.[0]?.path).toBe(join(dir, "captures", "site", "fold-1440.png"));
    const loaded = await loadArtifact(task);
    expect(loaded.content).toContain("H1: Hello");
    expect(loaded.images.map((i) => i.role)).toEqual(["fold_desktop", "full_desktop"]);
    expect(loaded.images[0]?.dataUrl).toBe(`data:image/png;base64,${Buffer.from(PNG).toString("base64")}`);
    expect(loaded.images[1]?.mimeType).toBe("image/jpeg");
  });

  it("reads text kinds as a plain file with no images", async () => {
    const loaded = await loadArtifact(await loadTask(join(dir, "text.yaml")));
    expect(loaded).toEqual({ content: "plain text artifact", images: [] });
  });

  it("rejects unknown image formats", () => {
    expect(() => sniffImageMime(new Uint8Array([1, 2, 3, 4]))).toThrow(/unsupported/);
  });
});

describe("landing_page prompts", () => {
  const task = landingTask();

  it("pass 1 shows only the fold screenshots and asks for the glance fields", () => {
    const [system, user] = buildGlanceMessages(persona, task, artifact);
    expect(typeof system?.content).toBe("string");
    expect(system?.content).toContain("landing page critique");
    expect(imageUrls(user)).toEqual(["data:image/png;base64,FOLD", "data:image/png;base64,MOBILE"]);
    const t = text(user);
    expect(t).toContain("five seconds");
    expect(t).toContain("https://example.com/");
    expect(t).toMatch(/```\s*\{\s*"thoughts":/);
    expect(t).toContain("integer 1-100");
    for (const k of ["what_is_it", "for_whom", "first_click", "gut_trust", "gut_reaction"]) expect(t).toContain(k);
    expect(t).not.toContain("OUTLINE-MARKER");
    expect(t).not.toContain("visual_hierarchy");
  });

  it("pass 1 works without a mobile fold", () => {
    const noMobile = { ...artifact, images: artifact.images.filter((i) => i.role !== "fold_mobile") };
    const [, user] = buildGlanceMessages(persona, task, noMobile);
    expect(imageUrls(user)).toEqual(["data:image/png;base64,FOLD"]);
    expect(text(user)).not.toContain("phone");
  });

  it("pass 2 sends the full page, outline, quoted glance, rubric and options", () => {
    const [, user] = buildLandingFullMessages(persona, task, artifact, glance);
    expect(imageUrls(user)).toEqual(["data:image/png;base64,FULL", "data:image/png;base64,MOBILE"]);
    const t = text(user);
    expect(t).toContain("what you said after five seconds");
    expect(t).toContain('"GUT-MARKER looks legit"');
    expect(t).toContain("Gut trust: 4/100");
    expect(t).toContain("OUTLINE-MARKER");
    expect(t).toContain("**visual_hierarchy** (1–10)");
    expect(t).toContain('Answer with exactly one of: "close the tab"');
    expect(t).toContain('"overall_take"');
    expect(t).toMatch(/```\s*\{\s*"thoughts":/);
  });

  it("parseGlance clamps gut_trust and requires every field", () => {
    const g = parseGlance(JSON.stringify({ ...glance, gut_trust: 140 }));
    expect(g.gut_trust).toBe(100);
    expect(g._gut_trust_clamped_from).toBe(140);
    expect(parseGlance(JSON.stringify({ ...glance, gut_trust: 0 })).gut_trust).toBe(1);
    expect(parseGlance(JSON.stringify({ ...glance, gut_trust: 73 }))._gut_trust_clamped_from).toBeUndefined();
    expect(() => parseGlance(JSON.stringify({ ...glance, for_whom: "" }))).toThrow(/for_whom/);
  });
});

describe("runEvaluation for landing_page", () => {
  it("runs a glance pass then a full pass and aggregates both", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const responses = [
      { ...glance },
      {
        overall_take: "fine",
        scores: { visual_hierarchy: { score: 6, rationale: "ok" } },
        answers: { buying_intent: "install the free version", one_change: "show pricing" },
        memorable_quote: "q",
        confidence: "high",
      },
    ];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const content = JSON.stringify(responses[bodies.length - 1]);
      return new Response(
        JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 100, completion_tokens: 10, cost: 0.001 } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
    const task = landingTask();
    const out = await runEvaluation({
      task,
      personas: [persona],
      artifactContent: artifact.content,
      artifactImages: artifact.images,
      client: new OpenRouterClient({ apiKey: "test", fetchImpl }),
    });

    expect(out.failures).toEqual([]);
    expect(bodies).toHaveLength(2);
    const glanceSchema = (bodies[0]!.response_format as { json_schema: { schema: JsonSchema } }).json_schema.schema;
    expect(glanceSchema.required).toContain("gut_trust");
    const pass2User = (bodies[1]!.messages as ChatMessage[])[1];
    expect(imageUrls(pass2User)).toContain("data:image/png;base64,FULL");
    expect(text(pass2User)).toContain("GUT-MARKER");

    const payload = out.successes[0]!.payload;
    expect(payload.glance).toMatchObject({ gut_trust: 4, first_click: "Try it free first" });
    expect(payload.usage).toMatchObject({ prompt_tokens: 200, cost: 0.002 });
    const passes = payload.passes as Record<string, Record<string, unknown>>;
    expect(passes.glance?.raw_response).toContain("GUT-MARKER");
    expect(passes.full?.raw_response).toContain("show pricing");

    const agg = aggregate([payload], [], ["visual_hierarchy"], task.extra_questions);
    expect(agg.glance?.gut_trust?.histogram).toEqual({ "4": 1 });
    expect(agg.glance?.first_click).toEqual({ "try it free first": 1 });
    expect(agg.option_tallies.buying_intent).toEqual({
      "close the tab": 0,
      "bookmark for later": 0,
      "install the free version": 1,
      "would pay": 0,
    });
    expect(agg.usage_totals.cost).toBe(0.002);
    const report = renderReport({ taskName: task.name, aggregate: agg, rubric: task.rubric });
    expect(report).toContain("## First five seconds (fold only)");
    expect(report).toContain("| Dev Person | A sidebar for agent sessions |");
    expect(report).toContain("| install the free version | 1 |");
  });

  it("keeps text kinds on a single string-content call", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const content = JSON.stringify({
        overall_take: "t",
        scores: { a: { score: 3, rationale: "r" } },
        memorable_quote: "q",
        confidence: "low",
      });
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
    }) as typeof fetch;
    const task = EvaluationTaskSchema.parse({ name: "t", artifact: { path: "p" }, rubric: [{ name: "a", description: "d" }] });
    const out = await runEvaluation({
      task,
      personas: [persona],
      artifactContent: "TEXT",
      client: new OpenRouterClient({ apiKey: "test", fetchImpl }),
    });
    expect(out.successes).toHaveLength(1);
    expect(bodies).toHaveLength(1);
    const messages = bodies[0]!.messages as ChatMessage[];
    expect(messages.every((m) => typeof m.content === "string")).toBe(true);
    expect(out.successes[0]!.payload.glance).toBeUndefined();
  });
});
