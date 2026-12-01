#!/usr/bin/env bun
/**
 * Snapshot of Claude subscription usage via the CLI's own /usage command
 * (`claude -p /usage --output-format json`; no model call, no cost).
 *
 *   scripts/claude-usage.ts [--label <text>] [--out <file.jsonl>]
 *
 * Parses "Current session", "Current week (all models)" and any other
 * "Current week (<model>)" lines into percentages and reset times.
 */
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { childEnv } from "../packages/core/src/claudeCli.ts";

export interface UsageLine {
  name: string;
  percent: number;
  resets: string | null;
}

export interface UsageSnapshot {
  label: string | null;
  taken_at: string;
  lines: UsageLine[];
  raw: string;
}

export function parseUsageText(text: string): UsageLine[] {
  const out: UsageLine[] = [];
  for (const m of text.matchAll(/^(Current [^:]+):\s*(\d+(?:\.\d+)?)% used(?:\s*·\s*resets\s*(.+))?$/gm)) {
    out.push({ name: m[1]!.trim(), percent: Number(m[2]), resets: m[3]?.trim() ?? null });
  }
  return out;
}

export function claudeUsage(label: string | null = null): Promise<UsageSnapshot> {
  return new Promise((resolve, reject) => {
    const child = spawn("claude", ["-p", "/usage", "--output-format", "json", "--no-session-persistence"], {
      env: childEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.on("error", reject);
    child.on("close", () => {
      try {
        const result = String((JSON.parse(stdout) as { result?: unknown }).result ?? "");
        resolve({ label, taken_at: new Date().toISOString(), lines: parseUsageText(result), raw: result });
      } catch (e) {
        reject(new Error(`could not parse /usage output: ${(e as Error).message}: ${stdout.slice(0, 200)}`));
      }
    });
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const opt = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i === -1 ? undefined : args[i + 1];
  };
  const snap = await claudeUsage(opt("--label") ?? null);
  const { raw: _raw, ...compact } = snap;
  console.log(JSON.stringify(compact));
  const out = opt("--out");
  if (out) await fs.appendFile(out, `${JSON.stringify(snap)}\n`, "utf-8");
}

if (process.argv[1]?.endsWith("claude-usage.ts")) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
