---
name: landing-page-critic
description: |
  Score one landing page with a fixed panel of 10 developer personas and two standard judge models, then compare against the previous iteration of the same page. Use it while iterating on a landing page to learn which scores moved (with confidence intervals) and what the personas want changed next. TRIGGER when the user asks to critique, score or A/B a landing page, "run the landing critic", or check whether a page edit helped. DO NOT use for pitch decks or docs (use synth-personas) or for real user research.
---

# landing-page-critic

One command runs a captured page past two judges in parallel and writes `critic.md`. With `--prev`, it also gives each metric a paired delta against the last run and a verdict.

## When to use

- You are editing a landing page and want to know whether the last change helped, hurt, or did nothing.
- You want concrete, persona-attributed complaints to steer the next edit.

For your own rubric, model or persona mix, copy `evaluations/landing-panel.example.yaml` and use `synth-personas run` instead (the `synth-personas` skill covers it). This skill is the fixed protocol, so runs stay comparable across iterations.

## Prerequisites

- `OPENROUTER_API_KEY` set, exported or in a `.env` in the directory you run from (the CLI reads `.env` from the current directory only).
- The `synth-personas` CLI: `npm i -g @sociosim/synth-personas-cli`, or inside a clone of the repo run `npm install && npm run build` and use `node packages/cli/dist/index.js` wherever this skill says `synth-personas`.
- A clone of <https://github.com/len5ky/synth-personas> for the capture step: the capture script and the standard rubric ship in the repo, not in the npm package.
- The standard rubric lives in `evaluations/landing-critic/standard.yaml` in the repo. Run from inside the repo and `landing-critic` finds it; anywhere else, pass `--standard <path to standard.yaml>`. It has 7 rubric items on 1-100, a buying-intent ladder and two free-text questions. Don't edit it between iterations or the deltas stop meaning anything.

## Protocol

1. **Capture** the page (desktop and phone fold, full page, DOM outline) from the repo root:
   ```bash
   npm run capture -- https://example.com/ evaluations/captures/example-v1
   ```
   This runs `scripts/capture-landing.ts` in headless Chromium and writes `fold-1440.png`, `fold-390.png`, `full-1440.png`, `full-390.png` and `outline.md`. If Chromium is missing, run `npx playwright-core install chromium` or set `CHROMIUM_PATH`.
2. **Fill the facts** from the fold screenshot (`fold-1440.png`). These are what a visitor should be able to read in five seconds, and glance recall is scored against them. Use only what is actually on the fold:
   ```json
   {"price":"$19 lifetime","trial":"3 days","platforms":["VS Code","Cursor"],"account_required":false}
   ```
   Leave out a key if the page doesn't state it.
3. **Run the critic**. The first run is the baseline:
   ```bash
   synth-personas landing-critic evaluations/captures/example-v1 \
     --url https://example.com/ --title "Example v1" --facts '<json>'
   ```
   On later iterations, add `--prev runs/<previous>-landing-critic`.
4. **Read `<runDir>/critic.md`**:
   - **Scoreboard**: each metric has a mean and 95% CI per judge. With `--prev` you also get a paired delta and a verdict per judge, plus a JOINT column. Rows where no judge detected a change are left out of the table and listed in one "N other metrics unchanged" line below it (`critic.json` keeps every row).
     - `confirmed up/down`: both judges moved the same way. Act on it.
     - `weak (<judge>)`: only one judge detected it. Treat it as a hint and look for the same thing in the rationales.
     - `conflict`: the judges moved in opposite directions. Treat it as noise.
     - `none`: no detectable change at this sample size.
     - If the previous run has no dir for one judge, that judge gets no delta and JOINT is at most `weak`. The header names the missing judge.
   - If a judge ends with zero successful samples, the command exits 1 and writes no `critic.md` or `critic.json`. It prints the judge and its `.error.json` count, and the other judge's run is kept in its own dir. Fix the cause and rerun. Partial failures are allowed; the header shows succeeded/total per judge.
   - **Fix next**: the three lowest rubric items (each judge normalized to 0-1, then averaged), each with the harshest rationales, one per persona.
   - **Persona voices**: one line per persona, for tone and for issues the rubric doesn't cover.
   - **Judge disagreements**: metrics where the verdicts differ.

Then edit the page, capture it into a new dir, and rerun with `--prev` pointing at the last run. Change one thing per iteration when you can, so a confirmed delta has one cause.

## Standard judges

Both judges see the same 10 `dev_audience` personas. Every sample is in flight at once. Retries absorb 429s and OpenRouter's transient in-flight 402s.

| judge | model | samples succeeded | measured wall time | measured cost per page |
|---|---|---|---|---|
| flash | google/gemini-3.8-flash (strict JSON schema) | 19/20 and 20/20 | 38 s and 45 s | $0.43 and $0.45 |
| mimo | xiaomi/mimo-v2.5 (JSON mode, Xiaomi/StreamLake, reasoning off) | 40/40 and 40/40 | 87 s and 91 s | $0.06 and $0.05 |
| both | run concurrently | 59/60 and 60/60 | 87 s and 91 s total | about $0.50 |

Measured on 2026-09-25 on two captures of one product page (old page, then new page with `--prev`). Both judges ran concurrently, with no 402 or 429 retries. The one flash failure was an empty reply in the full pass. Both judges wrote `thoughts` first in every sample and in both passes. The tasks each run actually used are saved in `<runDir>/tasks/{flash,mimo}.yaml`. Per-judge raw results are in `<runDir>/{flash,mimo}/` (same layout as `run`, so `synth-personas aggregate` and `scripts/compare-judges.ts` work on them).

## What the numbers are, and aren't

- These compare **judge models role-playing personas**, not real users. A confirmed delta means both judges reacted to the change. It does not mean visitors will.
- CIs are over the 10 persona means. With 10 personas, deltas smaller than about 5 points on a 1-100 item are usually `none`.
- Recall rows score the glance answers against the `--facts` of the same run. If the facts change between runs, the recall delta mixes the page change with the fact change.

## Output files

- `critic.md`: the report above.
- `critic.json`: the same numbers (scoreboard rows, fix-next, voices, run metadata including wall time, cost and retries per judge).
- `tasks/`, `flash/`, `mimo/`: the generated tasks and each judge's full run.
