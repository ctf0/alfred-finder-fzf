import { spawn } from "node:child_process";
import path from "node:path";

import type { DepthMode } from "./query";
import { countLines } from "./text";

export const DEFAULT_LISTING_TIMEOUT_MS = 10_000;
export const FZF_TIMEOUT_MS = 2_000;
export const SHELL_PROBE_TIMEOUT_MS = 3_000;
export const MAX_LISTING_LINES = 200_000;

export interface ShellContext {
  shellPath: string;
  fzfPath: string;
  fdPath: string;
  /** Absolute path of ripgrep, or "" when it is missing. Contents search needs it. */
  rgPath: string;
  defaultCommand: string;
  hasFd: boolean;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
  truncated: boolean;
  lineCount: number;
}

export interface ListingResult extends CommandResult {
  permissionSkipped: boolean;
}

interface CommandOptions {
  file: string;
  args: string[];
  cwd?: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  input?: string;
  maxLines?: number;
  maxRecords?: number;
  /**
   * Streams stdout one line at a time instead of collecting it (the result's stdout stays empty).
   * Return true to stop the run; the result is then marked truncated.
   */
  onLine?: (line: string) => boolean;
  recordSeparator?: string;
  signal?: AbortSignal;
}

function abortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function killProcessGroup(child: { pid?: number; kill: (signal?: NodeJS.Signals) => boolean }): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

export function runCommand(options: CommandOptions): Promise<CommandResult> {
  const { file, args, cwd, timeoutMs, env, input, maxLines, maxRecords, onLine, recordSeparator, signal } = options;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    const child = spawn(file, args, {
      cwd,
      detached: true,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      env: env ?? process.env,
    });

    let stdout = "";
    let stderr = "";
    let pending = "";
    let newlines = 0;
    let records = 0;
    let timedOut = false;
    let truncated = false;
    let settled = false;

    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      action();
    };

    const onAbort = () => {
      killProcessGroup(child);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child);
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    const separatorCode = recordSeparator === undefined ? -1 : recordSeparator.charCodeAt(0);
    const stopAfter = (line: string) => {
      if (onLine?.(line)) {
        truncated = true;
        killProcessGroup(child);
      }
    };
    child.stdout?.on("data", (chunk: string) => {
      if (onLine) {
        if (truncated) return;
        pending += chunk;
        for (let end = pending.indexOf("\n"); end !== -1 && !truncated; end = pending.indexOf("\n")) {
          const line = pending.slice(0, end);
          pending = pending.slice(end + 1);
          stopAfter(line);
        }
        return;
      }
      stdout += chunk;
      if (maxLines === undefined && maxRecords === undefined) return;
      for (let index = 0; index < chunk.length; index++) {
        const code = chunk.charCodeAt(index);
        if (code === 10) newlines += 1;
        if (code === separatorCode) records += 1;
      }
      const overLines = maxLines !== undefined && newlines > maxLines;
      const overRecords = maxRecords !== undefined && records > maxRecords;
      if (!truncated && (overLines || overRecords)) {
        truncated = true;
        killProcessGroup(child);
      }
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => finish(() => reject(error)));
    child.on("close", (code) =>
      finish(() => {
        // A process killed because the caller aborted must not look like a failed listing:
        // it exits with no code and no output, which callers read as a listing failure.
        if (signal?.aborted) {
          reject(abortError());
          return;
        }
        if (onLine && !truncated && pending !== "") stopAfter(pending);
        resolve({ stdout, stderr, code, timedOut, truncated, lineCount: newlines });
      }),
    );

    if (input !== undefined && child.stdin) {
      child.stdin.on("error", () => {
        // fzf can exit before consuming stdin; the close handler reports the result.
      });
      child.stdin.end(input);
    }
  });
}

export function resolveShellPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.SHELL?.trim() || "/bin/zsh";
}

export function isFishShell(shellPath: string): boolean {
  return path.basename(shellPath) === "fish";
}

function rcLine(shellPath: string): string | null {
  const name = path.basename(shellPath);
  if (name === "zsh") {
    return '{ source "${ZDOTDIR:-$HOME}/.zshrc"; } >/dev/null 2>&1 || true';
  }
  if (name === "bash") {
    return "{ [ -f ~/.bashrc ] && source ~/.bashrc; } >/dev/null 2>&1 || true";
  }
  if (name === "fish") {
    return "if test -f ~/.config/fish/config.fish; source ~/.config/fish/config.fish >/dev/null 2>&1; end";
  }
  return null;
}

export function buildProbeScript(shellPath: string): string {
  const rc = rcLine(shellPath);
  const prefix = rc ? [rc] : [];
  if (isFishShell(shellPath)) {
    return [
      ...prefix,
      "printf '%s\\n' (command -v fzf)",
      "printf '%s\\n' (command -v fd)",
      "printf '%s\\n' (command -v rg)",
      'printf "%s" "$FZF_DEFAULT_COMMAND"',
    ].join("\n");
  }
  return [
    ...prefix,
    'printf "%s\\n" "$(command -v fzf)"',
    'printf "%s\\n" "$(command -v fd)"',
    'printf "%s\\n" "$(command -v rg)"',
    'printf "%s" "$FZF_DEFAULT_COMMAND"',
  ].join("\n");
}

export function parseShellContext(stdout: string, shellPath: string): ShellContext {
  const lines = stdout.split("\n");
  const fzfPath = (lines[0] ?? "").trim();
  const fdPath = (lines[1] ?? "").trim();
  // `command -v` prints an alias definition when rg is aliased; only an absolute path can be spawned.
  const rgLine = (lines[2] ?? "").trim();
  const rgPath = path.isAbsolute(rgLine) ? rgLine : "";
  const defaultCommand = lines.slice(3).join("\n").trim();
  return { shellPath, fzfPath, fdPath, rgPath, defaultCommand, hasFd: fdPath.length > 0 };
}

export async function resolveShellContext(shellPath = resolveShellPath()): Promise<ShellContext> {
  const result = await runCommand({
    file: shellPath,
    args: ["-l", "-c", buildProbeScript(shellPath)],
    timeoutMs: SHELL_PROBE_TIMEOUT_MS,
  });
  return parseShellContext(result.stdout, shellPath);
}

export interface DepthRewrite {
  command: string;
  matched: boolean;
}

function maskQuoted(command: string): string {
  const chars = command.split("");
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let index = 0; index < chars.length; index++) {
    const char = chars[index];
    if (quote === "'") {
      if (char === "'") quote = null;
      chars[index] = "\u0000";
      continue;
    }
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quote = null;
      chars[index] = "\u0000";
      continue;
    }
    if (escaped) {
      escaped = false;
      chars[index] = "\u0000";
      continue;
    }
    if (char === "\\") {
      escaped = true;
      chars[index] = "\u0000";
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      chars[index] = "\u0000";
    }
  }

  return chars.join("");
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

function applyEdits(source: string, edits: Edit[]): string {
  let result = source;
  for (const edit of [...edits].sort((left, right) => right.start - left.start)) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }
  return result;
}

/**
 * Rewrites the depth of the configured listing command.
 * Returns `matched: false` when a depth was requested but no supported flag exists.
 */
export function rewriteDepth(command: string, depthMode: DepthMode, depth: number | null): DepthRewrite {
  if (depthMode === "default" || depthMode === "any") return { command, matched: true };
  if (depth === null || depth <= 0) return { command, matched: true };

  const masked = maskQuoted(command);
  const edits: Edit[] = [];
  const replacement = String(depth);

  const equals = /(^|[ \t])(--max-depth|--maxdepth|-maxdepth)=([0-9]+)/g;
  for (const match of masked.matchAll(equals)) {
    const start = match.index ?? 0;
    const leader = match[1];
    const flag = match[2];
    const whole = match[0];
    edits.push({
      start,
      end: start + whole.length,
      text: `${leader}${flag}=${replacement}`,
    });
  }

  const spaced = /(^|[ \t])(--max-depth|--maxdepth|-maxdepth|-d)([ \t]+)([0-9]+)/g;
  for (const match of masked.matchAll(spaced)) {
    const start = match.index ?? 0;
    const leader = match[1];
    const flag = match[2];
    const gap = match[3];
    const whole = match[0];
    edits.push({
      start,
      end: start + whole.length,
      text: `${leader}${flag}${gap}${replacement}`,
    });
  }

  const compact = /(^|[ \t])(-d)([0-9]+)/g;
  for (const match of masked.matchAll(compact)) {
    const start = match.index ?? 0;
    const leader = match[1];
    const whole = match[0];
    edits.push({
      start,
      end: start + whole.length,
      text: `${leader}-d${replacement}`,
    });
  }

  if (edits.length === 0) return { command, matched: false };
  return { command: applyEdits(command, edits), matched: true };
}

export interface ListingCommand {
  command: string;
  depthApplied: boolean;
  usedFallback: boolean;
}

export function buildListingCommand(options: {
  defaultCommand: string;
  hasFd: boolean;
  depthMode: DepthMode;
  depth: number | null;
  /** Adds --no-ignore to the generated fd command unless built-in ignore files are respected. A configured FZF_DEFAULT_COMMAND runs unchanged. */
  respectIgnoreFiles?: boolean;
}): ListingCommand {
  const ignoreFlag = options.respectIgnoreFiles ? "" : " --no-ignore";
  const configured = options.defaultCommand.trim();
  if (configured === "") {
    if (options.hasFd) {
      const command =
        options.depthMode === "set"
          ? `fd --hidden${ignoreFlag} --max-depth ${options.depth}`
          : `fd --hidden${ignoreFlag}`;
      return { command, depthApplied: true, usedFallback: true };
    }
    const command =
      options.depthMode === "set" ? `find . -mindepth 1 -maxdepth ${options.depth}` : "find . -mindepth 1";
    return { command, depthApplied: true, usedFallback: true };
  }

  const rewrite = rewriteDepth(configured, options.depthMode, options.depth);
  return { command: rewrite.command, depthApplied: rewrite.matched, usedFallback: false };
}

export function buildListingScript(shellPath: string): string {
  const rc = rcLine(shellPath);
  if (isFishShell(shellPath)) {
    return [rc, 'cd -- "$argv[1]"; or exit 1', 'eval "$FFF_CMD"'].filter(Boolean).join("\n");
  }
  return [rc, 'cd -- "$1" || exit 1', 'eval "$FFF_CMD"'].filter(Boolean).join("\n");
}

/** Builds fd listing args: hidden always, an optional depth cap, and built-in ignore files honored only on request. */
export function buildFdArgs(depth: number | null, respectIgnoreFiles?: boolean): string[] {
  const args = depth === null ? ["--hidden"] : ["--hidden", "--max-depth", String(depth)];
  if (!respectIgnoreFiles) args.push("--no-ignore");
  return args;
}

export function buildBrowseScript(shellPath: string, respectIgnoreFiles?: boolean): string {
  const ignoreFlag = respectIgnoreFiles ? "" : " --no-ignore";
  const rc = rcLine(shellPath);
  if (isFishShell(shellPath)) {
    return [
      rc,
      'cd -- "$argv[1]"; or exit 1',
      "if command -v fd >/dev/null 2>&1",
      `  fd --hidden${ignoreFlag} --max-depth 1 .`,
      "else",
      "  find . -maxdepth 1 -mindepth 1",
      "end",
    ]
      .filter(Boolean)
      .join("\n");
  }
  return [
    rc,
    'cd -- "$1" || exit 1',
    "if command -v fd >/dev/null 2>&1; then",
    `  fd --hidden${ignoreFlag} --max-depth 1 .`,
    "else",
    "  find . -maxdepth 1 -mindepth 1",
    "fi",
  ]
    .filter(Boolean)
    .join("\n");
}

function shellArgs(shellPath: string, script: string, root: string): string[] {
  return isFishShell(shellPath) ? ["-l", "-c", script, root] : ["-l", "-c", script, "finder-fzf", root];
}

function toListingResult(result: CommandResult): ListingResult {
  return {
    ...result,
    lineCount: countLines(result.stdout),
    permissionSkipped: stderrIsPermissionNoise(result.stderr),
  };
}

export async function runListing(options: {
  shellPath: string;
  root: string;
  command: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<ListingResult> {
  const result = await runCommand({
    file: options.shellPath,
    args: shellArgs(options.shellPath, buildListingScript(options.shellPath), options.root),
    env: { ...process.env, FFF_CMD: options.command },
    timeoutMs: options.timeoutMs ?? DEFAULT_LISTING_TIMEOUT_MS,
    maxLines: MAX_LISTING_LINES,
    signal: options.signal,
  });

  return toListingResult(result);
}

export async function runFdListing(options: {
  fdPath: string;
  root: string;
  /** Null lists every depth. */
  depth: number | null;
  respectIgnoreFiles?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<ListingResult> {
  const result = await runCommand({
    file: options.fdPath,
    args: buildFdArgs(options.depth, options.respectIgnoreFiles),
    cwd: options.root,
    timeoutMs: options.timeoutMs ?? DEFAULT_LISTING_TIMEOUT_MS,
    maxLines: MAX_LISTING_LINES,
    signal: options.signal,
  });

  return toListingResult(result);
}

export async function runBrowse(options: {
  shellPath: string;
  fdPath?: string;
  root: string;
  respectIgnoreFiles?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<ListingResult> {
  const fdArgs = [...buildFdArgs(1, options.respectIgnoreFiles), "."];
  const result = await runCommand({
    file: options.fdPath || options.shellPath,
    args: options.fdPath
      ? fdArgs
      : shellArgs(options.shellPath, buildBrowseScript(options.shellPath, options.respectIgnoreFiles), options.root),
    cwd: options.fdPath ? options.root : undefined,
    timeoutMs: options.timeoutMs ?? DEFAULT_LISTING_TIMEOUT_MS,
    maxLines: MAX_LISTING_LINES,
    signal: options.signal,
  });

  return toListingResult(result);
}

/** How long a custom action may take to fail before it counts as launched. A GUI editor returns well inside it. */
export const SHELL_ACTION_GRACE_MS = 1_500;
const SHELL_ACTION_STDERR_LIMIT = 4_000;

/** Turns a failed action's stderr and exit code into one short line for a toast. */
export function shellActionFailure(stderr: string, code: number | null): string {
  const lines = stripTerminalNoise(stderr)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const detail = lines.slice(-3).join(" · ");
  if (detail) return detail.length > 300 ? `${detail.slice(0, 299)}…` : detail;
  if (code === null) return "The command was stopped before it finished.";
  return code === 127 ? "Command not found." : `The command exited with code ${code}.`;
}

/**
 * Runs a detached login-shell command for a custom action. It rejects when the shell cannot start or the
 * command fails within the grace period, with the command's stderr as the message ("command not found").
 * A command still running after the grace period counts as launched, and its later exit is ignored.
 */
export function runShellAction(options: {
  shellPath: string;
  command: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  graceMs?: number;
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = buildListingScript(options.shellPath);
    const child = spawn(options.shellPath, shellArgs(options.shellPath, script, options.cwd), {
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, ...options.env, FFF_CMD: options.command },
    });

    let stderr = "";
    let settled = false;
    const settle = (action: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      action();
    };

    child.stderr?.setEncoding("utf8");
    // The pipe stays open after settling so a long-running editor never gets SIGPIPE; it is just not read for errors.
    child.stderr?.on("data", (chunk: string) => {
      if (!settled && stderr.length < SHELL_ACTION_STDERR_LIMIT) stderr += chunk;
    });
    child.once("error", (error) => settle(() => reject(error)));
    child.once("close", (code) =>
      settle(() => {
        if (code === 0) resolve();
        else reject(new Error(shellActionFailure(stderr, code)));
      }),
    );
    const timer = setTimeout(
      () =>
        settle(() => {
          child.unref();
          (child.stderr as unknown as { unref?: () => void } | null)?.unref?.();
          resolve();
        }),
      options.graceMs ?? SHELL_ACTION_GRACE_MS,
    );
  });
}

export function stripTerminalNoise(value: string): string {
  return (
    value
      // eslint-disable-next-line no-control-regex -- strips ANSI OSC escape sequences
      .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, "")
      // eslint-disable-next-line no-control-regex -- strips ANSI CSI escape sequences
      .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/\r/g, "")
  );
}

export function parseListingOutput(raw: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const line of raw.split("\n")) {
    let name = line.replace(/\r$/, "");
    if (!name) continue;
    if (name.startsWith("./")) name = name.slice(2);
    if (!name || name === ".") continue;
    if (name.length > 1) name = name.replace(/\/+$/, "");
    if (path.basename(name) === ".DS_Store") continue;
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

export function parseFzfOutput(raw: string): string[] {
  const records = raw.includes("\u0000") ? raw.split("\u0000") : raw.split("\n");
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    const cleaned = stripTerminalNoise(record).replace(/\r$/, "");
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    paths.push(cleaned);
  }
  return paths;
}

export function stderrIsPermissionNoise(stderr: string): boolean {
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  return lines.every((line) => /Operation not permitted|EPERM|EACCES/.test(line));
}

export const RG_TIMEOUT_MS = 10_000;
/** `rg --max-count`: matching lines kept per file, so one huge file cannot fill the list. */
export const RG_MAX_COUNT_PER_FILE = 20;

export interface RgArgsOptions {
  pattern: string;
  /** Null searches without a depth cap. */
  depth: number | null;
  /** False matches the pattern as a literal string. */
  regex: boolean;
  /** True lets rg honor .gitignore, .ignore, and the other ignore files. */
  respectGitignore: boolean;
  /** Extra ignore files in .gitignore syntax, e.g. .rayignore. */
  ignoreFiles?: string[];
}

/**
 * Builds the rg argv. The pattern goes after `-e`, so a pattern that starts with "-" is never read as a flag.
 * `--json` reports the path, line number, and exact match offsets as data, so a path containing ":" still
 * parses. rg ignores `--max-columns` under `--json`, so the parser caps long lines itself. `.git` stays
 * excluded because `--hidden` would otherwise search it.
 */
export function buildRgArgs(options: RgArgsOptions): string[] {
  const args = [
    "--no-config",
    "--no-messages",
    "--color",
    "never",
    "--hidden",
    "--json",
    "--line-number",
    "--smart-case",
    "--max-count",
    String(RG_MAX_COUNT_PER_FILE),
    "--glob",
    "!.git",
  ];
  if (options.depth !== null) args.push("--max-depth", String(options.depth));
  if (!options.regex) args.push("--fixed-strings");
  if (!options.respectGitignore) args.push("--no-ignore");
  for (const file of options.ignoreFiles ?? []) args.push("--ignore-file", file);
  args.push("-e", options.pattern, "--", ".");
  return args;
}

export interface RgHit {
  /** Path relative to the search root. */
  path: string;
  line: number;
  /** 1-based character column of the first match, as editors count it. */
  column: number;
  /** The matched line, cut to RG_LINE_MAX_CHARS characters. */
  text: string;
  /**
   * 0-based character offsets of the first match in `text`. A match that runs past the cut is clamped to it;
   * null when the match starts beyond the cut.
   */
  matchStart: number | null;
  matchEnd: number | null;
}

/** Longest line kept, in characters. rg's `--max-columns` has no effect under `--json`. */
export const RG_LINE_MAX_CHARS = 300;

/* eslint-disable no-irregular-whitespace -- the next comment deliberately contains the literal U+2028/U+2029 characters it describes */
/* Records are split on \n only: a JSON record can hold the Unicode line separators ( " and " ) */
/* eslint-enable no-irregular-whitespace */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** rg wraps paths and lines as `{ text }`, or `{ bytes }` (base64) when they are not valid UTF-8. */
function rgText(value: unknown): string | null {
  const text = asRecord(value)?.text;
  return typeof text === "string" ? text : null;
}

/** The raw bytes of an rg data object: its UTF-8 `text`, or its base64 `bytes`. */
function rgBytes(value: unknown): Buffer | null {
  const record = asRecord(value);
  if (typeof record?.text === "string") return Buffer.from(record.text, "utf8");
  if (typeof record?.bytes === "string") return Buffer.from(record.bytes, "base64");
  return null;
}

/** Cuts `text` at the cap without splitting a surrogate pair. */
function capLine(text: string): string {
  if (text.length <= RG_LINE_MAX_CHARS) return text;
  let end = RG_LINE_MAX_CHARS;
  const before = text.charCodeAt(end - 1);
  const after = text.charCodeAt(end);
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end -= 1;
  return text.slice(0, end);
}

/** Parses one `rg --json` line. Only `match` records with a UTF-8 path yield a hit; the line may be any bytes. */
function parseRgRecord(record: string): RgHit | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(record);
  } catch {
    return null;
  }
  const message = asRecord(parsed);
  if (message?.type !== "match") return null;
  const data = asRecord(message.data);
  const rawPath = rgText(data?.path);
  const lineBytes = rgBytes(data?.lines);
  const line = data?.line_number;
  if (rawPath === null || rawPath === "" || lineBytes === null || typeof line !== "number") return null;

  const hitPath = rawPath.startsWith("./") ? rawPath.slice(2) : rawPath;
  const full = lineBytes.toString("utf8").replace(/\r?\n?$/, "");
  const submatches = data?.submatches;
  const first = Array.isArray(submatches) ? asRecord(submatches[0]) : null;
  const startByte = first?.start;
  const endByte = first?.end;

  // rg counts bytes; editors and JS strings count UTF-16 units, which differs after non-ASCII text.
  const charOffset = (byteOffset: number) => lineBytes.subarray(0, byteOffset).toString("utf8").length;
  const text = capLine(full);
  let matchStart: number | null = null;
  let matchEnd: number | null = null;
  let column = 1;
  if (typeof startByte === "number" && typeof endByte === "number" && startByte >= 0 && startByte <= endByte) {
    const start = charOffset(startByte);
    column = start + 1;
    if (start < text.length) {
      matchStart = start;
      matchEnd = Math.min(charOffset(endByte), text.length);
    }
  }
  return { path: hitPath, line, column, text, matchStart, matchEnd };
}

/**
 * Parses one `rg --json` line into `hits`. Returns true once `hits` holds more than `maxResults`
 * entries, which is the signal to stop rg.
 */
export function collectRgLine(hits: RgHit[], record: string, maxResults: number): boolean {
  const hit = parseRgRecord(record);
  if (hit) hits.push(hit);
  return hits.length > maxResults;
}

/** Parses `rg --json` output. Malformed lines (including a cut-off last line) and non-match records are skipped. */
export function parseRgOutput(raw: string): RgHit[] {
  const hits: RgHit[] = [];
  // Split on "\n" only: a raw U+2028 or U+2029 inside a record is data, not a line break.
  for (const record of raw.split("\n")) collectRgLine(hits, record, Infinity);
  return hits;
}

/** True when rg rejected the pattern itself (rg exits 2 and prints a regex parse error). */
export function isRgRegexError(stderr: string): boolean {
  return /regex parse error|error parsing regex|unrecognized escape|regex error/i.test(stderr);
}

export interface RgRun {
  hits: RgHit[];
  code: number | null;
  stderr: string;
  timedOut: boolean;
  /** True when the run stopped at maxResults hits. */
  truncated: boolean;
}

export async function runRg(
  options: RgArgsOptions & {
    rgPath: string;
    root: string;
    maxResults: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<RgRun> {
  // Each match record carries its whole line, so hits are parsed and capped as they arrive instead of
  // collecting stdout. rg is stopped at one hit past maxResults, which is what marks the run truncated.
  const hits: RgHit[] = [];
  const result = await runCommand({
    file: options.rgPath,
    args: buildRgArgs(options),
    cwd: options.root,
    timeoutMs: options.timeoutMs ?? RG_TIMEOUT_MS,
    onLine: (line) => collectRgLine(hits, line, options.maxResults),
    signal: options.signal,
  });

  return {
    hits: hits.slice(0, options.maxResults),
    code: result.code,
    stderr: result.stderr,
    timedOut: result.timedOut,
    truncated: hits.length > options.maxResults,
  };
}

export interface FzfRun {
  paths: string[];
  code: number | null;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

export async function runFzf(options: {
  fzfPath: string;
  query: string;
  input: string;
  exact: boolean;
  maxResults: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<FzfRun> {
  const base = options.exact ? ["--exact", "--filter", options.query] : ["--filter", options.query];
  const first = await runCommand({
    file: options.fzfPath,
    args: [...base, "--print0"],
    input: options.input,
    timeoutMs: options.timeoutMs ?? FZF_TIMEOUT_MS,
    maxRecords: options.maxResults,
    recordSeparator: "\u0000",
    signal: options.signal,
  });

  const unsupported = first.code === 2 && /unknown option|invalid option/i.test(first.stderr);
  const result = unsupported
    ? await runCommand({
        file: options.fzfPath,
        args: base,
        input: options.input,
        timeoutMs: options.timeoutMs ?? FZF_TIMEOUT_MS,
        maxRecords: options.maxResults,
        recordSeparator: "\n",
        signal: options.signal,
      })
    : first;

  return {
    paths: parseFzfOutput(result.stdout),
    code: result.code,
    stderr: result.stderr,
    timedOut: result.timedOut,
    truncated: result.truncated,
  };
}
