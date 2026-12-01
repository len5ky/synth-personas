import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../index.ts", import.meta.url));

// Under bun (master's `bun test`) bun runs the TS source directly. Under vitest the
// runner is node, which needs the tsx loader to run TS and map `./x.js` imports to `./x.ts`.
const runner = process.versions.bun ? ["--conditions=source"] : ["--import", "tsx", "--conditions=source"];

/** Run the CLI in a subprocess; option parsing fails before any task is loaded or any call is made. */
function cli(...args: string[]) {
  const r = spawnSync(process.execPath, [...runner, entry, ...args], { encoding: "utf-8", timeout: 30_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("run count options (E3)", () => {
  for (const [flag, value] of [
    ["--repeats", "0"],
    ["--repeats", "-2"],
    ["--repeats", "2.5"],
    ["--repeats", "abc"],
    ["--limit", "0"],
  ] as const) {
    it(`rejects ${flag} ${value}`, () => {
      const r = cli("run", "/nonexistent-task.yaml", flag, value);
      expect(r.code).toBe(1);
      expect(r.out).toContain(`option '${flag} <n>' argument '${value}' is invalid. must be an integer >= 1.`);
    });
  }

  it("accepts --repeats 1 and gets as far as loading the task", () => {
    const r = cli("run", "/nonexistent-task.yaml", "--repeats", "1", "--limit", "3");
    expect(r.code).toBe(1);
    expect(r.out).toContain("task file not found");
  });
});
