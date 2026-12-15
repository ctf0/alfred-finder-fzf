export type KindId =
  "folders" | "applications" | "images" | "videos" | "audio" | "archives" | "documents" | "code" | "other";

export interface KindGroup {
  id: KindId;
  title: string;
}

/** Display order for Finder-style kind sections while browsing. */
export const KIND_GROUPS: KindGroup[] = [
  { id: "folders", title: "Folders" },
  { id: "applications", title: "Applications" },
  { id: "images", title: "Images" },
  { id: "videos", title: "Videos" },
  { id: "audio", title: "Audio" },
  { id: "archives", title: "Archives" },
  { id: "documents", title: "Documents" },
  { id: "code", title: "Code" },
  { id: "other", title: "Other" },
];

const EXTENSIONS: Record<string, KindId> = {};
function register(kind: KindId, extensions: string[]): void {
  for (const extension of extensions) EXTENSIONS[extension] = kind;
}

register("images", [
  "jpg",
  "jpeg",
  "png",
  "gif",
  "webp",
  "svg",
  "bmp",
  "ico",
  "tif",
  "tiff",
  "heic",
  "heif",
  "avif",
  "raw",
  "cr2",
  "nef",
  "dng",
]);
register("videos", ["mp4", "mov", "mkv", "avi", "webm", "m4v", "mpg", "mpeg", "wmv", "flv", "3gp", "m2ts"]);
register("audio", ["mp3", "wav", "flac", "ogg", "m4a", "aac", "opus", "aiff", "aif", "alac", "wma"]);
register("archives", ["zip", "tar", "gz", "bz2", "xz", "7z", "rar", "zst", "lz", "lz4", "tgz", "dmg", "iso", "pkg"]);
register("documents", [
  "pdf",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "pages",
  "numbers",
  "key",
  "txt",
  "md",
  "markdown",
  "rtf",
  "odt",
  "ods",
  "odp",
  "epub",
  "tex",
  "org",
  "csv",
  "tsv",
]);
register("code", [
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "rb",
  "go",
  "rs",
  "java",
  "c",
  "h",
  "cpp",
  "hpp",
  "cs",
  "swift",
  "kt",
  "kts",
  "scala",
  "sh",
  "bash",
  "zsh",
  "fish",
  "php",
  "pl",
  "r",
  "jl",
  "lua",
  "sql",
  "html",
  "htm",
  "css",
  "scss",
  "less",
  "json",
  "yaml",
  "yml",
  "toml",
  "xml",
  "vue",
  "svelte",
]);

function extensionOf(name: string): string {
  const base = name.slice(name.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  // Dotfiles such as ".gitignore" have no extension. A dot at index 0 is the filename, not a separator.
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase();
}

/**
 * Classifies a row for Finder-style grouping.
 * `.app` bundles win over the directory check, so an application bundle groups under Applications, not Folders.
 * Other directories, including bundles like `.xcodeproj`, stay in Folders.
 */
export function classifyKind(name: string, isDirectory: boolean): KindId {
  if (name.toLowerCase().endsWith(".app")) return "applications";
  if (isDirectory) return "folders";
  return EXTENSIONS[extensionOf(name)] ?? "other";
}
