export interface CustomCommand {
  title: string;
  command: string;
}

export interface CustomCommandVars {
  path: string;
  name: string;
  dir: string;
  /** Line of a contents-search hit. Empty for every other row. */
  line?: string;
  /** Character column of the first match on `line`. Empty for every other row. */
  column?: string;
}

export interface CustomCommandErrors {
  title?: string;
  command?: string;
}

const PLACEHOLDER = /\{(path|name|dir|line|column|location)\}/g;

/**
 * Commands a first launch starts with. The user owns the list afterwards: every entry can be edited
 * or deleted, and "Restore Default Commands" adds back any that are missing. `{location}` is the path
 * alone for a normal row and `path:line:column` for a contents hit, so one command serves both.
 */
export const DEFAULT_CUSTOM_COMMANDS: readonly CustomCommand[] = [
  { title: "Open in VS Code", command: "code -g {location}" },
  { title: "Open in Sublime Text", command: "subl {location}" },
  { title: "Open in Zed", command: "zed {location}" },
];

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** `path` for a normal row, `path:line` or `path:line:column` for a contents hit. */
function locationOf(vars: CustomCommandVars): string {
  if (!vars.line) return vars.path;
  return vars.column ? `${vars.path}:${vars.line}:${vars.column}` : `${vars.path}:${vars.line}`;
}

/** The stored list, or the defaults when nothing was ever stored. A stored empty list stays empty. */
export function resolveStoredCustomCommands(raw: string | null | undefined): CustomCommand[] {
  // LocalStorage reports a missing key as undefined; treat null the same so a different host cannot hide the defaults.
  if (raw === undefined || raw === null) return DEFAULT_CUSTOM_COMMANDS.map((command) => ({ ...command }));
  return parseStoredCustomCommands(raw);
}

/** The defaults whose title is not in `current`, compared without regard to case. */
export function missingDefaultCommands(current: CustomCommand[]): CustomCommand[] {
  const titles = new Set(current.map((command) => command.title.toLowerCase()));
  const missing = DEFAULT_CUSTOM_COMMANDS.filter((command) => !titles.has(command.title.toLowerCase()));
  return missing.map((command) => ({ ...command }));
}

/** Parses the JSON stored in LocalStorage and drops malformed entries. */
export function parseStoredCustomCommands(raw: string | undefined): CustomCommand[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const commands: CustomCommand[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const { title, command } = item as { title?: unknown; command?: unknown };
    if (typeof title !== "string" || typeof command !== "string") continue;
    const trimmedTitle = title.trim();
    const trimmedCommand = command.trim();
    if (trimmedTitle === "" || trimmedCommand === "") continue;
    commands.push({ title: trimmedTitle, command: trimmedCommand });
  }
  return commands;
}

export function serializeCustomCommands(commands: CustomCommand[]): string {
  return JSON.stringify(commands);
}

export function validateCustomCommand(title: string, command: string): CustomCommandErrors {
  const errors: CustomCommandErrors = {};
  if (title.trim() === "") errors.title = "Title is required";
  if (command.trim() === "") errors.command = "Command is required";
  return errors;
}

/**
 * Replaces {path}, {name}, {dir}, {line}, {column}, and {location} with shell-quoted values.
 * {line} and {column} are empty outside contents search; {location} falls back to the path.
 */
export function expandCustomCommand(command: string, vars: CustomCommandVars): string {
  return command.replace(PLACEHOLDER, (_, key: keyof CustomCommandVars | "location") =>
    shellQuote(key === "location" ? locationOf(vars) : (vars[key] ?? "")),
  );
}
