import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ColdViewerTaskSchema,
  loadFrozenPanel,
  panelSetHash,
  renderColdViewerSystemPrompt,
  runColdViewerSeat,
  scriptedCompleter,
  sha256,
  type Beat,
  type ColdViewerCompleter,
  type Viewing,
} from "../coldViewer.js";
import { parseTask } from "../evaluation.js";
import { checkSparseBody } from "../persona.js";
import type { ChatMessage } from "../client.js";
import type { Persona } from "../types.js";

const persona: Persona = {
  frontmatter: {
    name: "Dana Ruiz",
    slug: "dana-ruiz",
    category: "icp",
    secondary_categories: [],
    tags: [],
    affiliations: [],
    sources_consulted: [],
    style_notes: null,
    expertise_weight: 1,
    confidence: "low",
    disclaimers: [],
    provenance: [{ section: "work", claim: "runs agents", source: "voc.md:L1", excerpt: "PROVENANCE-ONLY" }],
    last_updated: null,
  },
  body: "Work and current workflow: backend developer at a logistics startup.\n\nChannel habits: Instagram at lunch.",
};

// Each beat carries a unique token so a request that contains a future beat is detectable.
const beats: Beat[] = [0, 1, 2, 3, 4].map((i) => ({
  from: i * 3,
  to: i * 3 + 3,
  screen: `screen BEAT${i}TOKEN`,
  heard: `"line BEAT${i}VO"`,
}));
const viewing: Viewing = { surface: "Instagram", account: "acme", format: "video", sound: "on" };

function text(m: ChatMessage): string {
  return typeof m.content === "string" ? m.content : m.content.map((p) => (p.type === "text" ? p.text : "")).join("");
}

const baseTask = {
  mode: "cold_viewer",
  name: "t",
  artifact: { path: "/x/beats.json", kind: "ad_script" },
  viewing: { account: "acme" },
  panel: { manifest: "/x/panel.manifest.json", set_sha256: "a".repeat(64) },
};

describe("cold_viewer schema", () => {
  it("requires the pinned panel set hash", () => {
    expect(ColdViewerTaskSchema.safeParse({ ...baseTask, panel: { manifest: "/x/m.json" } }).success).toBe(false);
  });

  it("accepts a minimal task", () => {
    const t = ColdViewerTaskSchema.parse(baseTask);
    expect(t.viewing.format).toBe("video");
    expect(t.viewing.sound).toBe("on");
  });

  it("rejects a rubric", () => {
    const r = ColdViewerTaskSchema.safeParse({ ...baseTask, rubric: [{ name: "clarity", description: "x", scale: [1, 10] }] });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain("cold_viewer tasks take no rubric");
  });

  it("rejects extra_questions and persona_selection", () => {
    expect(ColdViewerTaskSchema.safeParse({ ...baseTask, extra_questions: [] }).success).toBe(false);
    expect(ColdViewerTaskSchema.safeParse({ ...baseTask, persona_selection: {} }).success).toBe(false);
  });

  it("rejects a caption longer than 90 characters plus '... more'", () => {
    const long = "x".repeat(120);
    expect(ColdViewerTaskSchema.safeParse({ ...baseTask, viewing: { account: "a", caption: long } }).success).toBe(false);
    const ok = "x".repeat(90) + "... more";
    expect(ColdViewerTaskSchema.safeParse({ ...baseTask, viewing: { account: "a", caption: ok } }).success).toBe(true);
  });

  it("parseTask routes cold_viewer and refuses a rubric there", () => {
    expect(() => parseTask({ ...baseTask, rubric: [{ name: "x", description: "y" }] })).toThrow(/no rubric/);
  });

  it("a marketing kind without a mode errors and names both modes", () => {
    const t = { name: "t", artifact: { path: "/x", kind: "sponsored_post" }, rubric: [{ name: "a", description: "b" }] };
    let msg = "";
    try {
      parseTask(t);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("mode: cold_viewer");
    expect(msg).toContain("mode: informed_critic");
    expect(() => parseTask({ ...t, mode: "informed_critic" })).not.toThrow();
  });

  it("a pitch deck without a mode still runs as informed_critic", () => {
    const t = { name: "t", artifact: { path: "/x", kind: "pitch_deck" }, rubric: [{ name: "a", description: "b" }] };
    expect(() => parseTask(t)).not.toThrow();
  });
});

describe("cold_viewer system prompt", () => {
  it("never renders style_notes, even when a persona object carries them", () => {
    const styled: Persona = { ...persona, frontmatter: { ...persona.frontmatter, style_notes: "Says the fastest way to keep notes matters most." } };
    expect(renderColdViewerSystemPrompt(styled)).toBe(renderColdViewerSystemPrompt(persona));
    expect(renderColdViewerSystemPrompt(styled)).not.toContain("fastest way");
  });

  it("renders exactly the neutral prompt and never the provenance", () => {
    const s = renderColdViewerSystemPrompt(persona);
    expect(s).toBe(
      "You are Dana Ruiz. Work and current workflow: backend developer at a logistics startup.\n\n" +
        "Channel habits: Instagram at lunch. You answer as yourself, in the first person, in your own voice. " +
        "You are not a reviewer and nobody asked you to evaluate anything; you are just a person on your phone. " +
        "It is fine to be bored, confused, or not care.",
    );
    expect(s).not.toContain("PROVENANCE-ONLY");
  });
});

describe("cold_viewer incremental reveal (stub backend)", () => {
  function recordingStub(swipeAt: number | null): { complete: ColdViewerCompleter; sent: ChatMessage[][] } {
    const inner = scriptedCompleter(swipeAt);
    const sent: ChatMessage[][] = [];
    return {
      sent,
      complete: async (messages, maxTokens) => {
        sent.push(structuredClone(messages));
        return inner(messages, maxTokens);
      },
    };
  }

  for (const swipeAt of [0, 2, 4, null]) {
    it(`no request ever contains a future beat, and swipe ends exposure (swipe at ${swipeAt})`, async () => {
      const { complete, sent } = recordingStub(swipeAt);
      const r = await runColdViewerSeat({ persona, beats, viewing, complete, model: "stub", temperature: 0 });
      const lastBeat = swipeAt ?? beats.length - 1;
      // one request per beat reached, plus the final questions
      expect(sent.length).toBe(lastBeat + 2);
      sent.forEach((msgs, k) => {
        const all = msgs.map(text).join("\n");
        const reached = Math.min(k, lastBeat);
        for (let j = 0; j < beats.length; j++) {
          const present = all.includes(`BEAT${j}TOKEN`) || all.includes(`BEAT${j}VO`);
          expect(present).toBe(j <= reached);
        }
      });
      // the recorded requests are the same bytes the backend received
      expect(r.calls.map((c) => c.request.messages)).toEqual(sent);
      expect(r.calls.at(-1)!.kind).toBe("final");
      if (swipeAt === null) {
        expect(r.outcome).toBe("end");
        expect(r.stop_second).toBeNull();
        expect(text(sent.at(-1)!.at(-1)!)).toContain("The video ended.");
      } else {
        expect(r.outcome).toBe("swipe");
        expect(r.stop_beat_index).toBe(swipeAt);
        expect(r.stop_second).toBe(beats[swipeAt]!.to);
        expect(text(sent.at(-1)!.at(-1)!)).toContain("You swiped away.");
      }
      expect(r.beats_seen).toBe(lastBeat + 1);
      expect(r.answers).not.toBeNull();
      expect(r.next_action_choice).toBe("nothing");
    });
  }

  it("retries an unparseable keep/swipe once, then aborts the seat", async () => {
    const sent: ChatMessage[][] = [];
    const complete: ColdViewerCompleter = async (m) => {
      sent.push(structuredClone(m));
      return { text: "hmm" };
    };
    const r = await runColdViewerSeat({ persona, beats, viewing, complete, model: "stub", temperature: 0 });
    expect(r.outcome).toBe("aborted");
    expect(sent.length).toBe(2);
    expect(r.answers).toBeNull();
    expect(sent.every((msgs) => !msgs.map(text).join("").includes("BEAT1TOKEN"))).toBe(true);
  });

  it("a final answer missing required keys is retried once, then the seat is marked failed", async () => {
    const inner = scriptedCompleter(null);
    let finals = 0;
    const complete: ColdViewerCompleter = async (m, t) => {
      const last = m.at(-1);
      if (typeof last?.content === "string" && last.content.includes("Reply with a JSON object only")) {
        finals++;
        return { text: "{}" };
      }
      return inner(m, t);
    };
    const r = await runColdViewerSeat({ persona, beats, viewing, complete, model: "stub", temperature: 0 });
    expect(finals).toBe(2);
    expect(r.answers).toBeNull();
    expect(r.answer_status).toBe("failed");
    expect(r.failures.join(" ")).toContain("missing keys");
  });

  for (const [label, bad] of [
    ["next_action outside the enum", { next_action: "definitely buying" }],
    ["swipe_second not an integer", { swipe_second: "3s" }],
    ["swipe_second below -1", { swipe_second: -5 }],
    ["an empty answer", { ad_for: "  " }],
  ] as const) {
    it(`invalid values (${label}) are retried once, then the seat is marked failed`, async () => {
      const inner = scriptedCompleter(null);
      let finals = 0;
      const complete: ColdViewerCompleter = async (m, t) => {
        const last = m.at(-1);
        if (typeof last?.content === "string" && last.content.includes("Reply with a JSON object only")) {
          finals++;
          const good = JSON.parse((await inner(m, t)).text);
          return { text: JSON.stringify({ ...good, ...bad }) };
        }
        return inner(m, t);
      };
      const r = await runColdViewerSeat({ persona, beats, viewing, complete, model: "stub", temperature: 0 });
      expect(finals).toBe(2);
      expect(r.answer_status).toBe("failed");
      expect(r.failures.join(" ")).toContain("invalid values");
    });
  }

  it("a partial answer on the first try and a full one on the retry is accepted", async () => {
    const inner = scriptedCompleter(null);
    let finals = 0;
    const complete: ColdViewerCompleter = async (m, t) => {
      const last = m.at(-1);
      if (typeof last?.content === "string" && last.content.includes("Reply with a JSON object only") && finals++ === 0) {
        return { text: '{"ad_for": "shoes"}' };
      }
      return inner(m, t);
    };
    const r = await runColdViewerSeat({ persona, beats, viewing, complete, model: "stub", temperature: 0 });
    expect(r.answer_status).toBe("ok");
    expect(r.answers?.swipe_second).toBe(-1);
  });

  it("a thrown call is recorded and retried once with the same request", async () => {
    let n = 0;
    const inner = scriptedCompleter(null);
    const complete: ColdViewerCompleter = async (m, t) => {
      if (n++ === 0) throw new Error("boom");
      return inner(m, t);
    };
    const r = await runColdViewerSeat({ persona, beats, viewing, complete, model: "stub", temperature: 0 });
    expect(r.outcome).toBe("end");
    expect(r.calls[0]!.error).toBe("boom");
    expect(r.calls[1]!.request.messages).toEqual(r.calls[0]!.request.messages);
  });
});

describe("frozen panel", () => {
  function panelDir(slugs: string[]): { dir: string; entries: Array<{ slug: string; category: string; path: string; sha256: string }> } {
    const dir = mkdtempSync(join(tmpdir(), "cv-panel-"));
    mkdirSync(join(dir, "personas", "icp"), { recursive: true });
    const entries = slugs.map((slug) => {
      const file = join(dir, "personas", "icp", `${slug}.md`);
      writeFileSync(file, `---\nname: "${slug}"\nslug: "${slug}"\ncategory: "icp"\n---\n\nWork and current workflow: x.\n`);
      return { slug, category: "icp", path: `personas/icp/${slug}.md`, sha256: sha256(readFileSync(file)) };
    });
    return { dir, entries };
  }
  const write = (dir: string, entries: unknown[], set: string) =>
    writeFileSync(join(dir, "panel.manifest.json"), JSON.stringify({ version: 1, created_at: "now", personas: entries, set_sha256: set }));

  it("refuses an informed_critic persona body and names the offending heading", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cv-panel-"));
    mkdirSync(join(dir, "personas", "icp"), { recursive: true });
    const file = join(dir, "personas", "icp", "old.md");
    writeFileSync(file, `---\nname: "Old"\nslug: "old"\ncategory: "icp"\n---\n\n## Background\nx\n\n## When evaluating a product in this space, they tend to ask\n- y\n`);
    const entries = [{ slug: "old", category: "icp", path: "personas/icp/old.md", sha256: sha256(readFileSync(file)) }];
    write(dir, entries, panelSetHash(entries));
    await expect(loadFrozenPanel(join(dir, "panel.manifest.json"))).rejects.toThrow(/forbidden heading for cold_viewer: "## When evaluating a product in this space/);
  });

  it("refuses a sparse section over its word cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cv-panel-"));
    mkdirSync(join(dir, "personas", "icp"), { recursive: true });
    const file = join(dir, "personas", "icp", "long.md");
    writeFileSync(file, `---\nname: "Long"\nslug: "long"\ncategory: "icp"\n---\n\nChannel habits: ${"word ".repeat(31)}\n`);
    const entries = [{ slug: "long", category: "icp", path: "personas/icp/long.md", sha256: sha256(readFileSync(file)) }];
    write(dir, entries, panelSetHash(entries));
    await expect(loadFrozenPanel(join(dir, "panel.manifest.json"))).rejects.toThrow(/Channel habits: 31 words \(max 30\)/);
  });

  it("refuses a persona with style_notes and names it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cv-panel-"));
    mkdirSync(join(dir, "personas", "icp"), { recursive: true });
    const file = join(dir, "personas", "icp", "styled.md");
    writeFileSync(file, `---\nname: "Styled"\nslug: "styled"\ncategory: "icp"\nstyle_notes: "Says the fastest way to keep notes matters most."\n---\n\nWork and current workflow: x.\n`);
    const entries = [{ slug: "styled", category: "icp", path: "personas/icp/styled.md", sha256: sha256(readFileSync(file)) }];
    write(dir, entries, panelSetHash(entries));
    await expect(loadFrozenPanel(join(dir, "panel.manifest.json"))).rejects.toThrow(/styled: style_notes must be null or absent in cold_viewer/);
  });

  it("rejects duplicate slugs in the manifest", async () => {
    const { dir, entries } = panelDir(["dana"]);
    const dup = [entries[0]!, { ...entries[0]!, path: "personas/icp/other.md" }];
    write(dir, dup, panelSetHash(dup));
    await expect(loadFrozenPanel(join(dir, "panel.manifest.json"))).rejects.toThrow(/duplicate persona slug dana/);
  });

  it("pins the exact ordered list: reorder or add with a recomputed hash is refused", async () => {
    const { dir, entries } = panelDir(["a", "b", "c"]);
    const pinned = panelSetHash(entries.slice(0, 2));
    write(dir, entries.slice(0, 2), pinned);
    await expect(loadFrozenPanel(join(dir, "panel.manifest.json"), pinned)).resolves.toBeDefined();
    const reordered = [entries[1]!, entries[0]!];
    expect(panelSetHash(reordered)).not.toBe(pinned);
    write(dir, reordered, panelSetHash(reordered));
    await expect(loadFrozenPanel(join(dir, "panel.manifest.json"), pinned)).rejects.toThrow(/added, removed or reordered/);
    write(dir, entries, panelSetHash(entries));
    await expect(loadFrozenPanel(join(dir, "panel.manifest.json"), pinned)).rejects.toThrow(/added, removed or reordered/);
  });

  it("loads a matching panel and refuses an edited persona", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cv-panel-"));
    mkdirSync(join(dir, "personas", "icp"), { recursive: true });
    const file = join(dir, "personas", "icp", "dana-ruiz.md");
    writeFileSync(file, `---\nname: "Dana Ruiz"\nslug: "dana-ruiz"\ncategory: "icp"\n---\n\n${persona.body}\n`);
    const entry = { slug: "dana-ruiz", category: "icp", path: "personas/icp/dana-ruiz.md", sha256: sha256(readFileSync(file)) };
    const manifest = { version: 1, created_at: "now", personas: [entry], set_sha256: panelSetHash([entry]) };
    writeFileSync(join(dir, "panel.manifest.json"), JSON.stringify(manifest));
    const panel = await loadFrozenPanel(join(dir, "panel.manifest.json"));
    expect(panel.personas.length).toBe(1);
    writeFileSync(file, readFileSync(file, "utf-8") + "\nedited\n");
    await expect(loadFrozenPanel(join(dir, "panel.manifest.json"))).rejects.toThrow(/changed since it was frozen|sha256 .* != frozen/);
  });
});

describe("sparse persona template", () => {
  it("accepts the five labels and flags caps, headings and sample quotes", () => {
    expect(checkSparseBody(persona.body)).toEqual([]);
    expect(checkSparseBody("Work and current workflow:\n\nChannel habits:").join(" ")).toContain("at least one");
    const bad = `## Background\nx\n\nPressures this month: ${"word ".repeat(41)}\n\nChannel habits: says "I would never pay for something like this tool"`;
    const issues = checkSparseBody(bad).join("\n");
    expect(issues).toContain("heading");
    expect(issues).toContain("max 40");
    expect(issues).toContain("sample quotes");
  });
});
