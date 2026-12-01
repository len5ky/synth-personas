import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildClaudeCliArgs,
  childEnv,
  claudeCliCall,
  normalizeCliUsage,
  renderCliPrompt,
  type ClaudeCliOptions,
  type ClaudeEffort,
} from "../claudeCli.js";
import type { ChatMessage } from "../client.js";
import { EvaluationTaskSchema } from "../types.js";

const opts: ClaudeCliOptions = { model: "claude-opus-5-5", effort: "medium", timeoutMs: 10_000, cwd: "/repo" };

describe("buildClaudeCliArgs", () => {
  it("pins model, effort, JSON output, Read-only tools and structured output", () => {
    const args = buildClaudeCliArgs(opts, "SYS", { type: "object" });
    const flag = (f: string) => args[args.indexOf(f) + 1];
    expect(args[0]).toBe("-p");
    expect(flag("--model")).toBe("claude-opus-5-5");
    expect(flag("--effort")).toBe("medium");
    expect(flag("--output-format")).toBe("json");
    expect(flag("--system-prompt")).toBe("SYS");
    expect(flag("--tools")).toBe("Read");
    expect(flag("--allowedTools")).toBe("Read");
    expect(flag("--json-schema")).toBe('{"type":"object"}');
    expect(args).toContain("--no-session-persistence");
    expect(args.join(" ")).not.toMatch(/dangerously|bypassPermissions/);
  });

  it("refuses low and max effort", () => {
    for (const effort of ["low", "max"]) {
      expect(() => buildClaudeCliArgs({ ...opts, effort: effort as ClaudeEffort }, "S", null)).toThrow(/not allowed/);
    }
    expect(() =>
      EvaluationTaskSchema.parse({
        name: "x",
        artifact: { path: "p" },
        model: { provider: "claude-cli", effort: "low" },
        rubric: [{ name: "a", description: "d" }],
      }),
    ).toThrow();
  });

  it("defaults tasks to the openrouter provider", () => {
    const t = EvaluationTaskSchema.parse({ name: "x", artifact: { path: "p" }, rubric: [{ name: "a", description: "d" }] });
    expect(t.model.provider).toBe("openrouter");
  });
});

describe("renderCliPrompt", () => {
  const paths = new Map([["data:image/png;base64,FOLD", "/repo/cap/fold-1440.png"]]);

  it("moves the system message out and replaces images with file paths", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "PERSONA" },
      {
        role: "user",
        content: [
          { type: "text", text: "Desktop fold:" },
          { type: "image_url", image_url: { url: "data:image/png;base64,FOLD" } },
          { type: "text", text: "Answer." },
        ],
      },
    ];
    const { system, prompt } = renderCliPrompt(messages, paths);
    expect(system).toBe("PERSONA");
    expect(prompt).toContain("Read tool");
    expect(prompt).toContain("[Screenshot file: /repo/cap/fold-1440.png]");
    expect(prompt).not.toContain("base64");
  });

  it("flattens a repair exchange into one prompt and fails on unknown images", () => {
    const { prompt } = renderCliPrompt(
      [
        { role: "user", content: "Q" },
        { role: "assistant", content: "bad json" },
        { role: "user", content: "fix it" },
      ],
      paths,
    );
    expect(prompt).toContain("<<<YOUR PREVIOUS REPLY>>>\nbad json");
    expect(() =>
      renderCliPrompt([{ role: "user", content: [{ type: "image_url", image_url: { url: "data:x" } }] }], paths),
    ).toThrow(/file path/);
  });
});

describe("usage and env", () => {
  it("normalizes CLI usage into prompt/completion tokens and cost", () => {
    const u = normalizeCliUsage(
      {
        total_cost_usd: 0.04,
        num_turns: 3,
        usage: { input_tokens: 4, cache_creation_input_tokens: 3000, cache_read_input_tokens: 1000, output_tokens: 600 },
      },
      8000,
    );
    expect(u).toMatchObject({ prompt_tokens: 4004, completion_tokens: 600, cost: 0.04, wall_ms: 8000, cli_calls: 1 });
  });

  it("strips the parent session's variables from the child env", () => {
    const env = childEnv({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "x", HOME: "/h", PATH: "/bin" });
    expect(env).toEqual({ HOME: "/h", PATH: "/bin" });
  });
});

describe("claudeCliCall with a stub binary", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await fs.mkdtemp(join(tmpdir(), "claude-cli-test-"));
    // Fails the first time (non-JSON), then answers with structured output; echoes argv to a file.
    await fs.writeFile(
      join(dir, "claude"),
      [
        "#!/usr/bin/env bash",
        `cat > "${dir}/stdin.txt"`,
        `printf '%s\\n' "$@" > "${dir}/argv.txt"`,
        `if [ ! -f "${dir}/tried" ]; then touch "${dir}/tried"; echo 'boom'; exit 1; fi`,
        `echo '{"is_error":false,"result":"ignored","structured_output":{"ok":true},"total_cost_usd":0.01,"num_turns":2,"usage":{"input_tokens":1,"cache_creation_input_tokens":10,"cache_read_input_tokens":5,"output_tokens":7}}'`,
      ].join("\n"),
      { mode: 0o755 },
    );
  });
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("retries once, returns structured output as JSON text, and pipes the prompt on stdin", async () => {
    const r = await claudeCliCall(
      { ...opts, cwd: dir, binary: join(dir, "claude") },
      [
        { role: "system", content: "SYS" },
        { role: "user", content: "PROMPT-BODY" },
      ],
      { type: "object" },
      new Map(),
    );
    expect(r.text).toBe('{"ok":true}');
    expect(r.attempts).toBe(2);
    expect(r.usage).toMatchObject({ prompt_tokens: 16, completion_tokens: 7, cost: 0.01, retried: true });
    expect(await fs.readFile(join(dir, "stdin.txt"), "utf-8")).toBe("PROMPT-BODY");
    expect(await fs.readFile(join(dir, "argv.txt"), "utf-8")).toContain("--json-schema");
  });

  const stub = async (name: string, lines: string[]) => {
    const p = join(dir, name);
    await fs.writeFile(p, ["#!/usr/bin/env bash", ...lines].join("\n"), { mode: 0o755 });
    return p;
  };
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const user = (content: string): ChatMessage[] => [{ role: "user", content }];

  it("E1: a CLI that exits without reading a 2 MB prompt fails the call instead of crashing on EPIPE", async () => {
    const r = claudeCliCall({ ...opts, cwd: dir, binary: "/bin/true", drainMs: 50 }, user("x".repeat(2 * 1024 * 1024)), null, new Map());
    await expect(r).rejects.toThrow(/claude -p failed twice/);
  });

  it("E2: a timeout kills the whole process group, including a grandchild that ignores TERM and holds stdout", async () => {
    const pidFile = join(dir, "grandchild.pid");
    const bin = await stub("claude-hang", [
      "cat > /dev/null",
      `( trap '' TERM; echo $BASHPID > "${pidFile}"; exec sleep 30 ) &`,
      "sleep 30",
    ]);
    const t0 = Date.now();
    await expect(
      claudeCliCall({ ...opts, cwd: dir, binary: bin, timeoutMs: 300, killGraceMs: 100, drainMs: 100 }, user("p"), null, new Map()),
    ).rejects.toThrow(/timed out after 300 ms/);
    expect(Date.now() - t0).toBeLessThan(5000);
    const pid = Number((await fs.readFile(pidFile, "utf-8")).trim());
    await new Promise((r) => setTimeout(r, 100));
    expect(alive(pid)).toBe(false);
  });

  it("E2: settles after the child exits even if a grandchild still holds stdout", async () => {
    const bin = await stub("claude-leaky", [
      "cat > /dev/null",
      "( trap '' TERM; exec sleep 30 ) &",
      `echo '{"is_error":false,"result":"done","total_cost_usd":0.001}'`,
      "exit 0",
    ]);
    const t0 = Date.now();
    const r = await claudeCliCall({ ...opts, cwd: dir, binary: bin, timeoutMs: 20_000, drainMs: 100 }, user("p"), null, new Map());
    expect(r.text).toBe("done");
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});

describe("OpenRouterClient timeout", () => {
  it("covers the response body, not just the headers", async () => {
    const { OpenRouterClient, TransportError } = await import("../client.js");
    const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(" "));
          init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
        },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    const client = new OpenRouterClient({ apiKey: "k", fetchImpl, timeoutMs: 50 });
    await expect(client.chat({ model: "m", messages: [{ role: "user", content: "x" }] })).rejects.toBeInstanceOf(TransportError);
  });
});
