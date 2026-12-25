import { execFile } from "node:child_process";
import { promises as fs, type Stats } from "node:fs";
import path from "node:path";

export interface FileInfoRow {
  path: string;
  name: string;
  isDirectory: boolean;
  size: number | null;
  modifiedAt: number | null;
  linkTarget: string | null;
  isBroken: boolean;
}

export interface FileInfo {
  name: string;
  type: string;
  sizeBytes: number | null;
  extension: string;
  mimeType: string;
  path: string;
  parentPath: string | null;
  linkTarget: string | null;
  createdAt: number | null;
  modifiedAt: number | null;
  accessedAt: number | null;
  modeOctal: string | null;
  permissions: string | null;
  owner: string | null;
  group: string | null;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".c": "text/x-c",
  ".cjs": "text/javascript",
  ".cpp": "text/x-c++",
  ".css": "text/css",
  ".csv": "text/csv",
  ".gif": "image/gif",
  ".go": "text/x-go",
  ".gz": "application/gzip",
  ".h": "text/x-c",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".html": "text/html",
  ".ico": "image/x-icon",
  ".java": "text/x-java",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript",
  ".json": "application/json",
  ".jsx": "text/jsx",
  ".kt": "text/x-kotlin",
  ".md": "text/markdown",
  ".mjs": "text/javascript",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".pdf": "application/pdf",
  ".php": "text/x-php",
  ".png": "image/png",
  ".py": "text/x-python",
  ".rb": "text/x-ruby",
  ".rs": "text/x-rust",
  ".sh": "application/x-sh",
  ".sql": "application/sql",
  ".svg": "image/svg+xml",
  ".swift": "text/x-swift",
  ".tar": "application/x-tar",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".toml": "application/toml",
  ".ts": "text/typescript",
  ".tsx": "text/tsx",
  ".txt": "text/plain",
  ".webp": "image/webp",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".zip": "application/zip",
  ".zsh": "text/x-shellscript",
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatSize(bytes: number): string {
  const exact = `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  if (bytes < 1024) {
    return `${bytes} ${bytes === 1 ? "Byte" : "Bytes"} (${exact})`;
  }
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]} (${exact})`;
}

export function formatTimestamp(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms)) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  const hours = date.getHours();
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  const meridiem = hours < 12 ? "AM" : "PM";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${MONTHS[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}, ${pad(hour12)}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${meridiem}`;
}

export function describeMode(mode: number): { octal: string; rwx: string } {
  const permissions = mode & 0o7777;
  const hasSpecial = (permissions & 0o7000) !== 0;
  const octal = permissions.toString(8).padStart(hasSpecial ? 4 : 3, "0");
  const bit = (mask: number, char: string) => (permissions & mask ? char : "-");
  const exec = (mask: number, specialMask: number, specialChar: string) => {
    const canExecute = (permissions & mask) !== 0;
    if (permissions & specialMask) return canExecute ? specialChar : specialChar.toUpperCase();
    return canExecute ? "x" : "-";
  };
  const rwx = [
    bit(0o400, "r"),
    bit(0o200, "w"),
    exec(0o100, 0o4000, "s"),
    bit(0o040, "r"),
    bit(0o020, "w"),
    exec(0o010, 0o2000, "s"),
    bit(0o004, "r"),
    bit(0o002, "w"),
    exec(0o001, 0o1000, "t"),
  ].join("");
  return { octal, rwx };
}

export function extensionLabel(name: string): string {
  const extension = path.extname(name);
  return extension === "" ? "None" : extension.slice(1);
}

export function mimeTypeForPath(name: string): string | null {
  return MIME_BY_EXTENSION[path.extname(name).toLowerCase()] ?? null;
}

function typeFromRow(row: FileInfoRow): string {
  if (row.isBroken) return "Broken symlink";
  if (row.linkTarget !== null) return "Symlink";
  return row.isDirectory ? "Directory" : "File";
}

function typeFromStat(stat: Stats, isBroken: boolean): string {
  if (stat.isSymbolicLink() || isBroken) return isBroken ? "Broken symlink" : "Symlink";
  if (stat.isDirectory()) return "Directory";
  if (stat.isFile()) return "File";
  if (stat.isFIFO()) return "FIFO";
  if (stat.isSocket()) return "Socket";
  if (stat.isCharacterDevice()) return "Character Device";
  if (stat.isBlockDevice()) return "Block Device";
  return "Unknown";
}

export function fileInfoFromRow(row: FileInfoRow): FileInfo {
  const parent = row.path === "" ? "" : path.dirname(row.path);
  return {
    name: row.name,
    type: typeFromRow(row),
    sizeBytes: row.size,
    extension: extensionLabel(row.name),
    mimeType: row.isDirectory ? "inode/directory" : (mimeTypeForPath(row.name) ?? "Unknown"),
    path: row.path,
    parentPath: parent === "" || parent === row.path ? null : parent,
    linkTarget: row.linkTarget,
    createdAt: null,
    modifiedAt: row.modifiedAt,
    accessedAt: null,
    modeOctal: null,
    permissions: null,
    owner: null,
    group: null,
  };
}

export interface InfoField {
  title: string;
  value: string;
}

/** The facts worth copying, in display order. Empty facts are skipped; Extension is for files only. */
export function fileInfoFields(info: FileInfo, isDirectory: boolean): InfoField[] {
  const fields: Array<[string, string | null]> = [
    ["Name", info.name],
    ["Type", info.type],
    ["Size", info.sizeBytes === null ? null : formatSize(info.sizeBytes)],
    ["Extension", isDirectory ? null : info.extension],
    ["MIME Type", info.mimeType],
    ["Path", info.path],
    ["Link Target", info.linkTarget],
    ["Created", formatTimestamp(info.createdAt)],
    ["Modified", formatTimestamp(info.modifiedAt)],
    ["Accessed", formatTimestamp(info.accessedAt)],
    ["Mode", info.modeOctal === null ? null : `${info.modeOctal} (${info.permissions ?? ""})`],
    ["Owner", info.owner],
    ["Group", info.group],
  ];
  return fields.flatMap(([title, value]) => (value === null || value === "" ? [] : [{ title, value }]));
}

export function formatFileInfoText(fields: InfoField[]): string {
  return fields.map((field) => `${field.title}: ${field.value}`).join("\n");
}

function execText(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 1000, encoding: "utf8" }, (error, stdout) => {
      if (error) {
        resolve(null);
        return;
      }
      const text = String(stdout).trim();
      resolve(text === "" ? null : text);
    });
  });
}

const ownerCache = new Map<number, string>();
const groupCache = new Map<number, string>();

async function resolveOwner(uid: number): Promise<string> {
  const cached = ownerCache.get(uid);
  if (cached !== undefined) return cached;
  const name = (await execText("/usr/bin/id", ["-nu", String(uid)])) ?? String(uid);
  ownerCache.set(uid, name);
  return name;
}

async function resolveGroup(gid: number): Promise<string> {
  const cached = groupCache.get(gid);
  if (cached !== undefined) return cached;
  const name = (await execText("/usr/bin/id", ["-ng", String(gid)])) ?? String(gid);
  groupCache.set(gid, name);
  return name;
}

async function detectMimeType(target: string): Promise<string> {
  const output = await execText("/usr/bin/file", ["--mime-type", "-b", target]);
  if (output === null) return "Unknown";
  const mime = output.split(";")[0].trim();
  return mime.includes("/") && !mime.includes(" ") ? mime : "Unknown";
}

export async function readFileInfo(row: FileInfoRow): Promise<FileInfo> {
  const base = fileInfoFromRow(row);
  let linkStat: Stats;
  try {
    linkStat = await fs.lstat(row.path);
  } catch {
    return base;
  }

  let targetStat: Stats | null = null;
  if (linkStat.isSymbolicLink() && !row.isBroken) {
    try {
      targetStat = await fs.stat(row.path);
    } catch {
      targetStat = null;
    }
  }

  const meta = targetStat ?? linkStat;
  const { octal, rwx } = describeMode(meta.mode);
  const [owner, group] = await Promise.all([resolveOwner(meta.uid), resolveGroup(meta.gid)]);
  const isDirectory = row.isDirectory || meta.isDirectory();
  const mimeType = isDirectory ? "inode/directory" : (mimeTypeForPath(row.name) ?? (await detectMimeType(row.path)));

  return {
    ...base,
    type: typeFromStat(linkStat, row.isBroken),
    sizeBytes: meta.size,
    mimeType,
    createdAt: meta.birthtimeMs > 0 ? meta.birthtimeMs : null,
    modifiedAt: meta.mtimeMs,
    accessedAt: meta.atimeMs,
    modeOctal: octal,
    permissions: rwx,
    owner,
    group,
  };
}
