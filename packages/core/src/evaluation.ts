import { promises as fs } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import yaml from "js-yaml";
import { EvaluationTaskSchema, type EvaluationTask } from "./types.js";
import { ColdViewerTaskSchema, type ColdViewerTask } from "./coldViewer.js";

export type AnyTask = EvaluationTask | ColdViewerTask;

export function isColdViewer(task: AnyTask): task is ColdViewerTask {
  return task.mode === "cold_viewer";
}

async function readTaskYaml(path: string): Promise<Record<string, unknown>> {
  const text = await fs.readFile(path, "utf-8").catch(() => {
    throw new Error(`task file not found: ${path}`);
  });
  const raw = yaml.load(text);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${path}: task file must be a YAML mapping at top level`);
  }
  const data = raw as Record<string, unknown>;

  const taskDir = dirname(path);
  const abs = (p: unknown) => {
    const s = String(p);
    return isAbsolute(s) ? s : resolve(taskDir, s);
  };
  if (typeof data.artifact === "object" && data.artifact && "path" in data.artifact) {
    const art = data.artifact as Record<string, unknown>;
    art.path = abs(art.path);
    if (Array.isArray(art.images)) {
      for (const img of art.images as unknown[]) {
        if (typeof img === "object" && img && "path" in img) {
          const rec = img as Record<string, unknown>;
          rec.path = abs(rec.path);
        }
      }
    }
  }
  if (typeof data.output === "object" && data.output && "dir" in data.output) {
    const out = data.output as Record<string, unknown>;
    out.dir = abs(out.dir);
  }
  if (typeof data.panel === "object" && data.panel && "manifest" in data.panel) {
    const panel = data.panel as Record<string, unknown>;
    panel.manifest = abs(panel.manifest);
  }
  return data;
}

/** Parse a task in either mode. A missing mode means informed_critic, except for marketing kinds, which must say. */
export function parseTask(data: Record<string, unknown>): AnyTask {
  const r = data.mode === "cold_viewer" ? ColdViewerTaskSchema.safeParse(data) : EvaluationTaskSchema.safeParse(data);
  if (r.success) return r.data;
  const issues = r.error.issues.map((i) => `  ${i.path.join(".") || "(task)"}: ${i.message}`).join("\n");
  throw new Error(`invalid task (mode: ${String(data.mode ?? "informed_critic (default)")}):\n${issues}`);
}

/** Load a task in either mode (cold_viewer or informed_critic). */
export async function loadAnyTask(path: string): Promise<AnyTask> {
  const data = await readTaskYaml(path);
  try {
    return parseTask(data);
  } catch (e) {
    throw new Error(`${path}: ${(e as Error).message}`);
  }
}

/** Load an informed_critic task (rubric scoring). cold_viewer tasks are refused; use loadAnyTask. */
export async function loadTask(path: string): Promise<EvaluationTask> {
  const task = await loadAnyTask(path);
  if (isColdViewer(task)) {
    throw new Error(`${path}: this is a cold_viewer task; this command only handles mode: informed_critic`);
  }
  return task;
}
