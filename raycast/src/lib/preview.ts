import { promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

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
  | { kind: "image"; markdown: string }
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

export function codeBlockMarkdown(text: string, target: string): string {
  const fence = codeFence(text);
  const language = languageForPath(target) ?? "";
  const body = text.endsWith("\n") ? text : `${text}\n`;
  return `${fence}${language}\n${body}${fence}`;
}

export async function readFilePreview(target: string): Promise<FilePreviewResult> {
  try {
    const stat = await fs.stat(target);
    if (stat.isDirectory()) return { kind: "folder" };
    if (!stat.isFile()) return { kind: "error", message: "Preview supports regular files only." };
    if (isImageFile(target)) return { kind: "image", markdown: imageMarkdown(target) };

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
