import { promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";

import type { MatchSpan } from "./content-match";

export const PREVIEW_MAX_BYTES = 64 * 1024;
export const PREVIEW_MAX_LINES = 400;

const IMAGE_EXTENSIONS = new Set([
  ".avif",
  ".bmp",
  ".gif",
  ".heic",
  ".heif",
  ".ico",
  ".jpeg",
  ".jpg",
  ".png",
  ".svg",
  ".tif",
  ".tiff",
  ".webp",
]);

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ".bash": "bash",
  ".c": "c",
  ".cjs": "js",
  ".cpp": "cpp",
  ".css": "css",
  ".go": "go",
  ".h": "c",
  ".html": "html",
  ".java": "java",
  ".js": "js",
  ".json": "json",
  ".jsx": "jsx",
  ".kt": "kotlin",
  ".md": "markdown",
  ".mjs": "js",
  ".php": "php",
  ".py": "python",
  ".rb": "ruby",
  ".rs": "rust",
  ".sh": "bash",
  ".sql": "sql",
  ".swift": "swift",
  ".toml": "toml",
  ".ts": "ts",
  ".tsx": "tsx",
  ".xml": "xml",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".zsh": "bash",
};

export type FilePreviewResult =
  | { kind: "folder" }
  | { kind: "image"; markdown: string; dimensions: { width: number; height: number } | null }
  | { kind: "text"; markdown: string; truncated: boolean }
  | { kind: "empty" }
  | { kind: "binary" }
  | { kind: "error"; message: string };

export function isImageFile(target: string): boolean {
  return IMAGE_EXTENSIONS.has(path.extname(target).toLowerCase());
}

export function languageForPath(target: string): string | undefined {
  return LANGUAGE_BY_EXTENSION[path.extname(target).toLowerCase()];
}

export function looksBinary(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  let control = 0;
  for (const byte of bytes) {
    if (byte === 0) return true;
    if (byte < 8 || (byte > 13 && byte < 32)) control += 1;
  }
  return control / bytes.length > 0.1;
}

export function codeFence(text: string): string {
  let longest = 0;
  for (const match of text.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length);
  }
  return "`".repeat(Math.max(3, longest + 1));
}

export function imageMarkdown(target: string): string {
  const alt = path.basename(target).replace(/[\\[\]]/g, "\\$&");
  return `![${alt}](<${pathToFileURL(target).href}>)`;
}

export function parseSipsDimensions(output: string): { width: number; height: number } | null {
  const width = /pixelWidth:\s*(\d+)/.exec(output);
  const height = /pixelHeight:\s*(\d+)/.exec(output);
  if (!width || !height) return null;
  return { width: Number(width[1]), height: Number(height[1]) };
}

/** Pixel dimensions of an image via macOS sips; null when sips cannot read the file (e.g. SVG) or is slow. */
async function imageDimensions(target: string): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    execFile("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", target], { timeout: 1000 }, (error, stdout) => {
      if (error) {
        resolve(null);
        return;
      }
      resolve(parseSipsDimensions(String(stdout)));
    });
  });
}

export function codeBlockMarkdown(text: string, target: string): string {
  const fence = codeFence(text);
  const language = languageForPath(target) ?? "";
  const body = text.endsWith("\n") ? text : `${text}\n`;
  return `${fence}${language}\n${body}${fence}`;
}

/** Largest file whose matched line is shown in context. Bigger files fall back to the plain preview. */
export const HIT_CONTEXT_MAX_BYTES = 2 * 1024 * 1024;
export const HIT_CONTEXT_RADIUS = 6;
const HIT_CAPTION_CONTEXT = 30;

export interface PreviewHit {
  /** The matched line as the search row shows it. The caption is built from this, not from the file. */
  lineText: string;
  /** 0-based character span of the match in `lineText`. Null when the match is not known. */
  match: MatchSpan | null;
}

export interface ContextOptions {
  /** Lines shown on each side of the hit line. */
  radius?: number;
  hit?: PreviewHit | null;
}

function escapeMarkdown(text: string): string {
  return text.replace(/([\\`*_[\]<>~|&])/g, "\\$1");
}

/** Slices `text` without cutting a surrogate pair in half at either edge. */
function sliceByCodePoint(text: string, from: number, to: number): string {
  let start = Math.max(0, from);
  let end = Math.min(text.length, to);
  const isLow = (index: number) => text.charCodeAt(index) >= 0xdc00 && text.charCodeAt(index) <= 0xdfff;
  const isHigh = (index: number) => text.charCodeAt(index) >= 0xd800 && text.charCodeAt(index) <= 0xdbff;
  if (start > 0 && start < text.length && isLow(start) && isHigh(start - 1)) start += 1;
  if (end > 0 && end < text.length && isHigh(end - 1) && isLow(end)) end -= 1;
  return text.slice(start, Math.max(start, end));
}

function hitCaption(line: number, hit: PreviewHit): string {
  const text = hit.lineText;
  const start = hit.match?.start ?? 0;
  const end = hit.match?.end ?? 0;
  let before = sliceByCodePoint(text, start - HIT_CAPTION_CONTEXT, start);
  let matched = text.slice(start, end);
  let after = sliceByCodePoint(text, end, end + HIT_CAPTION_CONTEXT);
  const left = start - before.length > 0 ? "…" : "";
  const right = end + after.length < text.length ? "…" : "";
  // Whitespace inside the bold markers would stop them from rendering.
  if (matched.trim() === "") {
    before += matched;
    matched = "";
  } else {
    const trimmed = matched.trim();
    const leading = matched.length - matched.trimStart().length;
    before += matched.slice(0, leading);
    after = matched.slice(leading + trimmed.length) + after;
    matched = trimmed;
  }
  const bold = matched === "" ? "" : `**${escapeMarkdown(matched)}**`;
  return `Line ${line}: ${left}${escapeMarkdown(before)}${bold}${escapeMarkdown(after)}${right}`;
}

/** Renders the lines around a 1-based `line` as a code block under a caption. With a hit, the caption bolds the match and the code block gets a line-number gutter with a marker on the hit line. */
export function contextMarkdown(text: string, line: number, target: string, options: ContextOptions = {}): string {
  const { radius = HIT_CONTEXT_RADIUS, hit } = options;
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  // A trailing newline leaves one empty element that is not a line of the file.
  const total = normalized.endsWith("\n") ? lines.length - 1 : lines.length;
  const first = Math.max(1, line - radius);
  const last = Math.min(total, line + radius);
  const excerptLines = lines.slice(first - 1, last);
  if (hit) {
    const width = String(last).length;
    const gutter = excerptLines
      .map((lineText, index) => {
        const number = first + index;
        // The hit line gets a filled arrow and a heavy bar so it stands out in the dimmed gutter.
        const hitLine = number === line;
        return `${hitLine ? "▶ " : "  "}${String(number).padStart(width)} ${hitLine ? "┃" : "│"} ${lineText}`;
      })
      .join("\n");
    const caption = hitCaption(line, hit);
    return `${caption}\n\n${codeBlockMarkdown(gutter, target)}`;
  }
  const excerpt = excerptLines.join("\n");
  return `_Lines ${first}–${last}, match on line ${line}_\n\n${codeBlockMarkdown(excerpt, target)}`;
}

/** Previews a contents-search hit: the matched line with its neighbours, not the top of the file. */
export async function readHitContext(
  target: string,
  line: number,
  options: ContextOptions = {},
): Promise<FilePreviewResult> {
  try {
    const stat = await fs.stat(target);
    if (!stat.isFile() || stat.size > HIT_CONTEXT_MAX_BYTES) return await readFilePreview(target);
    const bytes = await fs.readFile(target);
    if (looksBinary(bytes.subarray(0, PREVIEW_MAX_BYTES))) return { kind: "binary" };
    return {
      kind: "text",
      markdown: contextMarkdown(bytes.toString("utf8"), line, target, options),
      truncated: false,
    };
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

export async function readFilePreview(target: string): Promise<FilePreviewResult> {
  try {
    const stat = await fs.stat(target);
    if (stat.isDirectory()) return { kind: "folder" };
    if (!stat.isFile()) return { kind: "error", message: "Preview supports regular files only." };
    if (isImageFile(target)) {
      return { kind: "image", markdown: imageMarkdown(target), dimensions: await imageDimensions(target) };
    }

    const handle = await fs.open(target, "r");
    try {
      const buffer = Buffer.alloc(PREVIEW_MAX_BYTES + 1);
      const read = await handle.read(buffer, 0, PREVIEW_MAX_BYTES + 1, 0);
      const bytesRead = read.bytesRead;
      if (bytesRead === 0) return { kind: "empty" };
      const truncatedByBytes = bytesRead > PREVIEW_MAX_BYTES;
      const slice = buffer.subarray(0, Math.min(bytesRead, PREVIEW_MAX_BYTES));
      if (looksBinary(slice)) return { kind: "binary" };

      let text = slice.toString("utf8");
      if (truncatedByBytes) text = text.replace(/\uFFFD$/, "");
      const normalized = text.replace(/\r\n?/g, "\n");
      const lines = normalized.split("\n");
      const lineCount = normalized.endsWith("\n") ? lines.length - 1 : lines.length;
      const truncatedByLines = lineCount > PREVIEW_MAX_LINES;
      const visible = truncatedByLines ? lines.slice(0, PREVIEW_MAX_LINES).join("\n") : normalized;
      return {
        kind: "text",
        markdown: codeBlockMarkdown(visible, target),
        truncated: truncatedByBytes || truncatedByLines,
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
}
