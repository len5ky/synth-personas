import { describe, it, expect } from "vitest";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCritic,
  buildTasks,
  criticMetrics,
  fixNext,
  jointLabel,
  jointVerdict,
  loadJudgeRun,
  pairedCompare,
  renderCriticMd,
  sampleCost,
  scoreboard,
  settleJudges,
  voices,
  zeroSuccessJudges,
  type CriticMeta,
  type CriticSample,
  type JudgeRun,
} from "../landingCritic.js";
import { EvaluationTaskSchema, type ExtraQuestion, type RubricItem } from "../types.js";

const rubric: RubricItem[] = [
  { name: "clarity", description: "d", scale: [1, 100] },
  { name: "trust", description: "d", scale: [1, 100] },
  { name: "polish", description: "d", scale: [1, 10] },
  { name: "mobile", description: "d", scale: [1, 100] },
];
const questions: ExtraQuestion[] = [
  { id: "intent", prompt: "p", options: ["leave now", "try it", "buy it today"] },
  { id: "why", prompt: "free text" },
];
const PERSONAS = ["p1", "p2", "p3", "p4"];

/** Two samples per persona; `shift` moves every rubric score, `noise` varies it by persona. */
function run(judge: string, scores: Record<string, number>, opts: { shift?: Record<string, number>; intent?: string; trust?: number } = {}): JudgeRun {
  const samples: CriticSample[] = [];
  PERSONAS.forEach((slug, i) => {
    for (const sample of [1, 2]) {
      const sc: Record<string, { score: number; rationale: string }> = {};
      for (const [k, v] of Object.entries(scores)) {
        sc[k] = { score: v + (opts.shift?.[k] ?? 0) + i + sample, rationale: `${judge} ${slug} s${sample} on ${k}` };
      }
      samples.push({
        persona_slug: slug,
        sample,
        glance: { gut_trust: (opts.trust ?? 50) + i, would_scroll: i % 2 === 0, gut_reaction: `gut ${judge} ${slug} s${sample}`, price_seen: "$10" },
        feedback: {
          overall_take: `take ${judge} ${slug} s${sample}`,
          memorable_quote: `quote ${judge} ${slug} s${sample}`,
          scores: sc,
          answers: { intent: opts.intent ?? "try it", why: "because" },
        },
        usage: { cost: 0.01 },
      });
    }
  });
  return { judge, dir: `/runs/${judge}`, samples, failures: 0, cost: 0.08, facts: { price: "$10" } };
}

const base = { clarity: 60, trust: 60, polish: 5, mobile: 40 };

describe("pairedCompare", () => {
  it("pairs personas and detects a consistent shift", () => {
    const row = pairedCompare("x", run("f", base).samples, run("f", base, { shift: { trust: -20 } }).samples, (s) => s.feedback?.scores?.trust?.score ?? null);
    expect(row.diff?.mean).toBe(-20);
    expect(row.detected).toBe(true);
    expect(Object.keys(row.per_persona)).toEqual(PERSONAS);
  });
});

describe("jointVerdict", () => {
  it("covers confirmed, weak, conflict and none", () => {
    expect(jointVerdict({ flash: "down", mimo: "down" })).toEqual({ kind: "confirmed", direction: "down", judges: ["flash", "mimo"] });
    expect(jointLabel(jointVerdict({ flash: "down", mimo: "down" }))).toBe("confirmed down");
    expect(jointLabel(jointVerdict({ flash: "none", mimo: "up" }))).toBe("weak (mimo) up");
    expect(jointVerdict({ flash: "up", mimo: "down" }).kind).toBe("conflict");
    expect(jointVerdict({ flash: "none", mimo: "none" }).kind).toBe("none");
  });
});

describe("scoreboard", () => {
  const metrics = criticMetrics(rubric, questions);

  it("takes option strings from extra_questions and skips free-text questions", () => {
    const ids = metrics.map((m) => m.id);
    expect(ids).toContain('intent: "leave now"');
    expect(ids).toContain('intent: "buy it today"');
    expect(ids.some((i) => i.startsWith("why"))).toBe(false);
    const board = scoreboard(metrics, [run("flash", base, { intent: "buy it today" })]);
    expect(board.find((r) => r.metric === 'intent: "buy it today"')?.judges.flash?.current?.mean).toBe(1);
    expect(board.find((r) => r.metric === 'intent: "try it"')?.judges.flash?.current?.mean).toBe(0);
  });

  it("without prev has current means only and no joint column", () => {
    const board = scoreboard(metrics, [run("flash", base), run("mimo", base)]);
    const clarity = board.find((r) => r.metric === "clarity")!;
    expect(clarity.judges.flash?.current?.mean).toBe(63);
    expect(clarity.judges.flash?.delta).toBeUndefined();
    expect(clarity.joint).toBeUndefined();
    expect(board.find((r) => r.metric === "recall: price")?.judges.flash?.current?.mean).toBe(1);
    // no trial fact configured: no row
    expect(board.find((r) => r.metric === "recall: trial")).toBeUndefined();
    const md = renderCriticMd(buildCritic(meta(null), rubric, questions, [run("flash", base), run("mimo", base)]));
    expect(md).toContain("baseline (no previous run)");
    expect(md).not.toContain("JOINT");
    expect(md).not.toContain("## Judge disagreements");
  });

  it("with prev computes paired deltas, per-judge verdicts and the joint verdict", () => {
    const prev = [run("flash", base), run("mimo", base)];
    const cur = [run("flash", base, { shift: { trust: -15, clarity: 10 } }), run("mimo", base, { shift: { trust: -12 } })];
    const board = scoreboard(metrics, cur, prev);
    const trust = board.find((r) => r.metric === "trust")!;
    expect(trust.judges.flash?.verdict).toBe("down");
    expect(trust.judges.mimo?.delta?.mean).toBe(-12);
    expect(jointLabel(trust.joint!)).toBe("confirmed down");
    const clarity = board.find((r) => r.metric === "clarity")!;
    expect(jointLabel(clarity.joint!)).toBe("weak (flash) up");
    expect(board.find((r) => r.metric === "polish")!.joint?.kind).toBe("none");

    const critic = buildCritic(meta("/runs/prev"), rubric, questions, cur, prev);
    expect(critic.disagreements).toEqual(["clarity"]);
    const md = renderCriticMd(critic);
    expect(md).toContain("| metric | flash | flash delta | mimo | mimo delta | JOINT |");
    expect(md).toMatch(/\| trust \| [^\n]* down \| [^\n]* down \| confirmed down \|/);
    expect(md).toContain("## Judge disagreements");
    expect(md).not.toContain("thoughts");
  });
});

describe("fixNext and voices", () => {
  it("picks the lowest rubric items after normalizing each judge to 0-1", () => {
    // Means: clarity 63 (flash) / 13 (mimo) -> 0.37; mobile 43 -> 0.42; polish 5 on 1-10 -> 0.44; trust 63 -> 0.63.
    const low = { ...base, polish: 2 };
    const items = fixNext(rubric, [run("flash", low), run("mimo", { ...low, clarity: 10 })]);
    expect(items.map((i) => i.rubric)).toEqual(["clarity", "mobile", "polish"]);
    expect(items[0]!.by_judge).toEqual({ flash: 0.626, mimo: 0.121 });
    const mobile = items[1]!;
    expect(mobile.rationales).toHaveLength(3);
    expect(new Set(mobile.rationales.map((r) => r.persona)).size).toBe(3);
    expect(mobile.rationales[0]).toMatchObject({ persona: "p1", score: 41 });
    expect(mobile.rationales.every((r) => r.text.length <= 240)).toBe(true);
  });

  it("clips long rationales to 240 chars", () => {
    const r = run("flash", base);
    for (const s of r.samples) s.feedback!.scores!.mobile!.rationale = "x".repeat(500);
    expect(fixNext(rubric, [r])[0]!.rationales[0]!.text.length).toBe(240);
  });

  it("quotes gut reaction and take from the first judge's sample 1 and the quote from the second", () => {
    const v = voices([run("flash", base), run("mimo", base)]);
    expect(v).toHaveLength(4);
    expect(v[0]).toEqual({ persona: "p1", gut_reaction: "gut flash p1 s1", overall_take: "take flash p1 s1", memorable_quote: "quote mimo p1 s1" });
  });
});

describe("buildTasks and loadJudgeRun", () => {
  it("builds one valid landing task per judge from the standard file", () => {
    const standard = { name: "landing-critic", rubric, extra_questions: questions, persona_selection: { categories: ["dev_audience"] } };
    const tasks = buildTasks(
      standard,
      { captureDir: "/cap", url: "https://example.com/", title: "Page", facts: { price: "$10" } },
      ["fold-1440.png", "fold-390.png", "full-1440.png", "outline.md"],
    );
    expect(Object.keys(tasks)).toEqual(["flash", "mimo"]);
    const flash = EvaluationTaskSchema.parse(tasks.flash);
    const mimo = EvaluationTaskSchema.parse(tasks.mimo);
    expect(flash.model.default).toBe("google/gemini-3.8-flash");
    expect(flash.runner).toMatchObject({ repeats: 2, concurrency: 20 });
    expect(mimo.model).toMatchObject({ response_format: "json_object", provider_order: ["Xiaomi", "StreamLake"], allow_fallbacks: false, reasoning: { enabled: false } });
    expect(mimo.runner).toMatchObject({ repeats: 4, concurrency: 40, timeout_seconds: 180 });
    expect(flash.artifact.images?.map((i) => i.role)).toEqual(["fold_desktop", "fold_mobile", "full_desktop"]);
    expect(flash.artifact.glance_facts).toEqual({ price: "$10" });
  });

  it("loads successes, failures, cost and facts from a run dir", async () => {
    const dir = await mkdtemp(join(tmpdir(), "critic-"));
    await mkdir(join(dir, "personas"));
    const s = run("flash", base).samples;
    await writeFile(join(dir, "personas", "p1.s1.json"), JSON.stringify(s[0]));
    await writeFile(join(dir, "personas", "p1.s2.error.json"), JSON.stringify({ persona_slug: "p1", usage: { cost: 0.005 } }));
    await writeFile(join(dir, "manifest.json"), JSON.stringify({ glance_facts: { price: "$10" } }));
    const r = await loadJudgeRun("flash", dir);
    expect(r.samples).toHaveLength(1);
    expect(r.failures).toBe(1);
    expect(r.cost).toBeCloseTo(0.015);
    expect(r.facts).toEqual({ price: "$10" });
  });

  it("counts the paid glance pass of a sample that failed in the full pass (F5)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "critic-"));
    await mkdir(join(dir, "personas"));
    // Shape written by runner.failure() for a full-pass failure: no root usage, glance usage under passes.
    await writeFile(
      join(dir, "personas", "p1.s1.error.json"),
      JSON.stringify({ persona_slug: "p1", failed_pass: "full", error_kind: "retry_exhausted", passes: { glance: { usage: { cost: 0.004 } } } }),
    );
    // Refusal in the full pass: root usage is the full call, glance usage under passes.
    await writeFile(
      join(dir, "personas", "p2.s1.error.json"),
      JSON.stringify({ persona_slug: "p2", error_kind: "refusal", usage: { cost: 0.002 }, passes: { glance: { usage: { cost: 0.003 } } } }),
    );
    // Success: root usage already merges both passes; passes are not added again.
    await writeFile(
      join(dir, "personas", "p3.s1.json"),
      JSON.stringify({ ...run("flash", base).samples[0], persona_slug: "p3", usage: { cost: 0.01 }, passes: { glance: { usage: { cost: 0.004 } }, full: { usage: { cost: 0.006 } } } }),
    );
    const r = await loadJudgeRun("flash", dir);
    expect(r.cost).toBeCloseTo(0.019);
    expect(sampleCost({ passes: { glance: { usage: { cost: 0.004 } } } }, true)).toBeCloseTo(0.004);
    expect(sampleCost({ usage: { cost: 0.01 }, passes: { glance: { usage: { cost: 0.004 } } } }, false)).toBeCloseTo(0.01);
    expect(renderCriticMd(buildCritic(meta(null), rubric, questions, [run("flash", base), run("mimo", base)]))).toContain(
      "8/8 samples succeeded, $0.080 (including failed samples)",
    );
  });
});

describe("critic.md scoreboard folding", () => {
  const prev = [run("flash", base), run("mimo", base)];
  const cur = [run("flash", base, { shift: { trust: -15, clarity: 10 } }), run("mimo", base, { shift: { trust: -12 } })];

  it("with --prev hides rows no judge moved on and lists them in one line; critic.json keeps every row", () => {
    const critic = buildCritic(meta("/runs/prev"), rubric, questions, cur, prev);
    const md = renderCriticMd(critic);
    const tableRows = md.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| metric"));
    expect(tableRows.map((l) => l.split(" | ")[0]!.slice(2))).toEqual(["clarity", "trust"]);
    const hidden = critic.scoreboard.filter((r) => r.joint?.kind === "none").map((r) => r.metric);
    expect(hidden).toContain("polish");
    expect(hidden).toContain("gut_trust");
    expect(md).toContain(`${hidden.length} other metrics unchanged: ${hidden.join(", ")}`);
    expect(critic.scoreboard).toHaveLength(hidden.length + 2);
    expect(JSON.parse(JSON.stringify(critic)).scoreboard.map((r: { metric: string }) => r.metric)).toContain("polish");
  });

  it("without --prev shows every row and no unchanged line", () => {
    const critic = buildCritic(meta(null), rubric, questions, cur);
    const md = renderCriticMd(critic);
    const tableRows = md.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| metric"));
    expect(tableRows).toHaveLength(critic.scoreboard.length);
    expect(md).not.toContain("other metrics unchanged");
  });
});

describe("review fixes", () => {
  it("F1: with no prev run for one judge, JOINT is at most weak and the header names the missing judge", () => {
    const prev = [run("flash", base)];
    const cur = [run("flash", base, { shift: { trust: -15 } }), run("mimo", base, { shift: { trust: -15 } })];
    const critic = buildCritic(meta("/runs/prev"), rubric, questions, cur, prev);
    const trust = critic.scoreboard.find((r) => r.metric === "trust")!;
    expect(trust.judges.flash?.verdict).toBe("down");
    expect(trust.judges.mimo?.verdict).toBeUndefined();
    expect(jointLabel(trust.joint!)).toBe("weak (flash) down");
    expect(critic.scoreboard.every((r) => r.joint?.kind !== "confirmed" && r.joint?.kind !== "conflict")).toBe(true);
    expect(critic.meta.prev_missing_judges).toEqual(["mimo"]);
    expect(critic.disagreements).toEqual([]);
    const md = renderCriticMd(critic);
    expect(md).toContain("Previous run has no mimo dir");
    expect(md).toMatch(/\| trust \| [^\n]* \| weak \(flash\) down \|/);
    expect(jointVerdict({ flash: "down", mimo: null })).toEqual({ kind: "weak", direction: "down", judges: ["flash"] });
    expect(jointVerdict({ a: "down", b: "up", c: null }).kind).toBe("weak");
    // complete set still confirms
    const both = buildCritic(meta("/runs/prev"), rubric, questions, cur, [run("flash", base), run("mimo", base)]);
    expect(jointLabel(both.scoreboard.find((r) => r.metric === "trust")!.joint!)).toBe("confirmed down");
    expect(both.meta.prev_missing_judges).toEqual([]);
  });

  it("F2: a judge with zero successful samples blocks the critic", () => {
    const m = meta(null);
    m.judges[1] = { ...m.judges[1]!, samples_ok: 0, samples_failed: 40 };
    expect(zeroSuccessJudges(m.judges)).toEqual([{ id: "mimo", failed: 40 }]);
    const empty: JudgeRun = { judge: "mimo", dir: "/runs/mimo", samples: [], failures: 40, cost: 0, facts: null };
    expect(() => buildCritic(m, rubric, questions, [run("flash", base), empty])).toThrow(/mimo \(40 failed\)/);
    // partial failure is fine and shows succeeded/total
    const partial = meta(null);
    partial.judges[1] = { ...partial.judges[1]!, samples_ok: 36, samples_failed: 4 };
    expect(zeroSuccessJudges(partial.judges)).toEqual([]);
    expect(renderCriticMd(buildCritic(partial, rubric, questions, [run("flash", base), run("mimo", base)]))).toContain("mimo (xiaomi/mimo-v2.5): 36/40 samples succeeded");
  });

  it("F3: one judge rejecting does not stop the other from finishing and writing its outputs", async () => {
    const written: string[] = [];
    const outcomes = await settleJudges([
      {
        id: "flash",
        run: async () => {
          throw new Error("flash exploded");
        },
      },
      {
        id: "mimo",
        run: async () => {
          await new Promise((r) => setTimeout(r, 20));
          written.push("mimo/manifest.json", "mimo/report.md");
          return 40;
        },
      },
    ]);
    expect(written).toEqual(["mimo/manifest.json", "mimo/report.md"]);
    expect(outcomes[0]).toMatchObject({ id: "flash", ok: false });
    expect((outcomes[0] as { error: string }).error).toContain("flash exploded");
    expect(outcomes[1]).toMatchObject({ id: "mimo", ok: true, value: 40 });
    expect(outcomes[1]!.wall_s).toBeGreaterThan(0);
  });
});

function meta(prev: string | null): CriticMeta {
  return {
    title: "Page",
    url: null,
    capture_dir: "/cap",
    run_dir: "/runs/now",
    prev_run_dir: prev,
    judges: [
      { id: "flash", model: "google/gemini-3.8-flash", run_dir: "/runs/now/flash", samples_ok: 8, samples_failed: 0, cost_usd: 0.08, wall_s: 30 },
      { id: "mimo", model: "xiaomi/mimo-v2.5", run_dir: "/runs/now/mimo", samples_ok: 8, samples_failed: 0, cost_usd: 0.02, wall_s: 60 },
    ],
    total_wall_s: 60,
  };
}
