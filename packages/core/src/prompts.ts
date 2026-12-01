import nunjucks from "nunjucks";
import {
  SYSTEM_TEMPLATE,
  USER_TEMPLATE,
  REPAIR_TEMPLATE,
  LANDING_GLANCE_TEMPLATE,
  LANDING_FULL_TEMPLATE,
} from "./templatesInline.js";
import { buildMessageContent, type ChatMessage, type MessageSegment } from "./client.js";
import type { LoadedArtifact, LoadedImage } from "./artifact.js";
import { wantsThoughts, type GlanceFeedback } from "./responseSchema.js";
import { MARKETING_KINDS, type ArtifactImageRole, type Persona, type EvaluationTask, type RubricItem } from "./types.js";

const marketing_kinds = [...MARKETING_KINDS];

/**
 * informed_critic prompts. The scoring-discipline blocks in SYSTEM_TEMPLATE (including the pitch-deck default)
 * are only ever rendered for informed_critic tasks; cold_viewer uses renderColdViewerSystemPrompt instead.
 */

/** Rubric items with their anchors as a numerically sorted list, for the templates. */
function rubricContext(rubric: RubricItem[]): Array<RubricItem & { anchor_list: Array<{ score: number; text: string }> }> {
  return rubric.map((r) => ({
    ...r,
    anchor_list: Object.entries(r.anchors ?? {})
      .map(([k, text]) => ({ score: Number(k), text }))
      .sort((x, y) => x.score - y.score),
  }));
}

const env = new nunjucks.Environment(null, {
  autoescape: false,
  trimBlocks: false,
  lstripBlocks: false,
});

function personaContext(p: Persona): Record<string, unknown> {
  return {
    name: p.frontmatter.name,
    slug: p.frontmatter.slug,
    category: p.frontmatter.category,
    body: p.body,
    frontmatter: p.frontmatter,
  };
}

/** Five equal score bands for a scale, e.g. [1,10] → "1-2" … "9-10"; [1,100] → "1-20" … "81-100". */
export function scaleBands(scale: readonly [number, number]): { lo: number; hi: number; bands: string[] } {
  const [lo, hi] = scale;
  const width = (hi - lo + 1) / 5;
  const bands = Array.from({ length: 5 }, (_, i) => `${Math.round(lo + i * width)}-${Math.round(lo + (i + 1) * width) - 1}`);
  return { lo, hi, bands };
}

export function renderSystemPrompt(
  persona: Persona,
  artifact?: { kind?: string; title?: string | null } | null,
  scale?: readonly [number, number],
): string {
  return env.renderString(SYSTEM_TEMPLATE, {
    persona: personaContext(persona),
    artifact: artifact ?? {},
    scale: scale ? scaleBands(scale) : null,
    marketing_kinds,
  });
}

export function renderUserPrompt(
  persona: Persona,
  task: EvaluationTask,
  artifactContent: string,
): string {
  return env.renderString(USER_TEMPLATE, {
    persona: personaContext(persona),
    artifact: {
      title: task.artifact.title ?? null,
      kind: task.artifact.kind,
      content: artifactContent,
    },
    rubric: rubricContext(task.rubric),
    extra_questions: task.extra_questions,
    marketing_kinds,
  });
}

export function renderRepairPrompt(
  persona: Persona,
  rawResponse: string,
  errorMessage: string,
): string {
  return env.renderString(REPAIR_TEMPLATE, {
    persona: personaContext(persona),
    raw_response: rawResponse,
    error_message: errorMessage,
  });
}

// ---------------------------------------------------------------------------
// Landing page: two passes.
// ---------------------------------------------------------------------------

function imageFor(artifact: LoadedArtifact, role: ArtifactImageRole): LoadedImage | undefined {
  return artifact.images.find((i) => i.role === role);
}

function landingArtifactContext(task: EvaluationTask, content: string): Record<string, unknown> {
  return {
    title: task.artifact.title ?? null,
    kind: task.artifact.kind,
    url: task.artifact.url ?? null,
    content,
  };
}

export function renderGlancePrompt(persona: Persona, task: EvaluationTask, hasMobile: boolean): string {
  return env.renderString(LANDING_GLANCE_TEMPLATE, {
    persona: personaContext(persona),
    artifact: landingArtifactContext(task, ""),
    has_mobile: hasMobile,
    facts: Boolean(task.artifact.glance_facts),
  });
}

export function renderLandingFullPrompt(
  persona: Persona,
  task: EvaluationTask,
  outline: string,
  glance: GlanceFeedback,
  mobile: "full" | "fold" | null,
): string {
  return env.renderString(LANDING_FULL_TEMPLATE, {
    persona: personaContext(persona),
    artifact: landingArtifactContext(task, outline),
    glance,
    has_mobile: mobile !== null,
    mobile_full: mobile === "full",
    scale: scaleBands(task.rubric[0]?.scale ?? [1, 10]),
    rubric: rubricContext(task.rubric),
    extra_questions: task.extra_questions,
    thoughts: wantsThoughts(task),
  });
}

function systemFor(persona: Persona, task: EvaluationTask): ChatMessage {
  return {
    role: "system",
    content: renderSystemPrompt(
      persona,
      { kind: task.artifact.kind, title: task.artifact.title ?? null },
      task.rubric[0]?.scale,
    ),
  };
}

/** Pass 1: the fold screenshot(s) and a five-second instruction. No outline, no full page. */
export function buildGlanceMessages(persona: Persona, task: EvaluationTask, artifact: LoadedArtifact): ChatMessage[] {
  const fold = imageFor(artifact, "fold_desktop");
  if (!fold) throw new Error("landing_page glance pass needs a fold_desktop image");
  const mobile = imageFor(artifact, "fold_mobile");
  const segments: MessageSegment[] = ["Desktop view (1440px wide), above the fold:", { imageUrl: fold.dataUrl }];
  if (mobile) segments.push("Phone view (390px wide), above the fold:", { imageUrl: mobile.dataUrl });
  segments.push(renderGlancePrompt(persona, task, Boolean(mobile)));
  return [systemFor(persona, task), { role: "user", content: buildMessageContent(segments) }];
}

/** Pass 2: full-page screenshot (+ mobile fold), outline, pass-1 answers quoted back, rubric. */
export function buildLandingFullMessages(
  persona: Persona,
  task: EvaluationTask,
  artifact: LoadedArtifact,
  glance: GlanceFeedback,
): ChatMessage[] {
  const full = imageFor(artifact, "full_desktop");
  if (!full) throw new Error("landing_page full pass needs a full_desktop image");
  const fullMobile = imageFor(artifact, "full_mobile");
  const foldMobile = imageFor(artifact, "fold_mobile");
  const segments: MessageSegment[] = ["Full desktop page (1440px wide), top to bottom:", { imageUrl: full.dataUrl }];
  let mobile: "full" | "fold" | null = null;
  if (fullMobile) {
    segments.push("Full phone page (390px wide), top to bottom:", { imageUrl: fullMobile.dataUrl });
    mobile = "full";
  } else if (foldMobile) {
    segments.push("Phone view (390px wide), above the fold:", { imageUrl: foldMobile.dataUrl });
    mobile = "fold";
  }
  segments.push(renderLandingFullPrompt(persona, task, artifact.content, glance, mobile));
  return [systemFor(persona, task), { role: "user", content: buildMessageContent(segments) }];
}

