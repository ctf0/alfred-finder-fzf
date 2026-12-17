/** Runtime toggles for contents search. They persist in LocalStorage and override the preferences. */
export interface ContentFlags {
  /** True treats the pattern as a regex. False (default) matches it as a literal string. */
  regex: boolean;
  /** Null follows the `rg_respect_gitignore` preference. A boolean overrides it. */
  gitignore: boolean | null;
}

export const DEFAULT_CONTENT_FLAGS: ContentFlags = { regex: false, gitignore: null };

/** Reads the stored JSON and falls back to the defaults for anything missing or malformed. */
export function parseStoredContentFlags(raw: string | undefined): ContentFlags {
  if (!raw) return DEFAULT_CONTENT_FLAGS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_CONTENT_FLAGS;
  }
  if (!parsed || typeof parsed !== "object") return DEFAULT_CONTENT_FLAGS;
  const { regex, gitignore } = parsed as { regex?: unknown; gitignore?: unknown };
  return {
    regex: regex === true,
    gitignore: typeof gitignore === "boolean" ? gitignore : null,
  };
}

export function serializeContentFlags(flags: ContentFlags): string {
  return JSON.stringify(flags);
}

/** The toggle wins over the preference once the user has set it. */
export function effectiveGitignore(flags: ContentFlags, preference: boolean): boolean {
  return flags.gitignore ?? preference;
}
