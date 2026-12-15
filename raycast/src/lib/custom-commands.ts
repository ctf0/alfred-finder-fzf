export interface CustomCommand {
  title: string;
  command: string;
}

export interface CustomCommandVars {
  path: string;
  name: string;
  dir: string;
}

export interface CustomCommandErrors {
  title?: string;
  command?: string;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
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

/** Replaces {path}, {name}, and {dir} with shell-quoted values. */
export function expandCustomCommand(command: string, vars: CustomCommandVars): string {
  return command.replace(/\{(path|name|dir)\}/g, (_, key: keyof CustomCommandVars) => shellQuote(vars[key]));
}
