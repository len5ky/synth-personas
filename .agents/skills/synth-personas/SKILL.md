---
name: synth-personas
description:
  Gets panel feedback on an artifact (pitch deck, doc, proposal, landing page,
  ad script) by fanning out one LLM call per persona and aggregating the
  answers. The bundled library has 163 personas in 9 categories - named tech
  billionaires, VCs, angels, growth investors, tech media, podcasters,
  scientists and public intellectuals, plus composite developer-audience
  voices. Use when the user wants reactions "from a panel of", "as if from
  VCs/billionaires/tech media", asks "what would X think of this" across many
  viewpoints, wants a pitch or proposal scored, wants developer personas to
  critique a landing page, or wants to know whether strangers would understand
  an ad or hook. Do NOT use for single-persona roleplay, code review, or
  general feedback with no panel. For repeated scoring of one landing page
  across edits, use the landing-page-critic skill.
---

# synth-personas

`synth-personas` is a TypeScript CLI. A task YAML names the artifact, the personas and the model; `run` sends one request per persona (or several, see `runner.repeats`), writes each answer to disk as it returns, and aggregates everything into `report.md`.

## Pick the setup first

Decide this before writing any YAML. The wrong mode gives confident answers to the wrong question.

| The user wants to know | Use | Notes |
|---|---|---|
| What experts think of a pitch, doc or proposal: scores, objections, questions | `informed_critic` (the default; `mode` can be left out) with a markdown artifact | Named personas roleplay from their profiles and score your rubric. |
| How developers react to a landing page: layout, trust, buying intent | `informed_critic` with `artifact.kind: landing_page` | Needs screenshots from the capture script. Two calls per persona: a five-second glance at the fold, then the full page. |
| Whether one page got better after an edit | the `landing-page-critic` skill | Fixed rubric and two fixed judge models, paired deltas against the last run. |
| Whether a stranger scrolling a feed would understand an ad, hook or post and stop for it | `mode: cold_viewer` | No rubric. Needs personas written in the sparse template and a frozen panel; the bundled personas are refused. `evaluations/cold-viewer.example.yaml` ships with a small fictional panel (see below). |

A task whose `artifact.kind` is `sponsored_post`, `ad_script`, `hook` or `landing_first_screen` must set `mode` explicitly; leaving it out is a schema error.

## Prerequisites

1. The CLI: `npm i -g @sociosim/synth-personas-cli`. Inside a clone of <https://github.com/len5ky/synth-personas>, run `npm install && npm run build` and use `node packages/cli/dist/index.js` wherever this skill says `synth-personas`.
2. `OPENROUTER_API_KEY`, exported or in a `.env` in the directory you run from (the CLI reads `.env` from the current directory only). Not needed for `model.provider: claude-cli`, which calls the local `claude` binary instead (see Models).

If either is missing, say so and stop.

## Workflow

1. **See who is available** (no API calls):
   ```bash
   synth-personas list-personas
   synth-personas list-personas --category vcs
   ```
   Categories: `billionaires` (14), `vcs` (58), `angels` (20), `investors` (15), `media` (15), `podcasters` (12), `scientists` (12), `public_intellectuals` (7), `dev_audience` (10). The `dev_audience` entries are composite archetypes, not real people.

2. **Write the task.** Propose a rubric of 3-6 criteria, confirm it with the user, then write the YAML to a path they pick. Starting points in the repo: `evaluations/moonshot.yaml` and `evaluations/pitch-panel.yaml` (pitches), `evaluations/landing-panel.example.yaml` (landing page), `evaluations/cold-viewer.example.yaml` (cold viewer). Minimal informed_critic task:

   ```yaml
   name: my-pitch
   artifact:
     path: ./pitch.md            # relative to this YAML
     kind: pitch_deck
     title: My Pitch
   persona_selection:
     categories: [vcs, angels]
     limit: 20
   model:
     default: google/gemini-3-flash-preview   # any OpenRouter model id
   rubric:
     - name: novelty
       description: How new is this idea?
       scale: [1, 10]
       anchors:                  # optional: what a score looks like, shown to every persona
         "3": "Seen it many times."
         "9": "I have not seen this approach before."
     - { name: feasibility, description: "How realistic is execution?", scale: [1, 10] }
   extra_questions:
     - id: would_take_meeting
       prompt: Would you take a meeting?
       options: ["no", "maybe", "yes"]   # optional: forces one of these answers
   runner:
     repeats: 1                  # samples per persona; raise it to measure spread
   output:
     dir: ./runs
   ```

3. **Check before spending** (no API calls):
   ```bash
   synth-personas validate-task ./my-task.yaml
   synth-personas show-prompt ./my-task.yaml --persona-slug elon-musk
   ```
   `validate-task` lists which personas the selection resolves to. `show-prompt` prints the exact system and user prompts.

4. **Small run first**, then the full run once the user has looked at it:
   ```bash
   synth-personas run ./my-task.yaml --limit 3
   synth-personas run ./my-task.yaml
   ```
   Output lands in `<output.dir>/<UTC-timestamp>-<task-name>/`. Read `report.md` and give the user the highlights: score spread, the strongest objections, and quotes.

## Landing pages (`kind: landing_page`)

1. Capture the page from a clone of the repo: `npm run capture -- https://example.com/ evaluations/captures/example`. It writes `fold-1440.png`, `fold-390.png`, `full-1440.png`, `full-390.png` and `outline.md`. If Chromium is missing: `npx playwright-core install chromium`, or set `CHROMIUM_PATH`.
2. Copy `evaluations/landing-panel.example.yaml` and replace its placeholders. `artifact.images` needs at least the `fold_desktop` and `full_desktop` roles; `artifact.path` is the capture dir. `artifact.glance_facts` (price, trial, platforms, account_required) holds what the fold actually states; the report scores how many personas recalled each fact.
3. The model must accept image input.
4. To compare two versions, run one task per capture and then `npx tsx scripts/compare-landing-runs.ts <oldRunDir> <newRunDir> <oldCaptureDir> <newCaptureDir>`; `npx tsx scripts/outline-diff.ts <oldCaptureDir> <newCaptureDir>` lists the copy changes. `scripts/compare-judges.ts` and `scripts/judge-panel-summary.ts` compare judge models on the same runs.

## Cold viewer (`mode: cold_viewer`)

The ad is described as JSON beats (`from`, `to`, `screen`, `heard`). Each viewer sees one beat per request and answers `keep` or `swipe`; a swipe ends the exposure. The viewer then answers six fixed keys: `swipe_second`, `ad_for`, `what_it_does`, `price_or_offer`, `confusion` and `next_action` (`tap`, `maybe later` or `nothing`). The system prompt is neutral ("you are just a person on your phone"), with no rubric and no scores.

- `rubric`, `extra_questions` and `persona_selection` are schema errors in this mode. The panel comes from `panel.manifest` and is pinned by `panel.set_sha256`.
- Personas must use the sparse template: five labelled paragraphs (`Work and current workflow:`, `Tools and alternatives:`, `Pressures this month:`, `Channel habits:`, `Evidenced preferences:`), no headings, no sample quotes, no `style_notes`. The bundled 163 are written for critique and are refused here.
- `evaluations/cold-viewer.example.yaml` runs as shipped: its panel in `evaluations/cold-viewer/` is three fictional developer viewers (`cv-backend-dev`, `cv-frontend-lead`, `cv-student`) and a made-up 10-second ad in `beats.json`. Use it to show the user how the mode works. For their own ad, copy the task and the directory, rewrite `beats.json`, write viewers that match their audience, and refreeze `panel.manifest.json` and `panel.set_sha256` with the recipe in the task's comments.
- Dry run with no API call: `synth-personas simulate evaluations/cold-viewer.example.yaml -p cv-backend-dev --swipe-at 1 --out seat.json` records every request a seat would send.
- `run` exits nonzero if any seat aborted or ended without valid answers.

## Models

Set per task under `model`; a persona's `model_hints` overrides the task, and `run --model <id>` overrides both.

- `provider: openrouter` (default) takes any OpenRouter model id. Optional routing: `provider_order: [...]` and `allow_fallbacks: false` pin the upstream providers; `response_format` is `json_schema` (default, strict), `json_object` (JSON mode, for models that handle strict schemas badly) or `none`; `reasoning: { effort: low|medium|high }` or `reasoning: { enabled: false }`. `run --reasoning-effort low|medium|high` overrides the task's reasoning effort for one run.
- `provider: claude-cli` runs the local `claude -p` once per call, billed to the user's Claude subscription instead of OpenRouter. Set `default` to a Claude model id and `effort: medium` or `high`. `temperature` and `max_tokens` are ignored. Screenshots are passed as file paths, so they must sit under the directory you run from.
- 429s and OpenRouter's transient 402s are retried with backoff (`runner.retry_max_attempts`).

## Cost

A run costs about N personas × `repeats` × ~2k output tokens; landing_page tasks make two calls per sample. Measured for scale: one `landing-critic` page (60 samples over two cheap judge models) cost about $0.50. Confirm with the user before any run over 20 personas, and always do `--limit 3` first.

## After a run

- `synth-personas aggregate <run-dir>` rebuilds `aggregate.json` and `report.md` from the per-persona JSON without new calls (after an interrupted run, for example).
- Refusals and failed calls are written as `<slug>.error.json`, left out of the numbers and listed in the report.
- Results are synthetic: language models imitating people from public material. Present them as a hypothesis to check, not as evidence of what those people or real visitors think.

## Custom personas

Any command takes `--personas-root <dir>`, a directory laid out as `<dir>/<category>/<slug>.md` with the same frontmatter schema. Check a file with `synth-personas validate-persona <path>`. To write a new informed_critic persona from primary sources, use the create-persona skill.
