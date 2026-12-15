import { execFile } from "node:child_process";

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

export function isAutomationDenied(error: unknown): boolean {
  const candidate = error as { message?: string; stderr?: string } | null;
  const message = [candidate?.message, candidate?.stderr, error instanceof Error ? error.message : String(error)]
    .filter(Boolean)
    .join("\n");
  return /-1743|Not authorized|not allowed to send Apple events|assistive access|Automation/i.test(message);
}

export async function openAutomationSettings(): Promise<void> {
  await run("open", ["x-apple.systempreferences:com.apple.preference.security?Privacy_Automation"]);
}
