import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * One .rayignore rule. Syntax follows gitignore (and Raycast File Search's Ignore Patterns):
 * a bare name ("node_modules") matches any path segment; "*.tmp" matches by suffix;
 * a trailing "/" restricts the rule to directories; a leading "/" anchors to the search root;
 * a "/" inside the pattern anchors it too; a leading "**" matches any number of directories.
 * Comment lines start with "#" and blank lines are skipped. "!" negation is not supported.
 */
export interface IgnoreRule {
  pattern: string;
  anchored: boolean;
  dirOnly: boolean;
}

export function parseIgnoreRules(text: string): IgnoreRule[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => {
      const dirOnly = line.endsWith("/");
      const body = dirOnly ? line.slice(0, -1) : line;
      const anchored = body.startsWith("/");
      return { pattern: anchored ? body.slice(1) : body, anchored, dirOnly };
    })
    .filter((rule) => rule.pattern !== "");
}

/** Translates a gitignore-style glob into a RegExp matched against slash-separated paths. */
function globToRegExp(pattern: string): RegExp {
  let source = "";
  let index = 0;
  while (index < pattern.length) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        if (pattern[index + 2] === "/") {
          source += "(?:[^/]*/)*";
          index += 3;
        } else {
          source += ".*";
          index += 2;
        }
      } else {
        source += "[^/]*";
        index += 1;
      }
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      index += 1;
      continue;
    }
    if (char === "[") {
      const end = pattern.indexOf("]", index + 1);
      if (end === -1) {
        source += "\\[";
        index += 1;
        continue;
      }
      let charClass = pattern.slice(index, end + 1);
      if (charClass[1] === "!") charClass = `[^${charClass.slice(2)}`;
      source += charClass;
      index = end + 1;
      continue;
    }
    source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    index += 1;
  }
  return new RegExp(`^${source}$`);
}

export type IgnoreMatcher = (relativePath: string, isDirectory: boolean) => boolean;

/**
 * Builds a matcher for slash-separated paths relative to the search root. A rule excludes an
 * entry when it matches the entry's path or one of its ancestor directories, so an ignored
 * folder hides everything under it.
 */
export function createIgnoreMatcher(rules: IgnoreRule[]): IgnoreMatcher {
  const compiled = rules.map((rule) => ({ ...rule, regexp: globToRegExp(rule.pattern) }));

  return (relativePath, isDirectory) => {
    if (relativePath === "") return false;
    const segments = relativePath.split("/");

    for (const rule of compiled) {
      // A rule with no slash matches any single segment at any depth.
      if (!rule.anchored && !rule.pattern.includes("/")) {
        const hit = segments.some((segment, index) => {
          if (rule.dirOnly && index === segments.length - 1 && !isDirectory) return false;
          return rule.regexp.test(segment);
        });
        if (hit) return true;
        continue;
      }
      // Slash patterns anchor to the search root; "**/"-prefixed ones reach any depth.
      for (let end = 1; end <= segments.length; end += 1) {
        if (rule.dirOnly && end === segments.length && !isDirectory) continue;
        if (rule.regexp.test(segments.slice(0, end).join("/"))) return true;
      }
    }
    return false;
  };
}

/** The .rayignore files that exist for a search root: the global one first, then the folder's own. */
export async function existingIgnoreFiles(root: string): Promise<string[]> {
  const files = [path.join(os.homedir(), ".rayignore"), path.join(root, ".rayignore")];
  const found = await Promise.all(
    files.map((file) =>
      fs
        .access(file)
        .then(() => file)
        .catch(() => null),
    ),
  );
  return found.filter((file): file is string => file !== null);
}

/**
 * Merges the global ~/.rayignore with a per-folder .rayignore at the search root. Missing files
 * contribute nothing.
 */
export async function loadIgnoreRules(root: string): Promise<IgnoreRule[]> {
  const files = [path.join(os.homedir(), ".rayignore"), path.join(root, ".rayignore")];
  const texts = await Promise.all(files.map((file) => fs.readFile(file, "utf8").catch(() => "")));
  return texts.flatMap((text) => parseIgnoreRules(text));
}
