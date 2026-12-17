import path from "node:path";

export type SearchMode = "loose" | "strict";

export type DepthMode = "default" | "set" | "any";

export interface ParsedQuery {
  /** The text typed in the search bar, unchanged. */
  raw: string;
  /** The text handed to `fzf --filter`. Prefix and `^` are removed. */
  text: string;
  depthMode: DepthMode;
  /** Positive depth for `set`, otherwise null. */
  depth: number | null;
  invert: boolean;
  /** True when the query carries no search text, so the view browses. */
  browse: boolean;
}

const DEPTH_PREFIX = /^(\d*):/;

function depthFromToken(token: string): number | null {
  const value = Number(token);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parsePlain(text: string): ParsedQuery {
  const invert = text.startsWith("^");
  const body = invert ? text.slice(1) : text;
  const trimmed = body.trimStart();
  return {
    raw: text,
    text: trimmed,
    depthMode: "default",
    depth: null,
    invert,
    browse: trimmed.length === 0,
  };
}

function parsePrefixed(text: string): ParsedQuery {
  const match = DEPTH_PREFIX.exec(text);
  if (!match) return parsePlain(text);

  if (match[1] === "") {
    // A bare ":" searches every depth.
    const rest = text.slice(match[0].length);
    const invert = rest.startsWith("^");
    const body = (invert ? rest.slice(1) : rest).trimStart();
    return { raw: text, text: body, depthMode: "any", depth: null, invert, browse: body.length === 0 };
  }

  const depth = depthFromToken(match[1]);
  if (depth === null) return parsePlain(text);

  const rest = text.slice(match[0].length);
  const invert = rest.startsWith("^");
  const body = (invert ? rest.slice(1) : rest).trimStart();
  return { raw: text, text: body, depthMode: "set", depth, invert, browse: body.length === 0 };
}

export function parseQuery(input: string): ParsedQuery {
  // A leading backslash escapes a numeric depth prefix and the inversion marker.
  if (input.startsWith("\\")) {
    const escaped = input.slice(1);
    if (DEPTH_PREFIX.test(escaped) || escaped.startsWith("^")) {
      const trimmed = escaped.trimStart();
      return {
        raw: input,
        text: trimmed,
        depthMode: "default",
        depth: null,
        invert: false,
        browse: trimmed.length === 0,
      };
    }
  }

  return parsePrefixed(input);
}

export function usesExactMatch(mode: SearchMode, invert: boolean): boolean {
  return invert ? mode !== "strict" : mode === "strict";
}

/**
 * A query starting with "~" or "/" is a path hint, not a search: the view stops filtering and,
 * on Enter, opens the expanded path and lists its items. "~" alone is the home folder, "/" alone
 * the filesystem root, so the old scope shortcuts survive as special cases. "~name" is NOT
 * expanded — tilde expansion needs "~/" like the shell.
 */
export function parsePathPrefix(text: string): string | null {
  if (text.startsWith("~") || text.startsWith("/")) return text;
  return null;
}

/** Expands a path-hint query to an absolute path: "~" and "~/..." against the home folder, the rest as-is. */
export function expandPathHint(text: string, home: string): string {
  if (text === "~") return home;
  if (text.startsWith("~/")) return path.join(home, text.slice(2));
  return text;
}

export function depthCacheKey(parsed: ParsedQuery): string {
  return parsed.depthMode === "set" ? `d${parsed.depth}` : parsed.depthMode;
}

/** True when the query sets an explicit "N:" depth — the only form eligible for auto-expansion. A bare ":" is already unlimited. */
export function isDepthLimited(depthMode: DepthMode): boolean {
  return depthMode === "set";
}
