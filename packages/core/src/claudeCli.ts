import { spawn } from "node:child_process";
import type { ChatMessage } from "./client.js";

/**
 * Judge backend that runs the local Claude Code CLI (`claude -p`) once per
 * call, so calls bill to the Claude subscription instead of OpenRouter.
 * Images can't be piped in, so image parts become file paths the model opens
 * with the Read tool (the only tool it gets).
 */

export type ClaudeEffort = "medium" | "high";

export interface ClaudeCliOptions {
  model: string;
  effort: ClaudeEffort;
  /** Per-call timeout; the call is retried once on timeout or CLI error. */
  timeoutMs: number;
  /** Working dir for the subprocess; screenshot paths must sit under it so Read needs no prompt. */
  cwd: string;
  binary?: string;
  /** After SIGTERM on timeout, wait this long before SIGKILL of the process group (default 5000). */
  killGraceMs?: number;
  /** After the child exits, wait this long for descendants to release its stdio (default 2000). */
  drainMs?: number;
}

export interface ClaudeCliResult {
  /** The structured output as JSON text when --json-schema was honoured, else the raw result text. */
  text: string;
  /** Normalized for the aggregator: prompt/completion tokens and cost, plus the CLI's own fields. */
  usage: Record<string, unknown>;
  wallMs: number;
  attempts: number;
}

export class ClaudeCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeCliError";
  }
}

/** Env vars that would make the child think it is part of this session. */
const PARENT_SESSION_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
];

export function childEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const k of PARENT_SESSION_VARS) delete env[k];
  return env;
}

export function buildClaudeCliArgs(opts: ClaudeCliOptions, system: string, schema: unknown | null): string[] {
  if ((opts.effort as string) === "low" || (opts.effort as string) === "max") {
    throw new ClaudeCliError(`effort ${opts.effort} is not allowed for the claude-cli judge`);
  }
  const args = [
    "-p",
    "--model", opts.model,
    "--effort", opts.effort,
    "--output-format", "json",
    "--system-prompt", system,
    "--tools", "Read",
    "--allowedTools", "Read",
    "--permission-prompts", "none",
    "--no-session-persistence",
    "--safe-mode",
  ];
  if (schema != null) args.push("--json-schema", JSON.stringify(schema));
  return args;
}

const IMAGE_NOTE =
  "The screenshots below are PNG files on disk. Open every one with the Read tool before you answer; Read is the only tool you have and you must not use it for anything else. Your final answer is the JSON object only.";

/**
 * Flatten chat messages into (system, prompt) for `claude -p`. Image parts
 * become file paths looked up by data URL in `imagePaths`.
 */
export function renderCliPrompt(
  messages: ChatMessage[],
  imagePaths: ReadonlyMap<string, string>,
): { system: string; prompt: string } {
  const systemParts: string[] = [];
  const turns: Array<{ role: "user" | "assistant"; text: string }> = [];
  let sawImage = false;
  for (const m of messages) {
    let text: string;
    if (typeof m.content === "string") text = m.content;
    else {
      text = m.content
        .map((p) => {
          if (p.type === "text") return p.text;
          const path = imagePaths.get(p.image_url.url);
          if (!path) throw new ClaudeCliError("image part has no file path; claude-cli needs images on disk");
          sawImage = true;
          return `[Screenshot file: ${path}]`;
        })
        .join("\n\n");
    }
    if (m.role === "system") systemParts.push(text);
    else turns.push({ role: m.role, text });
  }
  const body =
    turns.length === 1
      ? turns[0]!.text
      : turns.map((t) => `<<<${t.role === "user" ? "USER" : "YOUR PREVIOUS REPLY"}>>>\n${t.text}`).join("\n\n");
  return { system: systemParts.join("\n\n"), prompt: sawImage ? `${IMAGE_NOTE}\n\n${body}` : body };
}

interface CliJson {
  is_error?: boolean;
  subtype?: string;
  result?: string;
  structured_output?: unknown;
  total_cost_usd?: number;
  duration_ms?: number;
  duration_api_ms?: number;
  num_turns?: number;
  usage?: Record<string, unknown>;
  modelUsage?: Record<string, unknown>;
  permission_denials?: unknown[];
}

function num(v: unknown): number {
  return typeof v === "number" ? v : 0;
}

export function normalizeCliUsage(out: CliJson, wallMs: number): Record<string, unknown> {
  const u = out.usage ?? {};
  const input = num(u.input_tokens);
  const cacheCreate = num(u.cache_creation_input_tokens);
  const cacheRead = num(u.cache_read_input_tokens);
  const output = num(u.output_tokens);
  return {
    prompt_tokens: input + cacheCreate + cacheRead,
    completion_tokens: output,
    total_tokens: input + cacheCreate + cacheRead + output,
    cost: num(out.total_cost_usd),
    input_tokens: input,
    cache_creation_input_tokens: cacheCreate,
    cache_read_input_tokens: cacheRead,
    output_tokens: output,
    thinking_tokens: num((u.output_tokens_details as Record<string, unknown> | undefined)?.thinking_tokens),
    num_turns: num(out.num_turns),
    duration_ms: num(out.duration_ms),
    duration_api_ms: num(out.duration_api_ms),
    wall_ms: wallMs,
    cli_calls: 1,
    model_usage: out.modelUsage ?? null,
  };
}

function runOnce(
  opts: ClaudeCliOptions,
  args: string[],
  prompt: string,
): Promise<{ stdout: string; stderr: string; code: number | null; timedOut: boolean }> {
  const graceMs = opts.killGraceMs ?? 5000;
  const drainMs = opts.drainMs ?? 2000;
  return new Promise((resolve, reject) => {
    // Own process group, so a timeout can kill descendants that inherited our pipes.
    const child = spawn(opts.binary ?? "claude", args, { cwd: opts.cwd, env: childEnv(), stdio: ["pipe", "pipe", "pipe"], detached: true });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let exitCode: number | null = null;
    const timers: NodeJS.Timeout[] = [];
    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        // group already gone
      }
    };
    const settle = () => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      // Leftover descendants would keep our pipes open; kill them and stop reading.
      killGroup("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin.destroy();
      resolve({ stdout, stderr, code: exitCode, timedOut });
    };
    timers.push(
      setTimeout(() => {
        timedOut = true;
        killGroup("SIGTERM");
        timers.push(setTimeout(settle, graceMs));
      }, opts.timeoutMs),
    );
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    // A child that exits before reading stdin makes the write fail with EPIPE. That attempt then
    // fails on its exit code and output like any other, instead of crashing the process.
    for (const s of [child.stdin, child.stdout, child.stderr]) {
      s.on("error", (e: Error) => (stderr += `\n[stream error: ${e.message}]`));
    }
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      reject(new ClaudeCliError(`failed to start claude: ${e.message}`));
    });
    child.on("exit", (code) => {
      exitCode = code;
      // 'close' waits for every holder of the pipes; give descendants a bounded drain.
      timers.push(setTimeout(settle, drainMs));
    });
    child.on("close", (code) => {
      if (exitCode === null) exitCode = code;
      settle();
    });
    child.stdin.end(prompt);
  });
}

/** One `claude -p` call with one retry on timeout, non-zero exit, or an error result. */
export async function claudeCliCall(
  opts: ClaudeCliOptions,
  messages: ChatMessage[],
  schema: unknown | null,
  imagePaths: ReadonlyMap<string, string>,
): Promise<ClaudeCliResult> {
  const { system, prompt } = renderCliPrompt(messages, imagePaths);
  const args = buildClaudeCliArgs(opts, system, schema);
  let lastError = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    const t0 = Date.now();
    const r = await runOnce(opts, args, prompt);
    const wallMs = Date.now() - t0;
    if (r.timedOut) {
      lastError = `timed out after ${opts.timeoutMs} ms`;
      continue;
    }
    let out: CliJson;
    try {
      out = JSON.parse(r.stdout) as CliJson;
    } catch {
      lastError = `exit ${r.code}; unparseable CLI output: ${r.stdout.slice(0, 200)} ${r.stderr.slice(0, 300)}`;
      continue;
    }
    if (out.is_error || r.code !== 0) {
      lastError = `exit ${r.code}; ${out.subtype ?? "error"}: ${String(out.result ?? "").slice(0, 300)}`;
      continue;
    }
    const text = out.structured_output != null ? JSON.stringify(out.structured_output) : String(out.result ?? "");
    const usage = normalizeCliUsage(out, wallMs);
    if (attempt > 1) usage.retried = true;
    return { text, usage, wallMs, attempts: attempt };
  }
  throw new ClaudeCliError(`claude -p failed twice: ${lastError}`);
}
