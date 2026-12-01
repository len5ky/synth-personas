#!/usr/bin/env node
import { Command, InvalidArgumentError } from "commander";
import { config as loadEnv } from "dotenv";
import kleur from "kleur";
import { createRequire } from "node:module";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
import yaml from "js-yaml";
import {
  aggregate,
  buildCritic,
  buildGlanceMessages,
  buildLandingFullMessages,
  buildTasks,
  discoverPersonas,
  EvaluationTaskSchema,
  GlanceFactsSchema,
  loadJudgeRun,
  renderCriticMd,
  settleJudges,
  zeroSuccessJudges,
  checkSparseBody,
  isColdViewer,
  isSparseBody,
  loadAnyTask,
  loadArtifact,
  loadBeats,
  loadFrozenPanel,
  loadTask,
  makeCompleter,
  DEFAULT_RETRY_POLICY,
  OpenRouterClient,
  renderColdViewerReport,
  renderColdViewerSystemPrompt,
  renderFirstTurn,
  resolveProvider,
  resolveReasoning,
  runColdViewer,
  runColdViewerSeat,
  scriptedCompleter,
  loadPersona,
  renderReport,
  renderSystemPrompt,
  renderUserPrompt,
  runEvaluation,
  selectPersonas,
} from "@sociosim/synth-personas-core";
import type {
  ChatMessage,
  ColdViewerCompleter,
  ColdViewerTask,
  JudgeBackend,
  EvaluationTask,
  ExtraQuestion,
  GlanceFacts,
  GlanceFeedback,
  LoadedArtifact,
  Persona,
  PersonaResult,
  RubricItem,
} from "@sociosim/synth-personas-core";

loadEnv();

const program = new Command();
program
  .name("synth-personas")
  .description("Synthetic personas feedback framework — fan out LLM calls to a persona library.");

const fsSync = require("node:fs") as typeof import("node:fs");

function packageRoot(): string {
  // dist/index.js → packageRoot = <pkg>/; src/index.ts → packageRoot = <pkg>/ as well.
  return fileURLToPath(new URL("..", import.meta.url));
}

function bundledPersonasRoot(): string | null {
  const p = join(packageRoot(), "assets/personas");
  if (fsSync.existsSync(p) && fsSync.statSync(p).isDirectory()) return p;
  return null;
}

function findProjectRoot(): string {
  let cur = process.cwd();
  for (let i = 0; i < 8; i++) {
    try {
      const p = join(cur, "assets", "personas");
      if (fsSync.existsSync(p) && fsSync.statSync(p).isDirectory()) return cur;
    } catch {
      // continue
    }
    const parent = resolve(cur, "..");
    if (parent === cur) break;
    cur = parent;
  }
  return process.cwd();
}

function defaultPersonasRoot(): string {
  const fromEnv = process.env.SYNTH_PERSONA_PERSONAS_ROOT;
  if (fromEnv) return fromEnv;
  const bundled = bundledPersonasRoot();
  if (bundled) return bundled;
  return resolve(findProjectRoot(), "assets/personas");
}

/** Option parser for counts: an integer >= 1, else commander reports the option as invalid and exits 1. */
function positiveIntArg(v: string): number {
  if (!/^\s*\d+\s*$/.test(v) || Number(v) < 1) throw new InvalidArgumentError("must be an integer >= 1.");
  return Number(v);
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").replace(/-\d+Z$/, "Z");
}

async function createRunDir(task: EvaluationTask, base: string): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:]/g, "-").replace(/\.\d+Z$/, "Z");
  const dir = join(base, `${stamp}-${task.name}`);
  await fs.mkdir(join(dir, "personas"), { recursive: true });
  return dir;
}

async function writeResult(
  runDir: string,
  slug: string,
  payload: Record<string, unknown>,
  failed: boolean,
  sample: number | null,
) {
  const base = sample === null ? slug : `${slug}.s${sample}`;
  const name = failed ? `${base}.error.json` : `${base}.json`;
  await fs.writeFile(join(runDir, "personas", name), JSON.stringify(payload, null, 2), "utf-8");
}

async function loadAllPersonas(rootOverride?: string): Promise<Persona[]> {
  return discoverPersonas(rootOverride ?? defaultPersonasRoot());
}

program
  .command("list-personas")
  .description("List discovered personas, optionally filtered by category or tags.")
  .option("--category <name>", "Filter by primary category.")
  .option("--tag <tag>", "Filter to personas matching ALL tags.", (val: string, acc: string[]) => [...acc, val], [] as string[])
  .option("--personas-root <path>", "Override personas root.")
  .action(async (opts: { category?: string; tag: string[]; personasRoot?: string }) => {
    let personas = await loadAllPersonas(opts.personasRoot);
    if (opts.category) personas = personas.filter((p) => p.frontmatter.category === opts.category);
    if (opts.tag.length > 0) {
      const required = new Set(opts.tag);
      personas = personas.filter((p) => [...required].every((t) => p.frontmatter.tags.includes(t)));
    }
    console.log(kleur.bold(`Personas (${personas.length})`));
    const colW = { slug: 28, name: 26, cat: 18, conf: 6 };
    console.log(
      [
        kleur.cyan("slug".padEnd(colW.slug)),
        "name".padEnd(colW.name),
        kleur.green("category".padEnd(colW.cat)),
        "conf".padEnd(colW.conf),
        kleur.dim("tags"),
      ].join("  "),
    );
    for (const p of personas) {
      console.log(
        [
          kleur.cyan(p.frontmatter.slug.padEnd(colW.slug)),
          p.frontmatter.name.padEnd(colW.name),
          kleur.green(p.frontmatter.category.padEnd(colW.cat)),
          p.frontmatter.confidence.padEnd(colW.conf),
          kleur.dim(p.frontmatter.tags.slice(0, 4).join(", ") + (p.frontmatter.tags.length > 4 ? "…" : "")),
        ].join("  "),
      );
    }
    const counts: Record<string, number> = {};
    for (const p of personas) counts[p.frontmatter.category] = (counts[p.frontmatter.category] ?? 0) + 1;
    console.log(`\n${kleur.bold("By category:")} ${JSON.stringify(counts)}`);
  });

program
  .command("validate-persona")
  .description("Lint a single persona file — frontmatter + body.")
  .argument("<path>")
  .action(async (path: string) => {
    let p: Persona;
    try {
      p = await loadPersona(path);
    } catch (e) {
      console.error(kleur.red(`invalid ${path}: ${(e as Error).message}`));
      process.exit(1);
    }
    const bodyWords = p.body.split(/\s+/).filter(Boolean).length;
    if (isSparseBody(p.body)) {
      const sparse = checkSparseBody(p.body);
      console.log(kleur.green("✓ frontmatter valid") + ` for ${p.frontmatter.slug} (${p.frontmatter.name})`);
      console.log(`  body: ${bodyWords} words, sparse template (cold_viewer); provenance entries: ${p.frontmatter.provenance?.length ?? 0}`);
      if (sparse.length > 0) {
        for (const i of sparse) console.log(kleur.yellow(`  ⚠ ${i}`));
        process.exit(2);
      }
      return;
    }
    const issues: string[] = [];
    // The nine-heading template is the informed_critic template.
    const requiredSections = [
      "## Background",
      "## Worldview",
      "## What excites them",
      "## What turns them off",
      "## Communication style",
      "## Famous positions",
      "## Sample quotes",
      "## When evaluating",
      "## Failure modes",
    ];
    for (const s of requiredSections) {
      if (!p.body.includes(s)) issues.push(`missing section: '${s}'`);
    }
    if (bodyWords < 250) issues.push(`body too short: ${bodyWords} words (target 300-1400)`);
    if (bodyWords > 1500) issues.push(`body too long: ${bodyWords} words (target 300-1400)`);
    console.log(kleur.green("✓ frontmatter valid") + ` for ${p.frontmatter.slug} (${p.frontmatter.name})`);
    console.log(`  body: ${bodyWords} words; category: ${p.frontmatter.category}; confidence: ${p.frontmatter.confidence}`);
    if (issues.length > 0) {
      for (const i of issues) console.log(kleur.yellow(`  ⚠ ${i}`));
      process.exit(2);
    }
  });

program
  .command("validate-task")
  .description("Lint an evaluation task YAML and show which personas it selects.")
  .argument("<path>")
  .option("--personas-root <path>", "Override personas root.")
  .action(async (path: string, opts: { personasRoot?: string }) => {
    const any = await loadAnyTask(path);
    if (isColdViewer(any)) {
      await validateColdViewer(any);
      return;
    }
    const task = any;
    console.log(kleur.green("✓ task valid") + `: ${task.name} (mode: informed_critic)`);
    console.log(`  artifact: ${task.artifact.path} (${task.artifact.kind})`);
    try {
      const loaded = await loadArtifact(task);
      for (const img of loaded.images) {
        console.log(`  image ${img.role}: ${img.path} (${img.mimeType}, ${(img.bytes / 1024).toFixed(0)} KB)`);
      }
    } catch (e) {
      console.log(kleur.yellow(`  ⚠ ${(e as Error).message}`));
    }
    console.log(`  rubric: ${JSON.stringify(task.rubric.map((r) => r.name))}`);
    console.log(`  extra_questions: ${JSON.stringify(task.extra_questions.map((q) => q.id))}`);
    console.log(`  model.default: ${task.model.default}`);
    const personas = await loadAllPersonas(opts.personasRoot);
    const selected = selectPersonas(personas, task.persona_selection);
    console.log(`\n${kleur.bold(`Selection resolves to ${selected.length} of ${personas.length} personas:`)}`);
    const requested = new Set(task.persona_selection.categories ?? []);
    if (requested.size > 0) {
      console.log(kleur.dim(`  requested categories: ${[...requested].sort().join(", ")}`));
    }
    const directByCat: Record<string, number> = {};
    const secondaryByCat: Record<string, number> = {};
    let direct = 0;
    let secondary = 0;
    for (const p of selected) {
      const primary = p.frontmatter.category;
      if (requested.size === 0 || requested.has(primary)) {
        directByCat[primary] = (directByCat[primary] ?? 0) + 1;
        direct++;
      } else {
        secondaryByCat[primary] = (secondaryByCat[primary] ?? 0) + 1;
        secondary++;
      }
    }
    if (direct > 0) {
      const header =
        requested.size > 0 ? `  matched on primary category (${direct}):` : `  by primary category:`;
      console.log(kleur.bold(header));
      for (const [cat, n] of Object.entries(directByCat).sort()) console.log(`    ${cat}: ${n}`);
    }
    if (secondary > 0) {
      console.log(
        kleur.bold(
          `  pulled in via secondary_categories / tags / slugs (${secondary}):`,
        ),
      );
      for (const [cat, n] of Object.entries(secondaryByCat).sort()) console.log(`    ${cat}: ${n}`);
    }
  });

function printMessages(label: string, messages: ChatMessage[]): void {
  for (const m of messages) {
    console.log("\n" + kleur.bold().cyan(`=== ${label}: ${m.role.toUpperCase()} ===`));
    if (typeof m.content === "string") {
      console.log(m.content);
      continue;
    }
    for (const part of m.content) {
      if (part.type === "text") console.log(part.text);
      else console.log(kleur.magenta(`[image: ${part.image_url.url.slice(0, 40)}… ${part.image_url.url.length} chars]`));
    }
  }
}

program
  .command("show-prompt")
  .description("Render and print the exact system + user prompts for one persona (no API call).")
  .argument("<taskPath>")
  .requiredOption("-p, --persona-slug <slug>", "Persona slug to render.")
  .option("--personas-root <path>", "Override personas root.")
  .action(async (taskPath: string, opts: { personaSlug: string; personasRoot?: string }) => {
    const any = await loadAnyTask(taskPath);
    if (isColdViewer(any)) {
      const panel = await loadFrozenPanel(any.panel.manifest, any.panel.set_sha256);
      const persona = panel.personas.find((p) => p.frontmatter.slug === opts.personaSlug);
      if (!persona) {
        console.error(kleur.red(`unknown persona slug in the frozen panel: ${opts.personaSlug}`));
        process.exit(1);
      }
      const { beats } = await loadBeats(any.artifact.path);
      console.log(kleur.bold().cyan("=== SYSTEM ==="));
      console.log(renderColdViewerSystemPrompt(persona));
      console.log("\n" + kleur.bold().cyan("=== USER (first beat; later beats are sent one per turn, see `simulate`) ==="));
      console.log(renderFirstTurn(beats, any.viewing));
      return;
    }
    const task = any;
    const personas = await loadAllPersonas(opts.personasRoot);
    const persona = personas.find((p) => p.frontmatter.slug === opts.personaSlug);
    if (!persona) {
      console.error(kleur.red(`unknown persona slug: ${opts.personaSlug}`));
      process.exit(1);
    }
    const artifact = await loadArtifact(task);
    if (task.artifact.kind === "landing_page") {
      const placeholder: GlanceFeedback = {
        what_is_it: "<pass-1 what_is_it>",
        for_whom: "<pass-1 for_whom>",
        first_click: "<pass-1 first_click>",
        gut_trust: 3,
        gut_reaction: "<pass-1 gut_reaction>",
        would_scroll: true,
      };
      printMessages("PASS 1 (glance)", buildGlanceMessages(persona, task, artifact));
      printMessages("PASS 2 (full)", buildLandingFullMessages(persona, task, artifact, placeholder).slice(1));
      return;
    }
    const system = renderSystemPrompt(persona, { kind: task.artifact.kind, title: task.artifact.title ?? null });
    const user = renderUserPrompt(persona, task, artifact.content);
    console.log(kleur.bold().cyan("=== SYSTEM ==="));
    console.log(system);
    console.log("\n" + kleur.bold().cyan("=== USER ==="));
    console.log(user);
  });

program
  .command("run")
  .description("Run an evaluation task end-to-end.")
  .argument("<taskPath>")
  .option("--limit <n>", "Cap persona count (for dev).", positiveIntArg)
  .option("--repeats <n>", "Override runner.repeats (samples per persona).", positiveIntArg)
  .option("--model <id>", "Override task.model.default.")
  .option("--reasoning-effort <level>", "low | medium | high | off")
  .option("--no-synthesis", "Skip the synthesis pass (default).")
  .option("--personas-root <path>", "Override personas root.")
  .option("--output-dir <path>", "Override output dir (default: ./runs).")
  .action(async (taskPath: string, opts: { limit?: number; repeats?: number; model?: string; reasoningEffort?: string; personasRoot?: string; outputDir?: string }) => {
    const any = await loadAnyTask(taskPath);
    if (isColdViewer(any)) {
      await runColdViewerCli(any, opts);
      return;
    }
    const loaded = any;
    const task: EvaluationTask =
      opts.repeats !== undefined ? { ...loaded, runner: { ...loaded.runner, repeats: opts.repeats } } : loaded;
    let artifact: LoadedArtifact;
    try {
      artifact = await loadArtifact(task);
    } catch (e) {
      console.error(kleur.red((e as Error).message));
      process.exit(1);
    }
    const personas = await loadAllPersonas(opts.personasRoot);
    const selection = opts.limit !== undefined ? { ...task.persona_selection, limit: opts.limit } : task.persona_selection;
    const selected = selectPersonas(personas, selection);
    if (selected.length === 0) {
      console.error(kleur.red("No personas matched selection."));
      process.exit(1);
    }
    const outBase = opts.outputDir ?? task.output.dir;
    await fs.mkdir(outBase, { recursive: true });
    const runDir = await createRunDir(task, outBase);
    console.log(kleur.green("run dir:") + ` ${runDir}`);
    console.log(
      kleur.green("personas:") + ` ${selected.length} × ${task.runner.repeats} samples  ` + kleur.green("model:") + ` ${opts.model ?? task.model.default}`,
    );

    let reasoningOverride: Record<string, unknown> | null = null;
    if (opts.reasoningEffort) {
      if (opts.reasoningEffort === "off") reasoningOverride = {};
      else if (["low", "medium", "high"].includes(opts.reasoningEffort)) {
        reasoningOverride = { effort: opts.reasoningEffort };
      } else {
        console.error(kleur.red(`invalid --reasoning-effort: ${opts.reasoningEffort}`));
        process.exit(1);
      }
    }

    let done = 0;
    const { successes, failures, manifest } = await runEvaluation({
      task,
      personas: selected,
      artifactContent: artifact.content,
      artifactImages: artifact.images,
      modelOverride: opts.model ?? null,
      reasoningOverride: reasoningOverride && Object.keys(reasoningOverride).length ? reasoningOverride : null,
      onPersonaResult: async (r) => {
        await writeResult(runDir, r.personaSlug, r.payload, !r.success, task.runner.repeats > 1 ? r.sample ?? 1 : null);
      },
      onProgress: (completed, total) => {
        done = completed;
        process.stdout.write(`\r${kleur.cyan(`querying personas... ${completed}/${total}`)}    `);
      },
    });
    process.stdout.write("\n");
    console.log(kleur.bold(`Done.`) + ` ${successes.length} successes / ${failures.length} failures`);

    const { aggPath, reportPath } = await writeRunOutputs(runDir, task, successes, failures, manifest);
    console.log(kleur.green("aggregate:") + ` ${aggPath}`);
    console.log(kleur.green("report:") + ` ${reportPath}`);
  });

// ---------------------------------------------------------------------------
// mode: cold_viewer
// ---------------------------------------------------------------------------

async function validateColdViewer(task: ColdViewerTask): Promise<void> {
  const { beats, sha256 } = await loadBeats(task.artifact.path);
  const panel = await loadFrozenPanel(task.panel.manifest, task.panel.set_sha256);
  console.log(kleur.green("✓ task valid") + `: ${task.name} (mode: cold_viewer)`);
  console.log(`  beats: ${task.artifact.path} (${beats.length} beats, ${beats[0]!.from}-${beats.at(-1)!.to}s, sha256 ${sha256.slice(0, 12)})`);
  console.log(`  viewing: ${JSON.stringify(task.viewing)}`);
  console.log(`  panel: ${panel.personas.length} frozen personas, set sha256 ${panel.setSha256.slice(0, 12)} (all files match)`);
  console.log(`  model.default: ${task.model.default}`);
}

function coldViewerCompleterFactory(task: ColdViewerTask, cliCwd: string): (model: string, temperature: number) => ColdViewerCompleter {
  let client: OpenRouterClient | null = null;
  return (model, temperature) => {
    const backend: JudgeBackend =
      task.model.provider === "claude-cli"
        ? {
            kind: "claude-cli",
            options: { model, effort: task.model.effort, timeoutMs: task.runner.timeout_seconds * 1000, cwd: cliCwd },
            imagePaths: new Map(),
          }
        : { kind: "openrouter", client: (client ??= new OpenRouterClient({ timeoutMs: task.runner.timeout_seconds * 1000 })) };
    return async (messages, maxTokens) => {
      const complete = makeCompleter(backend, null, {
        model,
        temperature,
        maxTokens,
        reasoning: resolveReasoning(task, null),
        provider: resolveProvider(task),
        responseFormat: "none",
        maxAttempts: task.runner.retry_max_attempts,
        retryPolicy: DEFAULT_RETRY_POLICY,
        retryStats: { rate_limited_429: 0, in_flight_402: 0, other: 0 },
      });
      const r = await complete(messages, task.runner.retry_max_attempts);
      return { text: r.text, usage: r.usage };
    };
  };
}

async function runColdViewerCli(task: ColdViewerTask, opts: { limit?: number; repeats?: number; model?: string; outputDir?: string }): Promise<void> {
  const t: ColdViewerTask = opts.repeats !== undefined ? { ...task, runner: { ...task.runner, repeats: opts.repeats } } : task;
  const { beats, sha256: beatsSha } = await loadBeats(t.artifact.path);
  const panel = await loadFrozenPanel(t.panel.manifest, t.panel.set_sha256);
  const outBase = opts.outputDir ?? t.output.dir;
  const stamp = new Date().toISOString().replace(/[:]/g, "-").replace(/\.\d+Z$/, "Z");
  const runDir = join(outBase, `${stamp}-${t.name}`);
  await fs.mkdir(join(runDir, "personas"), { recursive: true });
  console.log(kleur.green("run dir:") + ` ${runDir}  ` + kleur.green("mode:") + " cold_viewer");
  const { results, summary } = await runColdViewer({
    task: t,
    panel,
    beats,
    completerFor: coldViewerCompleterFactory(t, process.cwd()),
    modelOverride: opts.model ?? null,
    limit: opts.limit,
    onSeat: async (r) => {
      const base = t.runner.repeats > 1 ? `${r.persona_slug}.s${r.sample}` : r.persona_slug;
      await fs.writeFile(join(runDir, "personas", `${base}.json`), JSON.stringify(r, null, 2), "utf-8");
    },
    onProgress: (done, total) => process.stdout.write(`\r${kleur.cyan(`seats... ${done}/${total}`)}    `),
  });
  process.stdout.write("\n");
  const manifest = {
    mode: "cold_viewer",
    task_name: t.name,
    artifact_path: t.artifact.path,
    artifact_kind: t.artifact.kind,
    beats_sha256: beatsSha,
    n_beats: beats.length,
    viewing: t.viewing,
    panel_manifest: t.panel.manifest,
    panel_set_sha256: panel.setSha256,
    persona_files: panel.files,
    model_default: t.model.default,
    model_override: opts.model ?? null,
    model_provider: t.model.provider,
    temperature: t.model.temperature,
    repeats: t.runner.repeats,
    summary,
    note: "Every request sent is recorded under personas/<slug>.json calls[]. Raw responses are never rewritten.",
    completed_at: new Date().toISOString(),
  };
  await fs.writeFile(join(runDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf-8");
  await fs.writeFile(join(runDir, "report.md"), renderColdViewerReport(t, summary, results), "utf-8");
  const bad = summary.n_aborted + summary.n_answers_failed;
  console.log(
    (bad ? kleur.red().bold("Done with failures.") : kleur.bold("Done.")) +
      ` ${summary.n_seats} seats: ${summary.n_started} started, ${summary.n_aborted} aborted, ${summary.n_answers_failed} without valid answers. report: ${join(runDir, "report.md")}`,
  );
  if (bad) process.exitCode = 1;
}

program
  .command("simulate")
  .description("cold_viewer dry run: play one seat against a scripted stub (no API call) and print every request it would send.")
  .argument("<taskPath>")
  .requiredOption("-p, --persona-slug <slug>", "Persona slug from the frozen panel.")
  .option("--swipe-at <n>", "0-based beat index at which the stub swipes, or 'never'.", "never")
  .option("--out <file>", "Write the seat record (with every request) to this JSON file instead of stdout.")
  .action(async (taskPath: string, opts: { personaSlug: string; swipeAt: string; out?: string }) => {
    const task = await loadAnyTask(taskPath);
    if (!isColdViewer(task)) {
      console.error(kleur.red("simulate only applies to mode: cold_viewer tasks"));
      process.exit(1);
    }
    const panel = await loadFrozenPanel(task.panel.manifest, task.panel.set_sha256);
    const persona = panel.personas.find((p) => p.frontmatter.slug === opts.personaSlug);
    if (!persona) {
      console.error(kleur.red(`unknown persona slug in the frozen panel: ${opts.personaSlug}`));
      process.exit(1);
    }
    const swipeAt = opts.swipeAt === "never" ? null : Number(opts.swipeAt);
    if (swipeAt !== null && (!Number.isInteger(swipeAt) || swipeAt < 0)) {
      console.error(kleur.red(`--swipe-at must be a beat index >= 0 or 'never'`));
      process.exit(1);
    }
    const { beats } = await loadBeats(task.artifact.path);
    const r = await runColdViewerSeat({
      persona,
      beats,
      viewing: task.viewing,
      complete: scriptedCompleter(swipeAt),
      model: "stub",
      temperature: 0,
    });
    const out = JSON.stringify({ beats, swipe_at: swipeAt, ...r }, null, 2);
    if (opts.out) await fs.writeFile(opts.out, out, "utf-8");
    else console.log(out);
  });

/** manifest.json, aggregate.json and report.md for a finished run. */
async function writeRunOutputs(
  runDir: string,
  task: EvaluationTask,
  successes: PersonaResult[],
  failures: PersonaResult[],
  manifest: Record<string, unknown>,
): Promise<{ aggPath: string; reportPath: string }> {
  await fs.writeFile(join(runDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf-8");
  const successPayloads = successes.map((s) => s.payload as Record<string, unknown>);
  const failurePayloads = failures.map((f) => f.payload as Record<string, unknown>);
  const rubricNames = task.rubric.map((r) => r.name);
  const agg = aggregate(successPayloads as never, failurePayloads as never, rubricNames, task.extra_questions, task.artifact.glance_facts ?? null);
  const aggPath = join(runDir, "aggregate.json");
  await fs.writeFile(aggPath, JSON.stringify(agg, null, 2), "utf-8");
  const report = renderReport({
    taskName: task.name,
    artifactTitle: task.artifact.title ?? null,
    aggregate: agg,
    rubric: task.rubric,
    synthesis: null,
  });
  const reportPath = join(runDir, "report.md");
  await fs.writeFile(reportPath, report, "utf-8");
  return { aggPath, reportPath };
}

program
  .command("landing-critic")
  .description("Run one captured landing page past the standard judges (flash + mimo) and write critic.md / critic.json.")
  .argument("<captureDir>", "Dir written by scripts/capture-landing.ts (fold-1440.png, full-1440.png, outline.md, ...).")
  .option("--url <url>", "Page URL (shown to personas and in the header).")
  .option("--title <title>", "Page title for the header.")
  .option("--facts <json>", 'Fold facts to score recall against, e.g. \'{"price":"$19","trial":"3 days","platforms":["VS Code"],"account_required":false}\'.')
  .option("--prev <criticRunDir>", "A previous landing-critic run dir to compare against.")
  .option("--personas <category>", "Persona category (default: the standard file's selection, dev_audience).")
  .option("--standard <path>", "Standard rubric file (default: evaluations/landing-critic/standard.yaml in the project).")
  .option("--personas-root <path>", "Override personas root.")
  .option("--output-dir <path>", "Parent dir for the run (default: ./runs).", "runs")
  .action(
    async (
      captureArg: string,
      opts: { url?: string; title?: string; facts?: string; prev?: string; personas?: string; standard?: string; personasRoot?: string; outputDir: string },
    ) => {
      const captureDir = resolve(captureArg);
      const fail = (msg: string): never => {
        console.error(kleur.red(msg));
        process.exit(1);
      };
      let facts: GlanceFacts | null = null;
      if (opts.facts) {
        try {
          facts = GlanceFactsSchema.parse(JSON.parse(opts.facts));
        } catch (e) {
          fail(`invalid --facts: ${(e as Error).message}`);
        }
      }
      const prevDir = opts.prev ? resolve(opts.prev) : null;
      if (prevDir && !fsSync.existsSync(join(prevDir, "critic.json"))) fail(`--prev ${prevDir} is not a landing-critic run (no critic.json)`);

      const standardPath = resolve(opts.standard ?? join(findProjectRoot(), "evaluations/landing-critic/standard.yaml"));
      const standard = yaml.load(await fs.readFile(standardPath, "utf-8")) as Record<string, unknown>;
      if (opts.personas) standard.persona_selection = { categories: [opts.personas] };
      const rawTasks = buildTasks(standard, { captureDir, url: opts.url ?? null, title: opts.title ?? null, facts }, await fs.readdir(captureDir));

      const runDir = join(resolve(opts.outputDir), `${timestamp()}-landing-critic`);
      await fs.mkdir(join(runDir, "tasks"), { recursive: true });
      const allPersonas = await loadAllPersonas(opts.personasRoot);
      const judges = await Promise.all(
        Object.entries(rawTasks).map(async ([id, raw]) => {
          await fs.writeFile(join(runDir, "tasks", `${id}.yaml`), yaml.dump(raw, { lineWidth: 140 }), "utf-8");
          const task = EvaluationTaskSchema.parse(raw);
          const personas = selectPersonas(allPersonas, task.persona_selection);
          if (personas.length === 0) fail("No personas matched selection.");
          const dir = join(runDir, id);
          await fs.mkdir(join(dir, "personas"), { recursive: true });
          return { id, task, personas, dir, artifact: await loadArtifact(task) };
        }),
      );
      console.log(kleur.green("run dir:") + ` ${runDir}`);
      for (const j of judges) {
        console.log(`  ${j.id}: ${j.task.model.default}, ${j.personas.length} personas x ${j.task.runner.repeats} samples`);
      }

      const progress: Record<string, string> = {};
      const tAll = performance.now();
      // Each judge runs and writes its own outputs; one judge throwing must not cut the other short.
      const outcomes = await settleJudges(
        judges.map((j) => ({
          id: j.id,
          run: async () => {
            const t0 = performance.now();
            const out = await runEvaluation({
              task: j.task,
              personas: j.personas,
              artifactContent: j.artifact.content,
              artifactImages: j.artifact.images,
              onPersonaResult: async (r) => {
                await writeResult(j.dir, r.personaSlug, r.payload, !r.success, r.sample ?? 1);
              },
              onProgress: (done, total) => {
                progress[j.id] = `${j.id} ${done}/${total}`;
                process.stdout.write(`\r${kleur.cyan(Object.values(progress).join("  "))}    `);
              },
            });
            const wallS = (performance.now() - t0) / 1000;
            await writeRunOutputs(j.dir, j.task, out.successes, out.failures, { ...out.manifest, wall_s: wallS });
            return { j, out, wallS };
          },
        })),
      );
      const totalWallS = (performance.now() - tAll) / 1000;
      process.stdout.write("\n");

      const rejected = outcomes.filter((o) => !o.ok);
      for (const o of rejected) if (!o.ok) console.error(kleur.red(`judge ${o.id} crashed: ${o.error}`));
      const results = outcomes.flatMap((o) => (o.ok ? [o.value] : []));
      for (const r of results) console.log(`  ${r.j.id}: outputs in ${r.j.dir}`);
      if (rejected.length > 0) fail(`not writing critic.md: ${rejected.map((o) => o.id).join(", ")} did not finish`);
      const dead = zeroSuccessJudges(
        results.map((r) => ({ id: r.j.id, model: "", run_dir: r.j.dir, samples_ok: r.out.successes.length, samples_failed: r.out.failures.length, cost_usd: 0, wall_s: 0 })),
      );
      if (dead.length > 0) {
        for (const d of dead) console.error(kleur.red(`judge ${d.id}: 0 successful samples, ${d.failed} .error.json files`));
        fail("not writing critic.md: a judge produced no successful samples");
      }

      const runs = await Promise.all(results.map((r) => loadJudgeRun(r.j.id, r.j.dir)));
      const prevRuns = prevDir
        ? await Promise.all(judges.filter((j) => fsSync.existsSync(join(prevDir, j.id))).map((j) => loadJudgeRun(j.id, join(prevDir, j.id))))
        : null;
      for (const j of judges) {
        if (prevDir && !fsSync.existsSync(join(prevDir, j.id))) {
          console.warn(kleur.yellow(`--prev has no ${j.id}/ dir: no ${j.id} delta, JOINT is at most "weak"`));
        }
      }
      const task0 = judges[0]!.task;
      const critic = buildCritic(
        {
          title: opts.title ?? null,
          url: opts.url ?? null,
          capture_dir: captureDir,
          run_dir: runDir,
          prev_run_dir: prevDir,
          judges: results.map((r, i) => ({
            id: r.j.id,
            model: r.j.task.model.default,
            run_dir: r.j.dir,
            samples_ok: r.out.successes.length,
            samples_failed: r.out.failures.length,
            cost_usd: Math.round(runs[i]!.cost * 10000) / 10000,
            wall_s: Math.round(r.wallS * 10) / 10,
            retries: r.out.manifest.retries as Record<string, number> | undefined,
          })),
          total_wall_s: Math.round(totalWallS * 10) / 10,
        },
        task0.rubric,
        task0.extra_questions,
        runs,
        prevRuns,
      );
      await fs.writeFile(join(runDir, "critic.json"), JSON.stringify(critic, null, 2), "utf-8");
      await fs.writeFile(join(runDir, "critic.md"), renderCriticMd(critic), "utf-8");
      for (const m of critic.meta.judges) {
        console.log(`  ${m.id}: ${m.samples_ok}/${m.samples_ok + m.samples_failed} succeeded, $${m.cost_usd.toFixed(3)}, ${m.wall_s} s`);
      }
      console.log(`  total wall: ${critic.meta.total_wall_s} s`);
      console.log(kleur.green("critic:") + ` ${join(runDir, "critic.md")}`);
    },
  );

program
  .command("aggregate")
  .description("Re-aggregate an existing run.")
  .argument("<runDir>")
  .action(async (runDir: string) => {
    const manifestPath = join(runDir, "manifest.json");
    let manifest: Record<string, unknown>;
    try {
      manifest = JSON.parse(await fs.readFile(manifestPath, "utf-8"));
    } catch {
      console.error(kleur.red(`no manifest.json in ${runDir}`));
      process.exit(1);
    }
    const rubric = (manifest.rubric ?? []) as RubricItem[];
    const personasDir = join(runDir, "personas");
    const entries = await fs.readdir(personasDir);
    const successes: Record<string, unknown>[] = [];
    const failures: Record<string, unknown>[] = [];
    for (const f of entries.sort()) {
      if (!f.endsWith(".json")) continue;
      const data = JSON.parse(await fs.readFile(join(personasDir, f), "utf-8"));
      if (f.endsWith(".error.json")) failures.push(data);
      else successes.push(data);
    }
    const extraQuestions = (manifest.extra_questions ?? []) as ExtraQuestion[];
    const facts = (manifest.glance_facts ?? null) as GlanceFacts | null;
    const agg = aggregate(successes as never, failures as never, rubric.map((r) => r.name), extraQuestions, facts);
    await fs.writeFile(join(runDir, "aggregate.json"), JSON.stringify(agg, null, 2), "utf-8");
    const report = renderReport({
      taskName: String(manifest.task_name ?? "unknown"),
      artifactTitle: (manifest.artifact_title as string | null) ?? null,
      aggregate: agg,
      rubric,
      synthesis: null,
    });
    await fs.writeFile(join(runDir, "report.md"), report, "utf-8");
    console.log(kleur.green("aggregate:") + ` ${join(runDir, "aggregate.json")}`);
    console.log(kleur.green("report:") + ` ${join(runDir, "report.md")}`);
  });

async function copyDir(src: string, dest: string): Promise<number> {
  let count = 0;
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = join(src, entry.name);
    const destPath = join(dest, entry.name);
    if (entry.isDirectory()) {
      count += await copyDir(srcPath, destPath);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, destPath);
      count++;
    }
  }
  return count;
}

function discoverBundledSkills(bundledRoot: string): string[] {
  // Returns subdir names of bundledRoot that contain a SKILL.md.
  if (!fsSync.existsSync(bundledRoot) || !fsSync.statSync(bundledRoot).isDirectory()) {
    return [];
  }
  return fsSync
    .readdirSync(bundledRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fsSync.existsSync(join(bundledRoot, e.name, "SKILL.md")))
    .map((e) => e.name)
    .sort();
}

async function installSkillSet(
  bundledRoot: string,
  targetBase: string,
  label: string,
  force: boolean,
): Promise<number> {
  const skills = discoverBundledSkills(bundledRoot);
  if (skills.length === 0) {
    console.error(kleur.red(`${label}: no bundled skills found at ${bundledRoot}`));
    return 0;
  }
  console.log(kleur.bold(`${label}:`));
  let installedCount = 0;
  for (const skill of skills) {
    const src = join(bundledRoot, skill);
    const dest = join(targetBase, skill);
    if (fsSync.existsSync(dest) && !force) {
      console.log(kleur.yellow(`  ⚠ ${skill.padEnd(18)} skip — already exists at ${dest} (pass --force to overwrite)`));
      continue;
    }
    await copyDir(src, dest);
    console.log(kleur.green(`  ✓ ${skill.padEnd(18)}`) + kleur.dim(` → ${dest}`));
    installedCount++;
  }
  return installedCount;
}

program
  .command("install-skills")
  .description("Copy all bundled SKILL.md files into Claude Code and Codex CLI skill directories. Auto-discovers every skill shipped with this package.")
  .option("--claude-dir <path>", "Parent dir for Claude Code skills (one subdir per skill).", join(homedir(), ".claude/skills"))
  .option("--codex-dir <path>", "Parent dir for Codex CLI skills (one subdir per skill).", join(homedir(), ".codex/skills"))
  .option("--no-claude", "Skip installing Claude Code skills.")
  .option("--no-codex", "Skip installing Codex CLI skills.")
  .option("--force", "Overwrite existing skill files without prompting.")
  .action(async (opts: { claudeDir: string; codexDir: string; claude: boolean; codex: boolean; force: boolean }) => {
    const root = packageRoot();
    let claudeCount = 0;
    let codexCount = 0;
    if (opts.claude) claudeCount = await installSkillSet(join(root, "skills"), opts.claudeDir, "Claude", opts.force);
    if (opts.codex) codexCount = await installSkillSet(join(root, ".agents/skills"), opts.codexDir, "Codex", opts.force);
    const total = claudeCount + codexCount;
    if (total === 0) {
      console.log(kleur.dim("\nNo skills installed."));
      return;
    }
    const parts: string[] = [];
    if (opts.claude) parts.push(`${claudeCount} Claude`);
    if (opts.codex) parts.push(`${codexCount} Codex`);
    console.log(
      "\n" +
        kleur.bold(`Installed ${total} skill${total === 1 ? "" : "s"} (${parts.join(", ")}).`) +
        ` Set OPENROUTER_API_KEY, then try ${kleur.cyan("synth-personas list-personas")}.`,
    );
  });

program.parseAsync(process.argv).catch((e) => {
  console.error(kleur.red(`error: ${(e as Error).stack ?? (e as Error).message}`));
  process.exit(1);
});
