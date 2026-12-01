# synth-personas

synth-personas sends your pitch, doc or landing page to a panel of simulated people, one LLM call per persona, and collects their scores and objections into a single report. The bundled library has 163 personas in 9 categories. Most are specific public figures (Elon Musk, Sam Altman, Marc Andreessen, Naval Ravikant, Kara Swisher, Lex Fridman, Demis Hassabis, Tyler Cowen and about 150 more), each written up from their own 2024-2026 blog posts, podcasts, talks and interviews so the model argues from that person's actual positions instead of a generic "VC" voice.

It is a model doing impressions. Treat what comes back as a list of objections to check, not as a forecast of what those people would say.

> **Hosted example:** <https://mockinvestor.com> runs a deck past the full panel in the browser and streams the reactions live.

## New in 0.3.0

- **Two task modes.** `informed_critic` is the original expert critique with a rubric. `cold_viewer` asks a different question: would a stranger scrolling a feed understand this ad and stop for it?
- **Landing pages.** A new `landing_page` artifact kind takes screenshots. Each persona first glances at the fold for "five seconds", then sees the full page. `npm run capture` takes the screenshots in headless Chromium.
- **`synth-personas landing-critic`** runs one captured page past a standard rubric and two judge models, and with `--prev` tells you which scores moved since the last version.
- **`synth-personas simulate`**, a no-cost dry run for cold_viewer tasks.
- **A claude-cli provider** that runs each call through your local `claude` binary and bills it to your Claude subscription instead of OpenRouter.
- **More task options:** score anchors in the rubric, forced-choice questions, several samples per persona (`runner.repeats`, `run --repeats`), OpenRouter provider routing and response-format control.
- **Comparison scripts** in `scripts/` for landing-page runs, judge models and copy changes.
- **Sturdier retries.** Rate limits (429) and OpenRouter's transient 402s are retried with backoff instead of failing the persona.

Task files from 0.2.1 still run as before, unless their `artifact.kind` is one of the four marketing kinds listed under [Pick the setup](#pick-the-setup); those now have to name a mode.

---

## Get started

You need an [OpenRouter](https://openrouter.ai/) API key and Node.js 20.10 or newer. If you use Claude Code or Codex CLI, you can skip the rest of this section: give it this repo's URL and your pitch, ask for panel feedback, and it will do the setup, ask for the key and write the task file.

By hand, clone the repo. That gets you the example tasks, the landing rubric and the scripts, which the npm package leaves out:

```bash
git clone https://github.com/len5ky/synth-personas
cd synth-personas
npm install
npm run build
alias synth-personas="node $PWD/packages/cli/dist/index.js"
echo "OPENROUTER_API_KEY=sk-or-..." > .env

synth-personas run evaluations/moonshot.yaml --limit 3
```

That runs three personas and writes `runs/<timestamp>-moonshot-2026/report.md`. The alias is only a shortcut: `npm run cli -- <args>` from the repo root runs the same command. The CLI only reads `.env` from the directory you're in, so stay at the repo root or export the key.

To try your own pitch, copy `evaluations/moonshot.yaml`, point `artifact.path` at your markdown file and rewrite the rubric. `evaluations/pitch-panel.yaml` is a second example that sends a pitch to every category except `dev_audience`.

Without a clone, the npm package carries the CLI, all 163 personas and the skills:

```bash
npm install -g @sociosim/synth-personas-cli
synth-personas install-skills          # optional: adds the skills to ~/.claude/skills and ~/.codex/skills
synth-personas list-personas | head
```

---

## Persona library

| Category | Count | Examples (full list: `synth-personas list-personas`) |
| --- | --- | --- |
| `billionaires` | 14 | Elon Musk, Sam Altman, Jeff Bezos, Bill Gates, Mark Zuckerberg, Jensen Huang, Patrick Collison, Brian Chesky, Tobi Lütke |
| `vcs` | 58 | Marc Andreessen, Ben Horowitz, Peter Thiel, Reid Hoffman, Bill Gurley, Fred Wilson, Vinod Khosla, Elad Gil, Sarah Tavel, Andrew Chen |
| `angels` | 20 | Nat Friedman, Daniel Gross, Lachy Groom, Cyan Banister, Jack Altman, Lenny Rachitsky, Sahil Lavingia |
| `investors` | 15 | Brad Gerstner, Cathie Wood, Howard Marks, Philippe Laffont and other growth and crossover investors |
| `media` | 15 | Kara Swisher, Casey Newton, Nilay Patel, Ben Thompson, Matt Levine, Eric Newcomer, Packy McCormick |
| `podcasters` | 12 | Lex Fridman, Naval Ravikant, Joe Rogan, Dwarkesh Patel, Chamath Palihapitiya, David Sacks, Jason Calacanis, the *Acquired* hosts |
| `scientists` | 12 | Demis Hassabis, Geoffrey Hinton, Yann LeCun, Fei-Fei Li, Andrej Karpathy, Jeff Dean, Stephen Wolfram, George Church |
| `public_intellectuals` | 7 | Tyler Cowen, Ezra Klein, Sam Harris, Bari Weiss, Balaji Srinivasan, Eliezer Yudkowsky |
| `dev_audience` | 10 | HN skeptic, indie hacker, ML research engineer, Claude Code daily driver, enterprise evaluator, LocalLLaMA power user |

Two kinds of entry break the "real person" rule. The ten `dev_audience` personas are composites, because developers don't have one spokesperson, and the landing-page tools use them by default. Three media entries (The Verge, WIRED, The Information) are publications whose house voice is better known than any byline.

---

## Pick the setup

| You want to know | Use |
| --- | --- |
| What investors, founders or journalists think of a pitch, doc or proposal | an `informed_critic` task (the default) with a markdown artifact |
| How developers react to a landing page: clarity, trust, buying intent | an `informed_critic` task with `artifact.kind: landing_page` |
| Whether your last edit to a landing page helped | `synth-personas landing-critic` |
| Whether a stranger in a feed would understand an ad, hook or post and stop for it | a `mode: cold_viewer` task |

A task whose `artifact.kind` is `sponsored_post`, `ad_script`, `hook` or `landing_first_screen` has to say which mode it means. Leaving `mode` out is a schema error for those kinds; every other kind defaults to `informed_critic`.

## Writing a task

```yaml
name: my-pitch
artifact:
  path: ./pitch.md                # relative to this YAML
  kind: pitch_deck
  title: My Pitch
persona_selection:
  categories: [vcs, angels]       # also: tags_any, tags_all, include_slugs, exclude_slugs
  limit: 20
model:
  default: google/gemini-3-flash-preview
rubric:
  - name: novelty
    description: How new is this idea?
    scale: [1, 10]
    anchors:                      # optional; every persona sees what a 3 and a 9 mean
      "3": "Seen it many times."
      "9": "I have not seen this approach before."
  - { name: feasibility, description: "How realistic is execution?", scale: [1, 10] }
extra_questions:
  - id: would_take_meeting
    prompt: Would you take a meeting?
    options: ["no", "maybe", "yes"]  # optional; the answer must be one of these
runner:
  concurrency: 10
  repeats: 1                      # samples per persona
output:
  dir: ./runs
```

Check it before you spend anything. `validate-task` shows which personas the selection picks, and `show-prompt` prints the exact prompts one persona will get:

```bash
synth-personas validate-task ./my-pitch.yaml
synth-personas show-prompt ./my-pitch.yaml --persona-slug marc-andreessen
synth-personas run ./my-pitch.yaml --limit 3
synth-personas run ./my-pitch.yaml
```

Anchors are worth the extra lines. Without them one model's 7 is another model's 5, and scores from different runs don't line up.

## Landing pages

Most landing pages render with JavaScript, so the page has to be captured in a real browser first:

```bash
npm run capture -- https://example.com/ evaluations/captures/example
```

That writes `fold-1440.png` and `fold-390.png` (desktop and phone, above the fold), `full-1440.png` and `full-390.png` (whole page) and `outline.md` (title, headings, links and buttons, the first 300 words). If Playwright can't find Chromium, run `npx playwright-core install chromium` or set `CHROMIUM_PATH`.

Then copy `evaluations/landing-panel.example.yaml`, fill in its placeholders and run it. It points at the capture above and asks the 10 `dev_audience` personas to score seven things, from first-glance clarity to mobile fit. Each persona answers in two passes. The first sees only the fold screenshots and says what the product is, who it's for, where they'd click and whether they'd scroll. The second sees the full page and the outline, gets its own first answers quoted back, and fills in the rubric. Put what the fold actually says about price, trial, platforms and sign-up under `artifact.glance_facts`, and the report counts how many personas read each one correctly. Use a model that accepts images.

To compare two versions of a page, capture each into its own directory, run one task per capture, then:

```bash
npx tsx scripts/compare-landing-runs.ts <oldRunDir> <newRunDir> <oldCaptureDir> <newCaptureDir>
npx tsx scripts/outline-diff.ts <oldCaptureDir> <newCaptureDir>
```

The first counts a difference only when the 95% interval of the per-persona change excludes zero. The second lists what changed in the copy.

## landing-critic

For iterating on one page, `landing-critic` fixes everything except the page, so runs stay comparable:

```bash
synth-personas landing-critic evaluations/captures/example \
  --url https://example.com/ --title "Example v1" \
  --facts '{"price":"$19","trial":"3 days","platforms":["VS Code"],"account_required":false}'

# after the next edit and capture
synth-personas landing-critic evaluations/captures/example-v2 \
  --url https://example.com/ --title "Example v2" --facts '<same json>' \
  --prev runs/<previous>-landing-critic
```

It reads the standard rubric from `evaluations/landing-critic/standard.yaml` (seven items on a 1-100 scale, a buying-intent ladder, two open questions) and runs it with two judge models at once: `google/gemini-3.8-flash` and `xiaomi/mimo-v2.5`, 2 and 4 samples per persona. Outside the repo, pass `--standard <path>`. `--personas <category>` swaps the panel and `--output-dir` moves the run.

The result is `runs/<timestamp>-landing-critic/critic.md`, with `critic.json` next to it. Each metric gets a mean with a 95% interval per judge. With `--prev` you also get a paired change per judge and a joint verdict: `confirmed` when both judges moved the same way, `weak` when only one did, `conflict` when they disagree. Below the table are the three weakest rubric items with the harshest comments, and one line from each persona. Measured on two captures in September 2026, the two judges together cost about $0.50 per page and finished in about 90 seconds. If a judge returns no usable samples, the command exits 1 and writes no `critic.md`.

With ten personas, a change of less than about 5 points on the 1-100 scale usually shows up as no change. Change one thing per iteration if you want to know which edit did it.

## Cold viewer

`mode: cold_viewer` drops the rubric and the expert framing. The ad is written as JSON beats (`from`, `to`, `screen`, `heard`), and each viewer sees one beat per request and answers `keep` or `swipe`. A swipe ends it. Then they say what the ad was for, what the product does, any price or offer, what confused them, and whether they'd tap. The system prompt tells them they are just someone on their phone and nobody asked for a review.

This mode needs personas written differently. A cold viewer is five short labelled paragraphs about someone's work, tools, pressures this month, feed habits and evidenced preferences, with no headings and no sample quotes. The bundled 163 are written for critique, and the runner refuses them here. The panel is frozen in a manifest with a hash per file, and the task pins the hash of the whole set; editing, adding or reordering a persona after that refuses the run.

`evaluations/cold-viewer.example.yaml` runs as shipped. Its panel in `evaluations/cold-viewer/` is three fictional developers (a startup backend developer, an agency frontend lead, a student who freelances) watching a made-up 10-second ad. The first two commands below need no API key:

```bash
synth-personas validate-task evaluations/cold-viewer.example.yaml
synth-personas simulate evaluations/cold-viewer.example.yaml -p cv-backend-dev --swipe-at 1 --out seat.json
synth-personas run evaluations/cold-viewer.example.yaml
```

For your own ad, copy the task and the directory, rewrite the beats and the viewers, and refreeze. The steps are in the task's comments.

`simulate` makes no API call. It plays one seat against a stub and saves every request, so you can check that no request shows a beat the viewer hasn't reached yet.

## Models and providers

The model is set per task in `model.default`. A persona can override it with `model_hints` in its frontmatter, and `run --model <id>` overrides both.

With the default provider, `openrouter`, any OpenRouter model id works, and a few more fields are available:

```yaml
model:
  default: xiaomi/mimo-v2.5
  provider_order: [Xiaomi, StreamLake]   # which upstream providers to use, in order
  allow_fallbacks: false                 # never route anywhere else
  response_format: json_object           # json_schema (default) | json_object | none
  reasoning: { enabled: false }          # or { effort: low | medium | high }
```

`json_schema` asks the provider for strict structured output. Some models get slow or fail on it, and `json_object` (JSON mode, schema in the prompt) is the fallback. `run --reasoning-effort low|medium|high` overrides the effort for one run.

`provider: claude-cli` runs each call through `claude -p` on your machine, so it bills to your Claude subscription and needs no OpenRouter key:

```yaml
model:
  provider: claude-cli
  default: <a Claude model id>
  effort: medium                         # medium | high
```

`temperature` and `max_tokens` are ignored with this provider. Screenshots reach Claude as file paths it opens itself, so they must sit under the directory you run from. `npx tsx scripts/claude-usage.ts` records how much of your subscription quota is used, to run before and after a panel.

## All CLI commands

```bash
synth-personas list-personas [--category <name>] [--tag <tag>]
synth-personas validate-persona <path>
synth-personas validate-task <task.yaml>
synth-personas show-prompt <task.yaml> --persona-slug <slug>
synth-personas run <task.yaml> [--limit <n>] [--repeats <n>] [--model <id>] [--reasoning-effort <level>] [--output-dir <dir>]
synth-personas simulate <task.yaml> -p <slug> [--swipe-at <n>] [--out <file>]          # cold_viewer only
synth-personas landing-critic <captureDir> [--url <url>] [--title <title>] [--facts <json>] [--prev <runDir>] [--standard <path>]
synth-personas aggregate <runDir>
synth-personas install-skills [--claude-dir <path>] [--codex-dir <path>] [--no-claude] [--no-codex] [--force]
```

`list-personas`, `validate-task`, `show-prompt`, `run` and `landing-critic` also take `--personas-root <dir>`. `synth-personas <command> --help` lists every option.

## Scripts

These ship in the repo, not the npm package. Run them from the repo root with `npx tsx scripts/<name>.ts`. The usage line is at the top of each file.

| Script | What it does |
| --- | --- |
| `capture-landing.ts` | Screenshots and outline of a page (`npm run capture -- <url> <outDir>`) |
| `compare-landing-runs.ts` | Old page vs new page from two `landing_page` runs, paired by persona |
| `outline-diff.ts` | What changed in the copy between two captures |
| `compare-judges.ts` | Two judge models on the same page: rank order, shares, speed, verdicts |
| `judge-panel-summary.ts` | Several judges side by side on one old-vs-new experiment |
| `claude-usage.ts` | Snapshot of your Claude subscription usage, for the claude-cli provider |

## Configuration

| Setting | Where | Notes |
| --- | --- | --- |
| API key | `OPENROUTER_API_KEY`, exported or in `./.env` | Not needed with `provider: claude-cli` |
| Model | `model.default` in the task | Persona `model_hints` overrides it, `run --model` overrides both |
| Samples per persona | `runner.repeats` or `run --repeats` | Default 1 |
| Concurrency | `runner.concurrency` | Default 10 requests in flight per task |
| Retries | `runner.retry_max_attempts` | Default 5; covers 429s and transient 402s |
| Personas | `--personas-root <dir>` or `SYNTH_PERSONA_PERSONAS_ROOT` | Defaults to the bundled library |

A full run costs roughly personas × samples × 2k output tokens, and `landing_page` tasks make two calls per sample. Start every new task with `--limit 3`.

To use your own personas, point `--personas-root` at a directory laid out as `<root>/<category>/<slug>.md` with the same frontmatter as the bundled files.

## Output and failures

```
runs/<UTC-timestamp>-<task-name>/
  manifest.json          # task snapshot, success and failure counts, retries
  personas/<slug>.json   # one per persona (<slug>.s<n>.json when repeats > 1)
  personas/<slug>.error.json
  aggregate.json         # per-rubric statistics, by category, quotes
  report.md              # read this one
```

Each answer is written as it arrives, so a Ctrl-C or a few failed calls still leave usable output. `synth-personas aggregate <runDir>` rebuilds the report from whatever is on disk without new calls. Refusals ("As an AI, I can't roleplay…") are saved as `.error.json`, kept out of the numbers and listed in the report.

## Skills for Claude Code and Codex CLI

`synth-personas install-skills` copies three skills into `~/.claude/skills/` and `~/.codex/skills/`:

- **`synth-personas`** picks the right setup for what you ask, writes and checks the task, runs a small test and then the panel. It triggers on requests like *"what would VCs think of this pitch?"* or *"would people get this ad?"*.
- **`landing-page-critic`** runs the capture, `landing-critic`, `--prev` loop while you edit a landing page and reads the verdicts back to you.
- **`create-persona`** writes a new persona from primary sources: picks the category and slug, researches 2024-2026 material, writes the nine sections with traceable quotes, and validates the file. Try *"add a persona for &lt;name&gt;"*.

## Contributing personas

Use the `create-persona` skill, or by hand:

1. Copy `assets/personas/_TEMPLATE.md` to `assets/personas/<category>/<slug>.md`.
2. Fill in the frontmatter (`name`, `slug`, `category`, `last_updated` at minimum) and the nine body sections: Background, Worldview, What excites them, What turns them off, Communication style, Famous positions, Sample quotes, When evaluating a moonshot pitch, Failure modes when roleplaying.
3. `synth-personas validate-persona assets/personas/<category>/<slug>.md`
4. Open a pull request.

## Repository layout

```
.
├── packages/
│   ├── core/                  # @sociosim/synth-personas-core, the evaluation engine
│   └── cli/                   # @sociosim/synth-personas-cli
│       └── scripts/prepack.mjs
├── assets/personas/           # the persona library (edit here)
├── evaluations/               # example tasks and the landing-critic standard rubric
├── scripts/                   # capture and comparison scripts
├── skills/                    # Claude Code skills
└── .agents/skills/            # Codex CLI skills
```

Personas and skills have one home, at the repo root. `packages/cli/{assets,skills,.agents}/` are copies that `prepack.mjs` makes on `npm install`, `npm pack` and `npm publish` so the tarball carries them; they are gitignored and get overwritten, so edit the root copies.

## Acknowledgements

Inspired by [sociosim.org](https://sociosim.org), an earlier experiment with simulated social agents that first treated real people's public personas as a structured evaluation panel.

## License

MIT.
