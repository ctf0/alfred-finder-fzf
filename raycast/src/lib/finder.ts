import { execFile } from "node:child_process";
import { homedir } from "node:os";

import { normalizePath, resolveFinderRoot, statEntry } from "./files";

export const FINDER_TIMEOUT_MS = 3_000;

export interface FinderState {
  windowFolder: string | null;
  selections: string[];
}

export const FINDER_SCRIPT = `
tell application "Finder"
  set output to ""
  if (count of Finder windows) > 0 then
    set output to POSIX path of (target of front Finder window as alias)
    set selectedItems to selection
    repeat with itemRef in selectedItems
      try
        set output to output & linefeed & POSIX path of ((contents of itemRef) as alias)
      end try
    end repeat
  end if
end tell
return output
`;

function run(command: string, args: string[], timeoutMs?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, encoding: "utf8" }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(String(stdout));
    });
  });
}

export function parseFinderOutput(stdout: string): FinderState {
  const lines = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return { windowFolder: null, selections: [] };

  const [windowFolder, ...selections] = lines;
  return {
    windowFolder: windowFolder || null,
    selections: selections.map((item) => item.replace(/\/+$/, "") || "/"),
  };
}

export async function readFinderState(): Promise<FinderState> {
  return parseFinderOutput(await run("/usr/bin/osascript", ["-e", FINDER_SCRIPT], FINDER_TIMEOUT_MS));
}

/** Resolves the front Finder window's folder (or its single selected folder) for the Finder scope. */
export async function resolveFinderPath(): Promise<string> {
  const state = await readFinderState();
  let selectionIsDirectory: boolean | null = null;
  if (state.selections.length === 1) {
    const stat = await statEntry(state.selections[0]);
    selectionIsDirectory = stat?.isDirectory ?? null;
  }
  return normalizePath(
    resolveFinderRoot({
      windowFolder: state.windowFolder,
      selections: state.selections,
      selectionIsDirectory,
      home: homedir(),
    }),
  );
}

function errorText(error: unknown): string {
  const candidate = error as { message?: string; stderr?: string } | null;
  return [candidate?.message, candidate?.stderr, error instanceof Error ? error.message : String(error)]
    .filter(Boolean)
    .join("\n");
}

export function isAccessibilityDenied(error: unknown): boolean {
  return /-25211\b|errAEEventNotPermitted|-1002\b|\b1002\b|assistive access|not allowed assistive access|not authorized to send keystrokes/i.test(
    errorText(error),
  );
}

export function isAutomationDenied(error: unknown): boolean {
  const text = errorText(error);
  if (isAccessibilityDenied(error)) return false;
  return /-1743\b|not allowed to send Apple events|not authorized to send Apple events|Automation/i.test(text);
}

export async function openAutomationSettings(): Promise<void> {
  await run("open", ["x-apple.systempreferences:com.apple.preference.security?Privacy_Automation"]);
}

export async function openAccessibilitySettings(): Promise<void> {
  await run("open", ["x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"]);
}
