import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { ArtifactImageRole, EvaluationTask } from "./types.js";

export interface LoadedImage {
  role: ArtifactImageRole;
  path: string;
  mimeType: string;
  /** `data:<mime>;base64,...`, ready for an OpenRouter image_url part. */
  dataUrl: string;
  bytes: number;
}

export interface LoadedArtifact {
  /** Text shown to the model. For `landing_page` this is the capture's outline.md. */
  content: string;
  images: LoadedImage[];
}

/** Sniff the image type from magic bytes so a mislabeled extension can't send the wrong MIME type. */
export function sniffImageMime(buf: Uint8Array): string {
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45) {
    return "image/webp";
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return "image/gif";
  throw new Error("unsupported image format (expected PNG, JPEG, WebP or GIF)");
}

async function readText(path: string): Promise<string> {
  try {
    return await fs.readFile(path, "utf-8");
  } catch {
    throw new Error(`artifact file not found: ${path}`);
  }
}

/**
 * Load the artifact text (and, for `landing_page`, its screenshots).
 * Every other kind reads `artifact.path` as a text file, exactly as before.
 */
export async function loadArtifact(task: EvaluationTask): Promise<LoadedArtifact> {
  const art = task.artifact;
  if (art.kind !== "landing_page") {
    return { content: await readText(art.path), images: [] };
  }

  const stat = await fs.stat(art.path).catch(() => {
    throw new Error(`landing_page capture not found: ${art.path}`);
  });
  const outlinePath = stat.isDirectory() ? join(art.path, "outline.md") : art.path;
  const content = await readText(outlinePath);

  const images: LoadedImage[] = [];
  for (const img of art.images ?? []) {
    let buf: Buffer;
    try {
      buf = await fs.readFile(img.path);
    } catch {
      throw new Error(`landing_page image (${img.role}) not found: ${img.path}`);
    }
    const mimeType = sniffImageMime(buf);
    images.push({
      role: img.role,
      path: img.path,
      mimeType,
      dataUrl: `data:${mimeType};base64,${buf.toString("base64")}`,
      bytes: buf.length,
    });
  }
  return { content, images };
}
