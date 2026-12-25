import { execFile } from "node:child_process";
import path from "node:path";

import { statEntry } from "./files";

export type DialogResultCode =
  | "ok"
  | "invalid-path"
  | "path-not-found"
  | "accessibility-denied"
  | "automation-denied"
  | "no-dialog"
  | "focus-lost"
  | "modifiers-held"
  | "go-to-timeout";

export interface DialogResult {
  ok: boolean;
  code: DialogResultCode;
  message: string;
}

export interface OsascriptRun {
  stdout: string;
  stderr: string;
}

export type OsascriptRunner = (args: string[], timeoutMs: number) => Promise<OsascriptRun>;

export const DIALOG_TIMEOUT_MS = 10_000;
const DETECT_TIMEOUT_MS = 5_000;
// eslint-disable-next-line no-control-regex -- rejects paths containing control characters
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function validateDialogPath(target: string): DialogResult | null {
  if (!path.isAbsolute(target)) {
    return { ok: false, code: "invalid-path", message: "The path must be absolute." };
  }
  if (CONTROL_CHARS.test(target)) {
    return { ok: false, code: "invalid-path", message: "The path contains control characters." };
  }
  return null;
}

/**
 * What osascript said. execFile's own message is "Command failed: osascript -e <whole script>", and the script
 * text contains the very error codes the classifiers look for, so a failed run is read from stderr only.
 */
function errorText(error: unknown): string {
  const candidate = error as { message?: string; stderr?: string } | null;
  const stderr = candidate?.stderr?.trim();
  if (stderr) return stderr;
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith("Command failed:") ? "" : message;
}

export function isDialogAccessibilityDenied(error: unknown): boolean {
  return /-25211\b|errAEEventNotPermitted|-1002\b|\b1002\b|assistive access|not allowed assistive access|not authorized to send keystrokes/i.test(
    errorText(error),
  );
}

export function isDialogAutomationDenied(error: unknown): boolean {
  const text = errorText(error);
  if (isDialogAccessibilityDenied(error)) return false;
  return /-1743\b|not allowed to send Apple events|not authorized to send Apple events|Automation/i.test(text);
}

export function classifyDialogError(error: unknown): DialogResultCode {
  if (isDialogAccessibilityDenied(error)) return "accessibility-denied";
  if (isDialogAutomationDenied(error)) return "automation-denied";
  return "no-dialog";
}

export const DIALOG_PREFLIGHT_SCRIPT = `
tell application "System Events"
  count of windows of (first process whose frontmost is true)
end tell
`.trim();

const DIALOG_HEADER = `
use framework "AppKit"
use scripting additions
`.trim();

/**
 * Run handler that drives the front Open/Save dialog. The target path arrives as argv[1].
 * It prints a DialogResultCode on success/failure paths that complete inside the script.
 */
const DIALOG_RUN = `
on run argv
  set targetPath to item 1 of argv
  set lockPath to "/tmp/finder-fzf-dialog.lock"
  set resultCode to "no-dialog"

  try
    -- No inner double quotes: a backslash-escaped quote loses its backslash inside this template literal.
    do shell script "umask 077; LOCK=" & quoted form of lockPath & "; if [ -e $LOCK ]; then AGE=$(( $(date +%s) - $(stat -f %m $LOCK 2>/dev/null || echo 0) )); if [ $AGE -lt 30 ]; then exit 1; fi; fi; printf %s $$ > $LOCK"
  on error
    return "focus-lost"
  end try

  try
    set frontName to my waitForNonRaycast(50)
    set winIndex to 0
    if frontName is not missing value then set winIndex to my findDialogWindow(frontName)
    if winIndex is 0 then
      set resultCode to "no-dialog|0|" & my describeFront(frontName)
    else
      set modsClear to my waitForNoModifiers(50)
      if modsClear is false then
        set resultCode to "modifiers-held"
      else
        -- The panel is a sheet (often nested) of one of the host process's windows, as in Go to Here.
        set baseDepth to my sheetDepth(frontName, winIndex)
        tell application "System Events"
          tell process frontName
            keystroke "g" using {command down, shift down}
          end tell
        end tell

        -- Go to Folder is one sheet deeper than the panel. Waiting for that depth avoids typing into the panel's Search field.
        set goDepth to my waitForDeeperSheet(frontName, winIndex, baseDepth, 100)
        if goDepth is 0 then
          set resultCode to "go-to-timeout"
        else
          my typePath(targetPath)
          if (my sheetDepth(frontName, winIndex)) < goDepth then
            set resultCode to "focus-lost"
          else
            tell application "System Events"
              tell process frontName
                key code 36
              end tell
            end tell

            delay 0.25
            if (my sheetDepth(frontName, winIndex)) >= goDepth then
              tell application "System Events"
                tell process frontName
                  key code 53
                end tell
              end tell
              set resultCode to "path-not-found"
            else
              set resultCode to "ok"
            end if
          end if
        end if
      end if
    end if
  on error errMsg number errNum
    if errNum is -25211 or errNum is -1002 then
      set resultCode to "accessibility-denied"
    else if errNum is -1743 then
      set resultCode to "automation-denied"
    else if errNum is -1719 then
      set resultCode to "focus-lost"
    else
      set resultCode to "no-dialog"
    end if
    set resultCode to resultCode & "|" & errNum & "|" & errMsg
  end try

  try
    do shell script "rm -f " & quoted form of lockPath
  end try
  return resultCode
end run

-- Go to Folder opens with its path field focused, so select-all and type, as Go to Here does.
-- Writing AXValue into the out-of-process panel's field is unverified, so this types the path instead.
on typePath(targetPath)
  tell application "System Events"
    keystroke "a" using {command down}
    keystroke targetPath
  end tell
  delay 0.1
end typePath
`.trim();

/** Handlers shared by the send script and the detect script. */
const DIALOG_HANDLERS = `
on frontProcessName()
  try
    tell application "System Events"
      return name of first process whose frontmost is true
    end tell
  on error
    return missing value
  end try
end frontProcessName

on waitForNonRaycast(tries)
  repeat tries times
    set n to my frontProcessName()
    if n is not missing value and n is not "Raycast" then return n
    delay 0.01
  end repeat
  return missing value
end waitForNonRaycast

on modifiersDown()
  try
    set flags to current application's NSEvent's modifierFlags() as integer
    set cmdDown to ((flags div (2 ^ 20)) mod 2 is 1)
    set shiftDown to ((flags div (2 ^ 17)) mod 2 is 1)
    set ctrlDown to ((flags div (2 ^ 18)) mod 2 is 1)
    set optDown to ((flags div (2 ^ 19)) mod 2 is 1)
    return cmdDown or shiftDown or ctrlDown or optDown
  on error
    return true
  end try
end modifiersDown

on waitForNoModifiers(tries)
  repeat tries times
    if my modifiersDown() is false then return true
    delay 0.01
  end repeat
  return false
end waitForNoModifiers

-- Action button names of Open/Save-style dialogs. Go to Here ships the same list.
on dialogButtonNames()
  return {"Open", "Save", "Export", "Move", "Select", "Upload", "Choose", "Choose file"}
end dialogButtonNames

-- Index of the first window of the process that holds an Open/Save-style dialog, or 0.
on findDialogWindow(procName)
  try
    tell application "System Events"
      set winCount to count of windows of process procName
    end tell
    repeat with wi from 1 to winCount
      set panelEl to my deepestSheet(procName, wi)
      if my looksLikeDialog(panelEl) then return wi
    end repeat
  end try
  return 0
end findDialogWindow

-- The innermost nested sheet of a window, or the window itself when it has none.
on deepestSheet(procName, wi)
  tell application "System Events"
    tell process procName
      set cursorEl to window wi
      repeat
        if (count of sheets of cursorEl) is 0 then exit repeat
        set cursorEl to sheet 1 of cursorEl
      end repeat
      return cursorEl
    end tell
  end tell
end deepestSheet

-- How many sheets are nested in the window. -1 when the window is gone.
on sheetDepth(procName, wi)
  set depth to 0
  try
    tell application "System Events"
      tell process procName
        if (count of windows) < wi then return -1
        set cursorEl to window wi
        repeat
          if (count of sheets of cursorEl) is 0 then exit repeat
          set cursorEl to sheet 1 of cursorEl
          set depth to depth + 1
        end repeat
      end tell
    end tell
  on error
    return -1
  end try
  return depth
end sheetDepth

on waitForDeeperSheet(procName, wi, baseDepth, tries)
  repeat tries times
    set d to my sheetDepth(procName, wi)
    if d > baseDepth then return d
    delay 0.02
  end repeat
  return 0
end waitForDeeperSheet

on looksLikeDialog(el)
  if my hasDefaultAndCancel(el) then return true
  return my checkButtons(el, my dialogButtonNames(), 3)
end looksLikeDialog

-- Buttons sit directly in the element or inside (nested) splitter groups.
on checkButtons(el, btnNames, depth)
  if depth < 1 then return false
  tell application "System Events"
    try
      repeat with aButton in buttons of el
        if btnNames contains (name of aButton) then return true
      end repeat
    end try
    if depth > 1 then
      try
        repeat with spGroup in splitter groups of el
          if my checkButtons(spGroup, btnNames, depth - 1) then return true
        end repeat
      end try
    end if
  end tell
  return false
end checkButtons

-- Some dialog windows expose their default and cancel buttons as window attributes.
on hasDefaultAndCancel(el)
  try
    tell application "System Events"
      set defaultButton to value of attribute "AXDefaultButton" of el
      set cancelButton to value of attribute "AXCancelButton" of el
      return (defaultButton is not missing value) and (cancelButton is not missing value)
    end tell
  on error
    return false
  end try
end hasDefaultAndCancel

on joinList(parts, sep)
  set AppleScript's text item delimiters to sep
  set joined to parts as text
  set AppleScript's text item delimiters to ""
  return joined
end joinList

-- Diagnostic only: what System Events can see when no dialog is recognised.
on describeFront(procName)
  try
    tell application "System Events"
      if procName is missing value then
        set out to "front=none"
      else
        set out to "front=" & procName & " windows=" & (count of windows of process procName)
        repeat with wi from 1 to (count of windows of process procName)
          try
            set w to window wi of process procName
            set out to out & " [" & (name of w) & " / " & (subrole of w)
            try
              set out to out & " depth=" & my sheetDepth(procName, wi)
              set innerEl to my deepestSheet(procName, wi)
              set out to out & " innerKids=" & my joinList(role of every UI element of innerEl, ",")
              set out to out & " innerButtons=" & my joinList(name of every button of innerEl, ",")
              set out to out & " innerSplitters=" & (count of splitter groups of innerEl)
            end try
            set out to out & "]"
          end try
        end repeat
      end if
      return out
    end tell
  on error
    return "front=" & procName
  end try
end describeFront
`.trim();

export const DIALOG_SCRIPT = [DIALOG_HEADER, DIALOG_RUN, DIALOG_HANDLERS].join("\n\n");

/** Read-only: prints yes or no for "does the app behind Raycast show an Open/Save dialog", never sends a key. */
const DIALOG_DETECT_RUN = `
on run argv
  try
    set frontName to my waitForNonRaycast(50)
    if frontName is missing value then return "no"
    if (my findDialogWindow(frontName)) is 0 then return "no"
    return "yes"
  on error errMsg number errNum
    return "unknown|" & errNum & "|" & errMsg
  end try
end run
`.trim();

export const DIALOG_DETECT_SCRIPT = [DIALOG_HEADER, DIALOG_DETECT_RUN, DIALOG_HANDLERS].join("\n\n");

/**
 * Whether the app behind Raycast shows an Open/Save dialog. A missing permission answers true, so the action
 * stays visible and running it explains what is missing. Any other failure (script error, timeout) answers
 * false: an action that shows without a dialog is worse than one that is briefly hidden.
 */
export async function detectOpenDialog(run: OsascriptRunner): Promise<boolean> {
  try {
    const out = await run(["-e", DIALOG_DETECT_SCRIPT], DETECT_TIMEOUT_MS);
    const text = out.stdout.trim();
    if (text === "yes") return true;
    if (text.startsWith("unknown|")) return classifyDialogError(text) !== "no-dialog";
    return false;
  } catch (error) {
    return classifyDialogError(error) !== "no-dialog";
  }
}

/** The script appends `|<error number>|<error text>` after the code when an AppleScript error was caught. */
export function parseDialogScriptDetail(stdout: string): string {
  const [, ...rest] = stdout.trim().split("|");
  return rest.join(" ").replace(/\s+/g, " ").trim().slice(0, 140);
}

export function parseDialogScriptResult(stdout: string): DialogResultCode {
  const code = stdout.trim().split("|")[0] as DialogResultCode;
  const known: DialogResultCode[] = [
    "ok",
    "invalid-path",
    "path-not-found",
    "accessibility-denied",
    "automation-denied",
    "no-dialog",
    "focus-lost",
    "modifiers-held",
    "go-to-timeout",
  ];
  return known.includes(code) ? code : "no-dialog";
}

export function resultForCode(code: DialogResultCode): DialogResult {
  switch (code) {
    case "ok":
      return { ok: true, code, message: "Path sent to the dialog." };
    case "invalid-path":
      return { ok: false, code, message: "The path is not valid." };
    case "path-not-found":
      return { ok: false, code, message: "The path was not found." };
    case "accessibility-denied":
      return { ok: false, code, message: "Raycast needs Accessibility access to control the dialog." };
    case "automation-denied":
      return { ok: false, code, message: "Raycast needs Automation access to control System Events." };
    case "focus-lost":
      return { ok: false, code, message: "The dialog lost focus before the path was sent." };
    case "modifiers-held":
      return { ok: false, code, message: "Modifier keys were still held, so no keys were sent." };
    case "go-to-timeout":
      return { ok: false, code, message: "The Go to Folder sheet did not appear." };
    case "no-dialog":
      return { ok: false, code, message: "No Open/Save dialog was found in the front app." };
  }
}

export function runOsascript(args: string[], timeoutMs: number): Promise<OsascriptRun> {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/osascript", args, { timeout: timeoutMs, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) {
        const enriched = error as Error & { stdout?: string; stderr?: string };
        enriched.stdout = String(stdout ?? "");
        enriched.stderr = String(stderr ?? "");
        reject(enriched);
        return;
      }
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

export interface DialogUi {
  closeMainWindow: () => Promise<void>;
  showHUD: (title: string) => Promise<void>;
  showToast: (opts: { style: unknown; title: string; message?: string; primaryAction?: unknown }) => Promise<unknown>;
  ToastStyleFailure: unknown;
  openAccessibilitySettings: () => Promise<void>;
  openAutomationSettings: () => Promise<void>;
  exists?: (target: string) => Promise<boolean>;
}

async function showFailure(result: DialogResult, ui: DialogUi, hud: boolean): Promise<DialogResult> {
  if (hud) {
    await ui.showHUD(result.message);
    return result;
  }
  if (result.code === "accessibility-denied") {
    await ui.showToast({
      style: ui.ToastStyleFailure,
      title: "Accessibility access is off",
      message: "Allow Raycast to control your Mac, then try again.",
      primaryAction: {
        title: "Open Accessibility Settings",
        onAction: () => void ui.openAccessibilitySettings(),
      },
    });
    return result;
  }
  if (result.code === "automation-denied") {
    await ui.showToast({
      style: ui.ToastStyleFailure,
      title: "Automation access is off",
      message: "Allow Raycast to control System Events, then try again.",
      primaryAction: {
        title: "Open Automation Settings",
        onAction: () => void ui.openAutomationSettings(),
      },
    });
    return result;
  }
  await ui.showToast({ style: ui.ToastStyleFailure, title: "Could not send path", message: result.message });
  return result;
}

/** Chooses which path to send for a row. Save panels should receive a folder, not a file name. */
export function dialogPathForRow(row: { path: string; isDirectory: boolean }, kind: "open" | "save"): string {
  if (row.isDirectory) return row.path;
  return kind === "save" ? path.dirname(row.path) : row.path;
}

/** Appends the raw AppleScript error to a failure message, so a HUD shows what actually failed. */
function withDetail(result: DialogResult, detail: string): DialogResult {
  if (result.ok || detail === "") return result;
  return { ...result, message: `${result.message} [${detail}]` };
}

export async function sendPathToDialog(target: string, run: OsascriptRunner, ui: DialogUi): Promise<DialogResult> {
  const invalid = validateDialogPath(target);
  if (invalid) return showFailure(invalid, ui, false);

  const exists = ui.exists ?? (async (value: string) => (await statEntry(value)) !== null);
  if (!(await exists(target))) {
    return showFailure(resultForCode("path-not-found"), ui, false);
  }

  try {
    await run(["-e", DIALOG_PREFLIGHT_SCRIPT], DIALOG_TIMEOUT_MS);
  } catch (error) {
    const code = classifyDialogError(error);
    return showFailure(resultForCode(code), ui, false);
  }

  await ui.closeMainWindow();

  try {
    const out = await run(["-e", DIALOG_SCRIPT, target], DIALOG_TIMEOUT_MS);
    const code = parseDialogScriptResult(out.stdout);
    const result = withDetail(resultForCode(code), parseDialogScriptDetail(out.stdout));
    if (!result.ok) {
      console.error("[dialog] script result:", out.stdout.trim());
      return showFailure(result, ui, true);
    }
    return result;
  } catch (error) {
    const code = classifyDialogError(error);
    const full = errorText(error).replace(/\s+/g, " ").trim();
    console.error("[dialog] osascript failed:", full);
    return showFailure(withDetail(resultForCode(code), full.slice(0, 140)), ui, true);
  }
}
