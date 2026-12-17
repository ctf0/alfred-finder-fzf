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
  const { file, args, cwd, timeoutMs, env, input, maxLines, maxRecords, recordSeparator, signal } = options;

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
    let newlines = 0;
    let records = 0;
    let timedOut = false;
    let truncated = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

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

    timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child);
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    const separatorCode = recordSeparator === undefined ? -1 : recordSeparator.charCodeAt(0);
    child.stdout?.on("data", (chunk: string) => {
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
      'printf "%s" "$FZF_DEFAULT_COMMAND"',
    ].join("\n");
  }
  return [
    ...prefix,
    'printf "%s\\n" "$(command -v fzf)"',
    'printf "%s\\n" "$(command -v fd)"',
    'printf "%s" "$FZF_DEFAULT_COMMAND"',
  ].join("\n");
}

export function parseShellContext(stdout: string, shellPath: string): ShellContext {
  const lines = stdout.split("\n");
  const fzfPath = (lines[0] ?? "").trim();
  const fdPath = (lines[1] ?? "").trim();
  const defaultCommand = lines.slice(2).join("\n").trim();
  return { shellPath, fzfPath, fdPath, defaultCommand, hasFd: fdPath.length > 0 };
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

/** Starts a detached login-shell command for a custom action and resolves once spawned. */
export function runShellAction(options: {
  shellPath: string;
  command: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = buildListingScript(options.shellPath);
    const child = spawn(options.shellPath, shellArgs(options.shellPath, script, options.cwd), {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, ...options.env, FFF_CMD: options.command },
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

export function stripTerminalNoise(value: string): string {
  return value
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, "")
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "");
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
