import { describe, it, expect } from "vitest";
import { buildGlanceMessages, buildLandingFullMessages, renderUserPrompt, scaleBands } from "../prompts.js";
import { buildGlanceSchema, buildResponseSchema, parseFeedback, parseGlance, type GlanceFeedback, type JsonSchema } from "../responseSchema.js";
import { aggregateRecall, meanCI, scoreGlanceFacts, t95 } from "../landingMetrics.js";
import { aggregate, decileBins, renderReport, type SuccessRecord } from "../aggregate.js";
import { runEvaluation } from "../runner.js";
import {
  buildCritic,
  criticMetrics,
  pairedCompare,
  renderCriticMd,
  sampleCost,
  scoreboard,
  type CriticMeta,
  type CriticSample,
  type JudgeRun,
} from "../landingCritic.js";
import { OpenRouterClient, type ChatMessage } from "../client.js";
import type { LoadedArtifact } from "../artifact.js";
import { EvaluationTaskSchema, type GlanceFacts, type Persona } from "../types.js";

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

const facts: GlanceFacts = {
  price: "$18.99 lifetime",
  trial: "3 days",
  platforms: ["VS Code", "Cursor"],
  account_required: false,
};

const task = EvaluationTaskSchema.parse({
  name: "method",
  artifact: {
    path: "/cap",
    kind: "landing_page",
    images: [
      { path: "/cap/fold-1440.png", role: "fold_desktop" },
      { path: "/cap/full-1440.png", role: "full_desktop" },
      { path: "/cap/full-390.png", role: "full_mobile" },
    ],
    glance_facts: facts,
  },
  rubric: [
    {
      name: "cta_prominence",
      description: "Can you find the button?",
      anchors: { "9": "the button is the first thing after the headline", "3": "I had to look for the button", "6": "found it" },
    },
  ],
  runner: { repeats: 3, concurrency: 5 },
});

const artifact: LoadedArtifact = {
  content: "# Page outline",
  images: [
    { role: "fold_desktop", path: "a", mimeType: "image/png", dataUrl: "data:image/png;base64,FOLD", bytes: 4 },
    { role: "full_desktop", path: "c", mimeType: "image/png", dataUrl: "data:image/png;base64,FULL", bytes: 4 },
    { role: "full_mobile", path: "d", mimeType: "image/png", dataUrl: "data:image/png;base64,FULLMOBILE", bytes: 4 },
  ],
};

const baseGlance: GlanceFeedback = {
  what_is_it: "x",
  for_whom: "y",
  first_click: "Try it free first",
  gut_trust: 4,
  gut_reaction: "z",
  would_scroll: true,
};

function userText(messages: ChatMessage[]): string {
  const c = messages[1]?.content;
  if (typeof c === "string") return c;
  return (c ?? []).flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
}

describe("rubric anchors", () => {
  it("render sorted by score under each rubric item", () => {
    const out = renderUserPrompt(persona, { ...task, artifact: { path: "p", kind: "pitch_deck" } }, "BODY");
    const i3 = out.indexOf("  - 3 = I had to look for the button");
    const i6 = out.indexOf("  - 6 = found it");
    const i9 = out.indexOf("  - 9 = the button is the first thing after the headline");
    expect(i3).toBeGreaterThan(out.indexOf("**cta_prominence**"));
    expect(i3).toBeLessThan(i6);
    expect(i6).toBeLessThan(i9);
  });

  it("appear in the landing full-pass prompt", () => {
    expect(userText(buildLandingFullMessages(persona, task, artifact, baseGlance))).toContain("  - 3 = I had to look");
  });

  it("must lie within the scale", () => {
    expect(() =>
      EvaluationTaskSchema.parse({
        name: "x",
        artifact: { path: "p" },
        rubric: [{ name: "a", description: "d", anchors: { "11": "too high" } }],
      }),
    ).toThrow(/within the rubric scale/);
  });
});

describe("full_mobile", () => {
  it("pass 2 sends the full phone page after the full desktop page", () => {
    const [, user] = buildLandingFullMessages(persona, task, artifact, baseGlance);
    const urls = typeof user?.content === "string" ? [] : (user?.content ?? []).flatMap((p) => (p.type === "image_url" ? [p.image_url.url] : []));
    expect(urls).toEqual(["data:image/png;base64,FULL", "data:image/png;base64,FULLMOBILE"]);
    expect(userText(buildLandingFullMessages(persona, task, artifact, baseGlance))).toContain("whole page on your phone");
  });
});

describe("glance facts and would_scroll", () => {
  it("adds recall fields to the schema only when facts are configured", () => {
    const plain = buildGlanceSchema(false);
    const withFacts = buildGlanceSchema(true);
    expect(plain.required).toContain("would_scroll");
    expect(plain.required).not.toContain("price_seen");
    expect(withFacts.required).toEqual(expect.arrayContaining(["price_seen", "trial_seen", "platforms_seen", "account_required_seen"]));
    const props = withFacts.properties as Record<string, JsonSchema>;
    expect(props.platforms_seen?.type).toBe("array");
    expect(props.account_required_seen?.enum).toEqual(["true", "false", "not seen"]);
  });

  it("asks for the facts without leaking the expected values", () => {
    const text = userText(buildGlanceMessages(persona, task, artifact));
    expect(text).toContain("price_seen");
    expect(text).toContain("would_scroll");
    expect(text).not.toContain("18.99");
  });

  it("parses account_required_seen strings and would_scroll", () => {
    const g = parseGlance(
      JSON.stringify({ ...baseGlance, would_scroll: "false", price_seen: "$18.99", trial_seen: "not seen", platforms_seen: ["VS Code"], account_required_seen: "false" }),
      true,
    );
    expect(g.would_scroll).toBe(false);
    expect(g.account_required_seen).toBe(false);
    expect(() => parseGlance(JSON.stringify({ ...baseGlance, would_scroll: "maybe" }))).toThrow(/would_scroll/);
  });

  it("scores recall per fact", () => {
    const sc = scoreGlanceFacts(facts, {
      price_seen: "$18.99 one-time (lifetime key)",
      trial_seen: "three-day trial",
      platforms_seen: ["vscode"],
      account_required_seen: "not seen",
    });
    expect(sc.price).toEqual({ status: "correct", score: 1 });
    expect(sc.trial).toEqual({ status: "correct", score: 1 });
    expect(sc.platforms).toEqual({ status: "partial", score: 0.5 });
    // "Cursor CLI" is not the Cursor editor: one expected found plus one wrong extra.
    expect(scoreGlanceFacts(facts, { platforms_seen: ["Cursor CLI", "Visual Studio Code"] }).platforms).toEqual({
      status: "partial",
      score: 0.333,
    });
    expect(sc.account_required).toEqual({ status: "not_seen", score: 0 });
    expect(scoreGlanceFacts(facts, { price_seen: "$79", trial_seen: "7 days", platforms_seen: [], account_required_seen: true })).toEqual({
      price: { status: "wrong", score: 0 },
      trial: { status: "wrong", score: 0 },
      platforms: { status: "not_seen", score: 0 },
      account_required: { status: "wrong", score: 0 },
    });
    const agg = aggregateRecall(facts, [{ price_seen: "$18.99" }, { price_seen: "not seen" }]);
    expect(agg.price).toEqual({ n: 2, accuracy: 0.5, correct: 1, partial: 0, wrong: 0, not_seen: 1 });
  });

  it("E5: platform extras cost full credit", () => {
    const p = (seen: string[]) => scoreGlanceFacts(facts, { platforms_seen: seen }).platforms;
    expect(p(["VS Code", "Cursor"])).toEqual({ status: "correct", score: 1 });
    expect(p(["Visual Studio Code", "cursor", "VS Code"])).toEqual({ status: "correct", score: 1 });
    expect(p(["VS Code", "Cursor", "Claude Code", "Codex CLI"])).toEqual({ status: "partial", score: 0.5 });
    expect(p(["VS Code", "Cursor", "JetBrains"])).toEqual({ status: "partial", score: 0.667 });
    expect(p(["VS Code", "Zed"])).toEqual({ status: "partial", score: 0.333 });
    expect(p(["Zed", "Claude Code"])).toEqual({ status: "wrong", score: 0 });
  });
});

describe("confidence intervals", () => {
  it("uses the t distribution on persona means", () => {
    expect(t95(9)).toBe(2.262);
    const ci = meanCI([4, 6, 5, 5]);
    expect(ci?.mean).toBe(5);
    expect(ci?.sd).toBe(0.816);
    expect(ci?.ci95_low).toBeCloseTo(5 - 3.182 * (0.8165 / 2), 2);
    expect(meanCI([7])).toEqual({ n: 1, mean: 7, sd: null, ci95_low: null, ci95_high: null });
  });

  it("E6: one persona renders as n/a in report.md and critic.md and is never a detected change", () => {
    const rec = (score: number, sample: number): SuccessRecord => ({
      persona_slug: "solo",
      persona_name: "solo",
      category: "c",
      sample,
      feedback: { scores: { cta_prominence: { score } } },
    });
    const report = renderReport({ taskName: "t", aggregate: aggregate([rec(4, 1), rec(6, 2)], [], ["cta_prominence"]), rubric: task.rubric });
    expect(report).toContain("| cta_prominence | 1 | 2 | 5 | n/a (1 persona) | n/a |");

    const sample = (score: number): CriticSample => ({ persona_slug: "solo", sample: 1, feedback: { scores: { cta_prominence: { score } } } });
    const runOf = (judge: string, score: number): JudgeRun => ({ judge, dir: "/d", samples: [sample(score)], failures: 0, cost: 0, facts: null });
    const row = pairedCompare("cta", [sample(2)], [sample(9)], (s) => s.feedback?.scores?.cta_prominence?.score ?? null);
    expect(row.diff).toEqual({ n: 1, mean: 7, sd: null, ci95_low: null, ci95_high: null });
    expect(row.detected).toBe(false);
    const metrics = criticMetrics(task.rubric, []);
    const board = scoreboard(metrics, [runOf("flash", 9)], [runOf("flash", 2)]);
    const cta = board.find((r) => r.metric === "cta_prominence")!;
    expect(cta.judges.flash?.verdict).toBe("none");
    const meta: CriticMeta = {
      title: "t",
      url: null,
      capture_dir: "/c",
      run_dir: "/r",
      prev_run_dir: null,
      judges: [{ id: "flash", model: "m", run_dir: "/r/flash", samples_ok: 1, samples_failed: 0, cost_usd: 0, wall_s: 1 }],
      total_wall_s: 1,
    };
    const md = renderCriticMd(buildCritic(meta, task.rubric, [], [runOf("flash", 9)]));
    expect(md).toContain("| cta_prominence | 9.0 [n/a (1 persona)] |");
  });

  it("aggregates repeats per persona before the CI", () => {
    const rec = (slug: string, score: number): SuccessRecord => ({
      persona_slug: slug,
      persona_name: slug,
      category: "c",
      feedback: { scores: { cta_prominence: { score } } },
    });
    const agg = aggregate([rec("a", 4), rec("a", 6), rec("b", 8), rec("b", 8)], [], ["cta_prominence"]);
    const ci = agg.rubric_ci.cta_prominence!;
    expect(ci.n).toBe(2);
    expect(ci.n_samples).toBe(4);
    expect(ci.mean).toBe(6.5);
    expect(ci.within_persona_sd).toBe(1);
    expect(renderReport({ taskName: "t", aggregate: agg, rubric: task.rubric })).toContain("| cta_prominence | 2 | 4 | 6.5 |");
  });
});

describe("runner.repeats", () => {
  it("runs each persona N times and tags every sample", async () => {
    let calls = 0;
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls++;
      const body = JSON.parse(String(init?.body)) as { response_format: { json_schema: { schema: JsonSchema } } };
      const isGlance = body.response_format.json_schema.schema.required?.includes("gut_trust");
      const content = isGlance
        ? JSON.stringify({ ...baseGlance, price_seen: "$18.99", trial_seen: "3 days", platforms_seen: ["VS Code", "Cursor"], account_required_seen: "false" })
        : JSON.stringify({ overall_take: "t", scores: { cta_prominence: { score: 6, rationale: "r" } }, memorable_quote: "q", confidence: "low" });
      return new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { cost: 0.001 } }), { status: 200 });
    }) as typeof fetch;
    const out = await runEvaluation({
      task,
      personas: [persona],
      artifactContent: artifact.content,
      artifactImages: artifact.images,
      client: new OpenRouterClient({ apiKey: "test", fetchImpl }),
    });
    expect(calls).toBe(6);
    expect(out.successes.map((s) => s.sample).sort()).toEqual([1, 2, 3]);
    expect(out.manifest.repeats).toBe(3);
    const agg = aggregate(
      out.successes.map((s) => s.payload),
      [],
      ["cta_prominence"],
      [],
      facts,
    );
    expect(agg.glance?.scroll_rate).toBe(1);
    expect(agg.glance?.recall?.price?.accuracy).toBe(1);
    expect(agg.glance?.recall?.platforms?.correct).toBe(3);
  });
});

describe("100-point scale", () => {
  const task100 = EvaluationTaskSchema.parse({
    ...task,
    rubric: [
      {
        name: "cta_prominence",
        description: "Can you find the button?",
        scale: [1, 100],
        anchors: { "30": "I had to look for the button", "60": "found it", "90": "first thing after the headline" },
      },
    ],
  });

  it("bands the scale into fifths", () => {
    expect(scaleBands([1, 10]).bands).toEqual(["1-2", "3-4", "5-6", "7-8", "9-10"]);
    expect(scaleBands([1, 100]).bands).toEqual(["1-20", "21-40", "41-60", "61-80", "81-100"]);
  });

  it("renders 100-point bands, anchors and schema bounds", () => {
    const msgs = buildLandingFullMessages(persona, task100, artifact, baseGlance);
    const system = String(msgs[0]?.content);
    expect(system).toContain("Scores run from 1 to 100");
    expect(system).not.toContain("A 5-6 is");
    const t = userText(msgs);
    expect(t).toContain("**81-100**: Reserved.");
    expect(t).toContain("  - 30 = I had to look for the button");
    expect(t).toContain("<integer between 1 and 100>");
    const scores = (buildResponseSchema(task100).properties as Record<string, JsonSchema>).scores!;
    const cta = (scores.properties as Record<string, JsonSchema>).cta_prominence!;
    expect((cta.properties as Record<string, JsonSchema>).score).toMatchObject({ minimum: 1, maximum: 100 });
  });

  it("keeps sparklines ten buckets wide", () => {
    const rec = (score: number): SuccessRecord => ({ persona_slug: "p", category: "c", feedback: { scores: { cta_prominence: { score } } } });
    const agg = aggregate([rec(72), rec(75), rec(88)], [], ["cta_prominence"]);
    const report = renderReport({ taskName: "t", aggregate: agg, rubric: task100.rubric });
    const spark = report.match(/\| cta_prominence \|[^\n]*`([^`]*)`/)?.[1];
    expect(spark).toHaveLength(10);
  });
});

describe("gut_trust 1-100 and thoughts-first", () => {
  it("glance schema bounds gut_trust to 1-100 and lists thoughts first", () => {
    for (const withFacts of [false, true]) {
      const s = buildGlanceSchema(withFacts);
      expect(Object.keys(s.properties!)[0]).toBe("thoughts");
      expect(s.required![0]).toBe("thoughts");
      expect(s.additionalProperties).toBe(false);
      expect((s.properties as Record<string, JsonSchema>).gut_trust).toMatchObject({ minimum: 1, maximum: 100 });
    }
  });

  it("full-pass schema has thoughts first for landing pages only", () => {
    const s = buildResponseSchema(task);
    expect(Object.keys(s.properties!)[0]).toBe("thoughts");
    expect(s.required![0]).toBe("thoughts");
    expect(s.additionalProperties).toBe(false);
    const text = buildResponseSchema({ ...task, artifact: { ...task.artifact, kind: "pitch_deck" } });
    expect(Object.keys(text.properties!)).not.toContain("thoughts");
    expect(text.required).not.toContain("thoughts");
  });

  it("bins gut_trust into ten deciles in the report", () => {
    const bins = decileBins({ "1": 1, "10": 2, "11": 1, "55": 3, "100": 1 });
    expect(bins.map((b) => b.label)).toEqual(["1-10", "11-20", "21-30", "31-40", "41-50", "51-60", "61-70", "71-80", "81-90", "91-100"]);
    expect(bins.map((b) => b.count)).toEqual([3, 1, 0, 0, 0, 3, 0, 0, 0, 1]);
    const rec = (gut_trust: number): SuccessRecord => ({
      persona_slug: "p",
      category: "c",
      glance: { ...baseGlance, gut_trust },
      feedback: { scores: { cta_prominence: { score: 50 } } },
    });
    const report = renderReport({ taskName: "t", aggregate: aggregate([rec(12), rec(95)], [], ["cta_prominence"]), rubric: task.rubric });
    expect(report).toContain("**Gut trust** (1–100)");
    expect(report).toContain("| samples | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 1 |");
  });

  it("parseGlance keeps thoughts; parseFeedback accepts it", () => {
    const g = parseGlance(JSON.stringify({ thoughts: "hero first, then price", ...baseGlance, gut_trust: 62 }));
    expect(g.thoughts).toBe("hero first, then price");
    expect(g.gut_trust).toBe(62);
    expect(parseGlance(JSON.stringify(baseGlance)).thoughts).toBeUndefined();
    const fb = {
      thoughts: "top to bottom",
      overall_take: "t",
      scores: { cta_prominence: { score: 6, rationale: "r" } },
      memorable_quote: "q",
      confidence: "low",
    };
    expect(parseFeedback(JSON.stringify(fb), task).thoughts).toBe("top to bottom");
    expect(() => parseFeedback(JSON.stringify({ ...fb, thoughts: 3 }), task)).toThrow(/thoughts/);
  });
});

describe("reasoning.enabled and empty content", () => {
  it("passes enabled: false through and labels a content-less reply as empty_content", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ choices: [{ message: { content: null }, finish_reason: "length" }] }), { status: 200 });
    }) as typeof fetch;
    const t = EvaluationTaskSchema.parse({
      name: "r",
      artifact: { path: "p" },
      model: { reasoning: { enabled: false } },
      rubric: [{ name: "a", description: "d" }],
      runner: { retry_max_attempts: 1 },
    });
    const out = await runEvaluation({
      task: t,
      personas: [persona],
      artifactContent: "x",
      client: new OpenRouterClient({ apiKey: "test", fetchImpl }),
    });
    expect(bodies[0]?.reasoning).toEqual({ enabled: false });
    expect(out.failures[0]?.payload.error_kind).toBe("empty_content");
  });
});

describe("usage of a sample whose full pass failed (E4)", () => {
  async function runWithFull(full: (calls: number) => Response) {
    let calls = 0;
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls++;
      const body = JSON.parse(String(init?.body)) as { response_format: { json_schema: { schema: JsonSchema } } };
      if (body.response_format.json_schema.schema.required?.includes("gut_trust")) {
        const content = JSON.stringify({ ...baseGlance, price_seen: "$18.99", trial_seen: "3 days", platforms_seen: ["VS Code", "Cursor"], account_required_seen: "false" });
        return new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 100, completion_tokens: 10, cost: 0.004 } }), { status: 200 });
      }
      return full(calls);
    }) as typeof fetch;
    return runEvaluation({
      task: { ...task, runner: { ...task.runner, repeats: 1, retry_max_attempts: 1 } },
      personas: [persona],
      artifactContent: artifact.content,
      artifactImages: artifact.images,
      client: new OpenRouterClient({ apiKey: "test", fetchImpl }),
    });
  }

  it("counts the paid glance in the failure's top-level usage and in aggregate totals, once", async () => {
    const out = await runWithFull(() => new Response(JSON.stringify({ error: "bad" }), { status: 400 }));
    const f = out.failures[0]!.payload;
    expect(f.failed_pass).toBe("full");
    expect(f.usage).toMatchObject({ cost: 0.004, prompt_tokens: 100 });
    expect(f.usage_scope).toBe("total");
    const agg = aggregate([], [f], ["cta_prominence"]);
    expect(agg.usage_totals.cost).toBe(0.004);
    expect(sampleCost(f as never, true)).toBeCloseTo(0.004);
  });

  it("adds the refused full call to the glance usage", async () => {
    const refusal = "As an AI, I can't roleplay this persona.";
    const out = await runWithFull(
      () => new Response(JSON.stringify({ choices: [{ message: { content: refusal } }], usage: { prompt_tokens: 200, completion_tokens: 5, cost: 0.002 } }), { status: 200 }),
    );
    const f = out.failures[0]!.payload;
    expect(f.error_kind).toBe("refusal");
    expect((f.usage as { cost: number }).cost).toBeCloseTo(0.006);
    expect(aggregate([], [f], ["cta_prominence"]).usage_totals.cost).toBeCloseTo(0.006);
    expect(sampleCost(f as never, true)).toBeCloseTo(0.006);
  });

  it("still reads legacy failure records (no usage_scope) by adding passes.*", () => {
    expect(sampleCost({ usage: { cost: 0.002 }, passes: { glance: { usage: { cost: 0.004 } } } }, true)).toBeCloseTo(0.006);
  });
});
