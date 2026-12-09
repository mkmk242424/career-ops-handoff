// Analyze a reference resume's VISUAL layout with a local vision model (e.g. qwen2.5vl) and return
// a LayoutSpec. Input is one or more page images (PNG/JPG). The model only describes geometry and
// styling — it never reads or reproduces the reference's text (content comes from cv.md).
import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { ollamaChat, type OllamaOptions } from '@career-ops/llm';
import { LayoutSpec } from './layout.ts';

const VISION_SYSTEM = `You are a document-layout analyst. You are shown image(s) of ONE resume. Describe ONLY its
visual design as structured data: page size, margins, fonts and sizes, colors (as #RRGGBB), header alignment,
the order of its sections, bullet style, line spacing, and whether section titles have an underline/divider.
Do NOT transcribe or summarize the resume's text. Map section headings to these keys: summary, skills,
experience, projects, education, certifications, highlights. Omit sections the resume does not have.
Return STRICT JSON matching the schema. If a value is unclear, choose the closest sensible default.`;

const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

/** Read image files to base64 (no data: prefix — Ollama's `images` field wants raw base64). */
export function imagesToBase64(paths: string[]): string[] {
  return paths.map((p) => {
    if (!(extname(p).toLowerCase() in MIME)) throw new Error(`unsupported image type: ${p} (use PNG/JPG/WEBP)`);
    return readFileSync(p).toString('base64');
  });
}

export interface AnalyzeOptions {
  /** Page images of the reference resume (PNG/JPG/WEBP). */
  imagePaths: string[];
  /** Ollama vision model tag (default: qwen2.5vl:7b). */
  visionModel?: string;
  /** Ollama connection + a test transport. */
  ollama?: OllamaOptions;
}

export interface AnalyzeResult {
  ok: boolean;
  spec?: LayoutSpec;
  error?: string;
}

/** Run the vision model over the reference images and parse a LayoutSpec. */
export async function analyzeReference(opts: AnalyzeOptions): Promise<AnalyzeResult> {
  if (!opts.imagePaths.length) return { ok: false, error: 'no reference images provided' };
  const images = imagesToBase64(opts.imagePaths);
  const res = await ollamaChat(opts.ollama ?? {}, {
    model: opts.visionModel ?? 'qwen2.5vl:7b',
    system: VISION_SYSTEM,
    user: 'Analyze this resume layout and return the LayoutSpec JSON.',
    schema: LayoutSpec,
    images,
  });
  if (!res.ok) return { ok: false, error: `vision analysis failed: ${JSON.stringify(res.error)}` };
  return { ok: true, spec: res.value };
}
