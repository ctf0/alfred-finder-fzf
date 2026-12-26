import { promises as fs } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";

import { createIgnoreMatcher, loadIgnoreRules } from "./ignore";

export interface EntryStat {
  isDirectory: boolean;
  size: number | null;
  modifiedAt: number | null;
  /** Absolute target of a symlink, from readlink. Null for anything that is not a symlink. */
  linkTarget: string | null;
  isBroken?: boolean;
}

export interface NamedEntry extends EntryStat {
  name: string;
}

export function normalizePath(target: string): string {
  const normalized = path.normalize(target);
  if (normalized.length > 1 && normalized.endsWith(path.sep)) {
    return normalized.replace(/\/+$/, "") || path.sep;
  }
  return normalized;
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) return `${Math.round(value)} B`;
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

/** Home-directory paths read as ~/... everywhere rows and metadata show them. */
export function displayPath(target: string): string {
  const home = homedir();
  if (target === home) return "~";
  if (target.startsWith(`${home}${path.sep}`)) return `~${target.slice(home.length)}`;
  return target;
}

export function relativePath(root: string, absolutePath: string): string {
  const relative = path.relative(root, absolutePath);
  return relative === "" ? path.basename(absolutePath) : relative;
}

export function sortBrowseEntries<T extends { name: string; isDirectory: boolean }>(entries: T[]): T[] {
  return [...entries].sort((left, right) => {
    if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1;
    return left.name.localeCompare(right.name, undefined, { sensitivity: "base", numeric: true });
  });
}

export type SortMode = "name" | "size" | "date";

/**
 * Sorts already-listed rows for the browse sort menu. `name` keeps the incoming order
 * (folders first, alphabetical). `size` and `date` sort descending and drop unknown values last.
 * `inverted` flips the direction.
 */
export function sortRowsByMode<T extends { size: number | null; modifiedAt: number | null }>(
  rows: T[],
  mode: SortMode,
  inverted = false,
): T[] {
  if (mode === "name") return inverted ? [...rows].reverse() : rows;
  const dir = inverted ? 1 : -1;
  return [...rows].sort((left, right) => {
    if (mode === "size") return dir * ((left.size ?? -1) - (right.size ?? -1));
    return dir * ((left.modifiedAt ?? -1) - (right.modifiedAt ?? -1));
  });
}

export function commonAncestor(paths: string[]): string | null {
  if (paths.length === 0) return null;
  const split = paths.map((item) => normalizePath(item).split(path.sep));
  const first = split[0];
  let shared = 0;
  while (shared < first.length && split.every((parts) => parts[shared] === first[shared])) {
    shared += 1;
  }
  if (shared === 0) return path.sep;
  const joined = first.slice(0, shared).join(path.sep);
  return joined.startsWith(path.sep) ? joined : `${path.sep}${joined}`;
}

export interface FinderRootInput {
  windowFolder: string | null;
  selections: string[];
  /** Whether the single selected item is a directory. Ignored for 0 or 2+ selections. */
  selectionIsDirectory: boolean | null;
  home: string;
}

export function resolveFinderRoot(input: FinderRootInput): string {
  const { windowFolder, selections, selectionIsDirectory, home } = input;

  if (selections.length === 1) {
    const selected = normalizePath(selections[0]);
    if (selectionIsDirectory === true) return selected;
    return path.dirname(selected);
  }

  if (selections.length > 1) {
    const ancestor = commonAncestor(selections);
    if (ancestor && ancestor !== path.sep) return ancestor;
    if (windowFolder) return normalizePath(windowFolder);
    return normalizePath(home);
  }

  if (windowFolder) return normalizePath(windowFolder);
  return normalizePath(home);
}

export function validateEntryName(raw: string): string | null {
  const name = raw.trim();
  if (name === "") return "Enter a name.";
  if (name === "." || name === "..") return "Enter a different name.";
  if (name.includes("/")) return "Names cannot contain /.";
  if (name.includes("\u0000")) return "Names cannot contain null bytes.";
  return null;
}

export function isCaseOnlyRename(fromPath: string, nextName: string): boolean {
  const current = path.basename(fromPath);
  return current !== nextName && current.toLowerCase() === nextName.toLowerCase();
}

export async function statEntry(target: string): Promise<EntryStat | null> {
  try {
    const link = await fs.lstat(target);
    if (!link.isSymbolicLink()) {
      return {
        isDirectory: link.isDirectory(),
        size: link.isDirectory() ? null : link.size,
        modifiedAt: link.mtimeMs,
        linkTarget: null,
      };
    }
    const raw = await fs.readlink(target);
    const linkTarget = path.isAbsolute(raw) ? raw : path.resolve(path.dirname(target), raw);
    try {
      const resolved = await fs.stat(target);
      return {
        isDirectory: resolved.isDirectory(),
        size: resolved.isDirectory() ? null : resolved.size,
        modifiedAt: resolved.mtimeMs,
        linkTarget,
      };
    } catch {
      return { isDirectory: false, size: null, modifiedAt: null, linkTarget, isBroken: true };
    }
  } catch {
    return null;
  }
}

export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let next = 0;

  const worker = async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await mapper(items[index], index);
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

export interface CompletionEntry {
  name: string;
  isDirectory: boolean;
  size: number | null;
  modifiedAt: number | null;
  /** Absolute target of a symlink, from statEntry. Null for anything that is not a symlink. */
  linkTarget: string | null;
  /** Set for a symlink whose target cannot be stat'ed. */
  isBroken?: boolean;
}

/** Depth-1 entries of a directory for path completion: hidden included, .rayignore applied, folders first. */
export async function listCompletionEntries(dir: string): Promise<CompletionEntry[]> {
  const dirents = await fs.readdir(dir, { withFileTypes: true });
  const rules = await loadIgnoreRules(dir);
  const ignored = createIgnoreMatcher(rules);
  const names = dirents.filter((dirent) => dirent.name !== ".DS_Store");
  // Symlinks always need a stat (their kind comes from the target). Everything else is statted
  // only for the size/date sort menu — capped so a huge directory cannot freeze the UI; past
  // the cap those entries carry no size/date and sort as unknown.
  const statAll = names.length <= 2000;
  const entries = await mapWithConcurrency(names, 32, async (dirent) => {
    if (statAll || dirent.isSymbolicLink()) {
      const stat = await statEntry(path.join(dir, dirent.name));
      return {
        name: dirent.name,
        isDirectory: stat?.isDirectory ?? dirent.isDirectory(),
        size: stat?.size ?? null,
        modifiedAt: stat?.modifiedAt ?? null,
        linkTarget: stat?.linkTarget ?? null,
        isBroken: stat?.isBroken,
      };
    }
    return { name: dirent.name, isDirectory: dirent.isDirectory(), size: null, modifiedAt: null, linkTarget: null };
  });
  return entries
    .filter((entry) => !ignored(entry.name, entry.isDirectory))
    .sort((left, right) => {
      if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1;
      return left.name.localeCompare(right.name, undefined, { sensitivity: "base", numeric: true });
    });
}

export async function sameInode(left: string, right: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([fs.stat(left), fs.stat(right)]);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

export async function createFolder(directory: string, name: string): Promise<string> {
  const target = path.join(directory, name.trim());
  await fs.mkdir(target);
  return target;
}

export async function createFile(directory: string, name: string): Promise<string> {
  const target = path.join(directory, name.trim());
  await fs.writeFile(target, "", { flag: "wx" });
  return target;
}

export async function renameEntry(fromPath: string, nextName: string): Promise<string> {
  const parent = path.dirname(fromPath);
  const target = path.join(parent, nextName.trim());

  if (target === fromPath) return target;

  if (await pathExists(target)) {
    const sameItem = await sameInode(fromPath, target);
    if (!sameItem) {
      throw new Error(`An item named "${nextName.trim()}" already exists.`);
    }
  }

  await fs.rename(fromPath, target);
  return target;
}
