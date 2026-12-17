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
  /** True when a "?" prefix asks for a file-contents search. `text` is then the rg pattern. */
  content: boolean;
  /** True when the query carries no search text, so the view browses. */
  browse: boolean;
}

const DEPTH_PREFIX = /^(\d*):/;

function depthFromToken(token: string): number | null {
  const value = Number(token);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** True when a segment starts with a search operator that `parseQuery` accepts. A leading backslash escapes it. */
export function hasOperator(segment: string): boolean {
  if (segment.startsWith("\\")) return false;
  if (segment.startsWith("^") || segment.startsWith("?")) return true;
  const match = DEPTH_PREFIX.exec(segment);
  if (!match) return false;
  return match[1] === "" || depthFromToken(match[1]) !== null;
}

/** Drops the leading backslash of an escaped operator segment; anything else is unchanged. */
export function unescapeSegment(segment: string): string {
  return segment.startsWith("\\") && hasOperator(segment.slice(1)) ? segment.slice(1) : segment;
}

/** Adds a leading backslash to a segment that would otherwise parse as an operator. */
export function escapeSegment(segment: string): string {
  return hasOperator(segment) ? `\\${segment}` : segment;
}

/**
 * Reads what follows the depth prefix: a leading "?" starts a contents search (and drops "^",
 * which the contents search does not support), a leading "^" inverts a name search.
 */
function parseBody(raw: string, rest: string, depthMode: DepthMode, depth: number | null): ParsedQuery {
  if (rest.startsWith("?")) {
    const body = rest.slice(1).trimStart();
    return { raw, text: body, depthMode, depth, invert: false, content: true, browse: body.length === 0 };
  }
  const invert = rest.startsWith("^");
  const body = (invert ? rest.slice(1) : rest).trimStart();
  return { raw, text: body, depthMode, depth, invert, content: false, browse: body.length === 0 };
}

function parsePlain(text: string): ParsedQuery {
  return parseBody(text, text, "default", null);
}

function parsePrefixed(text: string): ParsedQuery {
  const match = DEPTH_PREFIX.exec(text);
  if (!match) return parsePlain(text);

  const rest = text.slice(match[0].length);
  // A bare ":" searches every depth.
  if (match[1] === "") return parseBody(text, rest, "any", null);

  const depth = depthFromToken(match[1]);
  if (depth === null) return parsePlain(text);

  return parseBody(text, rest, "set", depth);
}

export function parseQuery(input: string): ParsedQuery {
  // A leading backslash escapes a numeric depth prefix, the inversion marker, and the contents marker.
  if (input.startsWith("\\")) {
    const escaped = input.slice(1);
    if (hasOperator(escaped)) {
      const trimmed = escaped.trimStart();
      return {
        raw: input,
        text: trimmed,
        depthMode: "default",
        depth: null,
        invert: false,
        content: false,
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
 * A query starting with "/" or "~/" is path mode, not a search: the view completes the path and,
 * on Enter, opens it. "~/" expands against the home folder; a bare "~" or "~name" is plain text.
 */
export function parsePathPrefix(text: string): string | null {
  if (text.startsWith("~/") || text.startsWith("/")) return text;
  return null;
}

/**
 * Splits a path query at its first operator segment. Returns null outside path mode or when every
 * segment is a plain path segment (completion mode).
 */
export function parsePathSearch(text: string): { dir: string; op: string } | null {
  if (parsePathPrefix(text) === null) return null;
  const tilde = text.startsWith("~/");
  const segments = (tilde ? text.slice(2) : text.slice(1)).split("/");
  const index = segments.findIndex(hasOperator);
  if (index === -1) return null;
  const dirSegments = segments.slice(0, index).map(unescapeSegment);
  const dir = tilde
    ? dirSegments.length === 0
      ? "~/"
      : `~/${dirSegments.join("/")}`
    : dirSegments.length === 0
      ? "/"
      : `/${dirSegments.join("/")}`;
  return { dir, op: segments.slice(index).join("/") };
}

/** The completion query for a path search's folder: segments escaped again, with a trailing slash. */
export function pathSearchDirQuery(dir: string): string {
  const escaped = dir.split("/").map(escapeSegment).join("/");
  return escaped.endsWith("/") ? escaped : `${escaped}/`;
}

/** Expands a path-hint query to an absolute path: "~" and "~/..." against the home folder, the rest as-is. */
export function expandPathHint(text: string, home: string): string {
  if (text === "~") return home;
  if (text.startsWith("~/")) return path.join(home, text.slice(2));
  return text;
}

/** The path-hint query after Go Up, with the parent folder's trailing slash. */
export function pathHintGoUp(hint: string, home: string): { absolute: string; query: string } {
  const base = hint.endsWith("/") ? hint.slice(0, -1) : hint;
  const unescapedBase = base.split("/").map(unescapeSegment).join("/");
  // Absolute, so it compares against the expanded hint directory ("~/x" never equals "/Users/me/x").
  const absolute = expandPathHint(unescapedBase, home);
  // "~" has no slash to cut at: its parent is the folder holding the home directory.
  const query = base === "~" ? path.join(path.dirname(absolute), "/") : base.slice(0, base.lastIndexOf("/") + 1) || "/";
  return { absolute, query };
}

/**
 * The `rg --max-depth` for a contents query. No prefix searches the current directory only (1),
 * like the browser; "N:" searches N levels; ":" searches to `anyDepth`, or without a cap when it is null.
 */
export function contentDepth(parsed: Pick<ParsedQuery, "depthMode" | "depth">, anyDepth: number | null): number | null {
  if (parsed.depthMode === "set") return parsed.depth;
  if (parsed.depthMode === "any") return anyDepth;
  return 1;
}

export function depthCacheKey(parsed: ParsedQuery): string {
  return parsed.depthMode === "set" ? `d${parsed.depth}` : parsed.depthMode;
}

/**
 * True when a depth-prefixed name query should start its listing. A bare prefix ("3:", ":") waits
 * for text: listing a big folder (or "/") to depth while nothing is typed yet keeps the extension
 * busy long enough that Raycast drops the next keystroke and ignores cmd+W.
 */
export function shouldStartDepthListing(parsed: Pick<ParsedQuery, "content" | "depthMode" | "text">): boolean {
  if (parsed.content || parsed.depthMode === "default") return false;
  return parsed.text !== "";
}

/** True when the query sets an explicit "N:" depth — the only form eligible for auto-expansion. A bare ":" is already unlimited. */
export function isDepthLimited(depthMode: DepthMode): boolean {
  return depthMode === "set";
}
