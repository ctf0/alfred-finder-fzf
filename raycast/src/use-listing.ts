import { Toast } from "@raycast/api";
import { useEffect, useRef, useState } from "react";
import { homedir } from "node:os";
import path from "node:path";

import { ListingCache, type Listing } from "./lib/cache";
import { refreshShell, useAppState } from "./lib/app-state";
import { filterRows } from "./lib/filter";
import { isAutomationDenied, readFinderState } from "./lib/finder";
import {
  mapWithConcurrency,
  normalizePath,
  relativePath,
  resolveFinderRoot,
  sortBrowseEntries,
  statEntry,
  type NamedEntry,
} from "./lib/files";
import { depthCacheKey, isDepthLimited, parseQuery, usesExactMatch, type SearchMode } from "./lib/query";
import { createIgnoreMatcher, loadIgnoreRules } from "./lib/ignore";
import {
  buildListingCommand,
  isAbortError,
  parseListingOutput,
  resolveShellPath,
  runBrowse,
  runFdListing,
  runFzf,
  runListing,
} from "./lib/shell";

export type Scope = "finder" | "home" | "everything";

export const BROWSE_LIMIT = 300;
const STAT_CONCURRENCY = 32;
const FZF_RECORD_MARGIN = 64;

export interface Settings {
  searchMode: SearchMode;
  cacheTtlMs: number;
  maxResults: number;
  /** Max depth for a bare-colon (":") search. Null runs the listing command unchanged. */
  anyDepth: number | null;
  /** When true, fd also honors .gitignore, .ignore, and .fdignore. When false (default), fd runs with --no-ignore and only .rayignore rules filter results. */
  respectIgnoreFiles: boolean;
  /** Retries a depth-limited search at unlimited depth when it finds nothing, and flags the rows. */
  autoExpandDepth: boolean;
}

export interface Row {
  path: string;
  name: string;
  relativePath: string;
  isDirectory: boolean;
  size: number | null;
  modifiedAt: number | null;
  linkTarget: string | null;
  isParent: boolean;
  isBroken: boolean;
}

export type ViewError = { kind: "automation" } | { kind: "listing"; message: string } | { kind: "fzf-missing" };

export interface ListingState {
  root: string | null;
  currentPath: string | null;
  shellPath: string;
  rows: Row[];
  isLoading: boolean;
  error: ViewError | null;
  browseNotice: string | null;
  /** True when a depth search auto-expanded to unlimited depth; the view shows a cue for it. */
  depthExpanded: boolean;
  goUp: () => void;
  /** Reloads listings without re-probing the shell. Used when a pushed child pops, so pop stays instant. */
  revalidate: () => void;
  refresh: () => void;
  setCurrentPath: (next: string) => void;
}

interface DeepResult {
  key: string;
  rows: Row[];
  error: ViewError | null;
  /** True when the rows came from the unlimited-depth pass after the requested depth found nothing. */
  depthExpanded: boolean;
}

const cache = new ListingCache<Listing>();

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function useDebouncedValue(value: string, delay: number): string {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    if (value.trim() === "") {
      setDebounced(value);
      return;
    }
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);

  return debounced;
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

export function useListing(options: {
  scope: Scope;
  query: string;
  settings: Settings;
  onNotice: (message: string, style?: Toast.Style) => void;
  initialPath?: string;
  isRoot?: boolean;
}): ListingState {
  const { scope, query, settings, onNotice, initialPath } = options;

  const { shell } = useAppState();
  const [root, setRoot] = useState<string | null>(() => initialPath ?? null);
  const [currentPath, setCurrentPathState] = useState<string | null>(() => initialPath ?? null);
  const [browseRows, setBrowseRows] = useState<Row[]>([]);
  const [browseLoading, setBrowseLoading] = useState(true);
  const [browseError, setBrowseError] = useState<ViewError | null>(null);
  const [browseNotice, setBrowseNotice] = useState<string | null>(null);
  const [deepResult, setDeepResult] = useState<DeepResult | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  // Mirrors currentPath so the scope effect can compare the target against the path the last render showed.
  const currentPathRef = useRef(currentPath);
  currentPathRef.current = currentPath;

  const noticeRef = useRef(onNotice);
  noticeRef.current = onNotice;
  const seenNotices = useRef(new Set<string>());
  const notify = (message: string, style?: Toast.Style, once = true) => {
    if (once && seenNotices.current.has(message)) return;
    seenNotices.current.add(message);
    noticeRef.current(message, style);
  };
  const notifyRef = useRef(notify);
  notifyRef.current = notify;

  useEffect(() => {
    cache.configure(settings.cacheTtlMs);
  }, [settings.cacheTtlMs]);

  const setCurrentPath = (next: string) => {
    if (next === currentPath) {
      // Same path: a state write would not re-fire the listing effect and would strand browseLoading
      // at true. Re-run the listing instead.
      setRefreshToken((token) => token + 1);
      return;
    }
    setCurrentPathState(next);
    setBrowseRows([]);
    setBrowseError(null);
    setBrowseNotice(null);
    setBrowseLoading(true);
    setDeepResult(null);
  };

  // Shared listings survive query changes (single-flight); only a folder change, refresh, or unmount kills them.
  const listingSignalRef = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    listingSignalRef.current = controller;
    return () => {
      controller.abort();
    };
  }, [currentPath, refreshToken]);

  useEffect(() => {
    // Pushed child views start at their folder. They never resolve a Finder scope or flash a blank state.
    if (initialPath !== undefined) return;

    let cancelled = false;

    // A scope that resolves to the path already on screen cannot re-fire the listing effect by
    // writing the same currentPath, which would strand browseLoading at true. Re-run the listing
    // instead. The reset lives in the changed-path branch: resetting before knowing the target
    // would null currentPath and the same-path branch would never restore it.
    const resetForRetarget = () => {
      setRoot(null);
      setCurrentPathState(null);
      setBrowseError(null);
      setBrowseRows([]);
      setBrowseNotice(null);
      setBrowseLoading(true);
      setDeepResult(null);
    };

    const applyTarget = (target: string) => {
      if (cancelled) return;
      if (target === currentPathRef.current) {
        setRoot(target);
        setRefreshToken((token) => token + 1);
        return;
      }
      resetForRetarget();
      setRoot(target);
      setCurrentPathState(target);
    };

    if (scope === "home") {
      applyTarget(homedir());
      return () => {
        cancelled = true;
      };
    }
    if (scope === "everything") {
      applyTarget(path.sep);
      return () => {
        cancelled = true;
      };
    }

    // Finder scope resolves async; blank the view while it runs.
    resetForRetarget();

    const resolve = async () => {
      try {
        applyTarget(await resolveFinderPath());
      } catch (resolveError) {
        if (cancelled) return;
        setBrowseError(
          isAutomationDenied(resolveError)
            ? { kind: "automation" }
            : { kind: "listing", message: messageOf(resolveError) },
        );
        setBrowseLoading(false);
      }
    };

    void resolve();
    return () => {
      cancelled = true;
    };
  }, [scope, initialPath]);

  // One depth-1 listing per folder. Plain search filters these rows locally in JS.
  useEffect(() => {
    if (!shell || !currentPath) return;

    let cancelled = false;
    const listingSignal = listingSignalRef.current?.signal;
    setBrowseLoading(true);
    setBrowseError(null);
    setBrowseNotice(null);

    const load = async () => {
      try {
        const key = `${currentPath}\u0000browse\u0000${settings.respectIgnoreFiles ? "respect" : "all"}`;
        let canCache = true;
        const listing = await cache.load(
          key,
          async () => {
            const result = await runBrowse({
              shellPath: shell.shellPath,
              fdPath: shell.fdPath,
              root: currentPath,
              respectIgnoreFiles: settings.respectIgnoreFiles,
              signal: listingSignal,
            });
            canCache = result.code === 0 && !result.timedOut && !result.truncated;
            if (result.permissionSkipped) {
              notifyRef.current("Some folders were skipped. Grant Full Disk Access to Raycast.");
            }
            if (result.truncated) notifyRef.current("Listing stopped at 200,000 entries.");
            if (result.code !== 0 && result.stdout === "" && !result.timedOut) {
              throw new Error(result.stderr.trim() || "Could not list this folder.");
            }
            return { text: result.stdout, lineCount: result.lineCount };
          },
          () => canCache,
        );

        if (cancelled) return;

        const names = parseListingOutput(listing.text);
        const stats = await mapWithConcurrency(names, STAT_CONCURRENCY, async (name) => {
          const stat = await statEntry(path.join(currentPath, name));
          return stat ? { name, ...stat } : null;
        });
        if (cancelled) return;

        const patterns = await loadIgnoreRules(currentPath);
        const ignored = createIgnoreMatcher(patterns);
        const present = stats.filter(
          (entry): entry is NamedEntry => entry !== null && !ignored(entry.name, entry.isDirectory),
        );
        const sorted = sortBrowseEntries(present);
        const visible = sorted.slice(0, BROWSE_LIMIT);
        const nextRows: Row[] = visible.map((entry) => ({
          path: path.join(currentPath, entry.name),
          name: entry.name,
          relativePath: entry.name,
          isDirectory: entry.isDirectory,
          size: entry.size,
          modifiedAt: entry.modifiedAt,
          linkTarget: entry.linkTarget,
          isParent: false,
          isBroken: entry.isBroken ?? false,
        }));

        setBrowseNotice(
          sorted.length > BROWSE_LIMIT
            ? `Showing first ${BROWSE_LIMIT} of ${sorted.length} items. Press ⌘R to refresh.`
            : null,
        );
        setBrowseRows(nextRows);
      } catch (loadError) {
        if (cancelled || isAbortError(loadError)) return;
        console.error("[finder-fzf] browse listing failed", loadError);
        setBrowseError({ kind: "listing", message: messageOf(loadError) });
        setBrowseRows([]);
      } finally {
        if (!cancelled) setBrowseLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [shell?.shellPath, shell?.fdPath, currentPath, root, refreshToken, settings.respectIgnoreFiles]);

  const debouncedQuery = useDebouncedValue(query, 300);
  // Plain queries filter loaded rows synchronously; only depth-prefixed queries need a shell scan.
  const rawParsed = parseQuery(query);
  const effectiveQuery = rawParsed.depthMode === "default" ? query : debouncedQuery;
  const parsed = parseQuery(effectiveQuery);
  const exact = usesExactMatch(settings.searchMode, parsed.invert);
  const isDeep = parsed.text !== "" && parsed.depthMode !== "default";
  const deepRequestKey = `${currentPath ?? ""}\u0000${depthCacheKey(parsed)}\u0000${exact ? "exact" : "fuzzy"}\u0000${parsed.text}`;
  // Start the listing as soon as a depth prefix is typed instead of waiting for the query debounce.
  // "any" is the bare ":" prefix: it searches every depth.
  const typedDepth = rawParsed.depthMode === "default" ? null : rawParsed.depthMode === "set" ? rawParsed.depth : "any";
  const runDeepQuery =
    isDeep &&
    typedDepth !== null &&
    rawParsed.depthMode === parsed.depthMode &&
    (parsed.depthMode !== "set" || parsed.depth === typedDepth);

  // Depth-prefixed queries list at the requested depth ("any" lists every depth), then rank with fzf.
  useEffect(() => {
    if (!shell || !currentPath || typedDepth === null) return;
    const depthMode = parsed.depthMode;
    const depth = typedDepth === "any" ? null : typedDepth;

    const requestKey = deepRequestKey;
    let cancelled = false;
    const fzfController = new AbortController();

    if (!shell.fzfPath) {
      if (runDeepQuery)
        setDeepResult({ key: requestKey, rows: [], error: { kind: "fzf-missing" }, depthExpanded: false });
      return;
    }
    if (runDeepQuery) setDeepResult(null);

    const load = async () => {
      try {
        // A capped ":" behaves exactly like "N:"; a blank cap runs the listing command unchanged.
        const capped = depthMode === "any" && settings.anyDepth !== null;
        const built = buildListingCommand({
          defaultCommand: shell.defaultCommand,
          hasFd: shell.hasFd,
          depthMode: capped ? "set" : depthMode,
          depth: capped ? settings.anyDepth : depth,
          respectIgnoreFiles: settings.respectIgnoreFiles,
        });
        if (!built.depthApplied) {
          notifyRef.current("FZF_DEFAULT_COMMAND has no depth flag; running it unchanged.");
        }
        const listingSignal = listingSignalRef.current?.signal;
        // Only an explicit "N:" query may auto-expand; a bare ":" already searches to any depth.
        const depthLimited = isDepthLimited(depthMode);
        const patterns = await loadIgnoreRules(currentPath);
        const ignored = createIgnoreMatcher(patterns);

        const runPass = async (expanded: boolean): Promise<Row[]> => {
          const commandKey = expanded
            ? shell.fdPath
              ? `fd --hidden${settings.respectIgnoreFiles ? "" : " --no-ignore"}`
              : "find . -mindepth 1"
            : built.command;
          // The expanded listing is depth-independent, so its cache key is too.
          const key = expanded
            ? `${currentPath}\u0000any\u0000${commandKey}`
            : `${currentPath}\u0000${depthCacheKey(rawParsed)}\u0000${built.command}`;
          let canCache = true;

          const listing = await cache.load(
            key,
            async () => {
              const result = expanded
                ? shell.fdPath
                  ? await runFdListing({
                      fdPath: shell.fdPath,
                      root: currentPath,
                      depth: null,
                      respectIgnoreFiles: settings.respectIgnoreFiles,
                      signal: listingSignal,
                    })
                  : await runListing({
                      shellPath: shell.shellPath,
                      root: currentPath,
                      command: "find . -mindepth 1",
                      signal: listingSignal,
                    })
                : built.usedFallback && shell.fdPath
                  ? await runFdListing({
                      fdPath: shell.fdPath,
                      root: currentPath,
                      depth: capped ? settings.anyDepth : depth,
                      respectIgnoreFiles: settings.respectIgnoreFiles,
                      signal: listingSignal,
                    })
                  : await runListing({
                      shellPath: shell.shellPath,
                      root: currentPath,
                      command: built.command,
                      signal: listingSignal,
                    });
              canCache = result.code === 0 && !result.timedOut && !result.truncated;
              if (result.permissionSkipped) {
                notifyRef.current("Some folders were skipped. Grant Full Disk Access to Raycast.");
              }
              if (result.truncated) notifyRef.current("Listing stopped at 200,000 entries.");
              if (result.code !== 0 && result.stdout === "" && !result.timedOut) {
                throw new Error(result.stderr.trim() || "The file listing failed.");
              }
              if (result.timedOut && result.stdout !== "") {
                notifyRef.current("The scan timed out after 10 s. Showing partial results.");
              }
              return { text: result.stdout, lineCount: result.lineCount };
            },
            () => canCache,
          );

          if (cancelled || !runDeepQuery) return [];

          const fzf = await runFzf({
            fzfPath: shell.fzfPath,
            query: parsed.text,
            input: listing.text,
            exact,
            maxResults: settings.maxResults + FZF_RECORD_MARGIN,
            signal: fzfController.signal,
          });
          if (cancelled) return [];

          if (fzf.code !== 0 && fzf.code !== 1 && !fzf.timedOut && !fzf.truncated) {
            throw new Error(fzf.stderr.trim() || `fzf exited with status ${fzf.code}`);
          }
          if (fzf.timedOut) {
            notifyRef.current("Search timed out. Narrow the query or switch scope.");
          }

          const matches = fzf.paths
            .filter((match) => path.basename(match) !== ".DS_Store")
            .filter((match) => !ignored(match.replace(/^\.\//, ""), false))
            .slice(0, settings.maxResults);
          const stats = await mapWithConcurrency(matches, STAT_CONCURRENCY, (match) => {
            const absolute = path.resolve(currentPath, match);
            return statEntry(absolute).then((stat) => (stat ? { absolute, stat } : null));
          });
          if (cancelled) return [];

          const nextRows: Row[] = [];
          for (const item of stats) {
            if (!item) continue;
            nextRows.push({
              path: item.absolute,
              name: path.basename(item.absolute),
              relativePath: relativePath(currentPath, item.absolute),
              isDirectory: item.stat.isDirectory,
              size: item.stat.size,
              modifiedAt: item.stat.modifiedAt,
              linkTarget: item.stat.linkTarget,
              isParent: false,
              isBroken: item.stat.isBroken ?? false,
            });
          }
          return nextRows;
        };

        let rows = await runPass(false);
        let depthExpanded = false;
        if (settings.autoExpandDepth && depthLimited && runDeepQuery && rows.length === 0 && !cancelled) {
          try {
            const expandedRows = await runPass(true);
            if (expandedRows.length > 0) {
              rows = expandedRows;
              depthExpanded = true;
              notifyRef.current(
                "No matches at the requested depth — searched to any depth",
                Toast.Style.Success,
                false,
              );
            }
          } catch {
            // The expanded pass failing keeps the empty result from the original depth.
          }
        }
        if (cancelled || !runDeepQuery) return;

        setDeepResult({ key: requestKey, rows, error: null, depthExpanded });
      } catch (loadError) {
        if (cancelled || isAbortError(loadError)) return;
        if (!runDeepQuery) return;
        console.error("[finder-fzf] deep listing failed", loadError);
        setDeepResult({
          key: requestKey,
          rows: [],
          error: { kind: "listing", message: messageOf(loadError) },
          depthExpanded: false,
        });
      }
    };

    void load();
    return () => {
      cancelled = true;
      fzfController.abort();
    };
  }, [
    shell?.shellPath,
    shell?.fzfPath,
    shell?.fdPath,
    shell?.defaultCommand,
    shell?.hasFd,
    currentPath,
    typedDepth,
    runDeepQuery,
    deepRequestKey,
    refreshToken,
    settings.maxResults,
    settings.anyDepth,
    settings.respectIgnoreFiles,
    settings.autoExpandDepth,
  ]);

  let rows: Row[];
  let error: ViewError | null;
  let isLoading: boolean;
  if (!currentPath) {
    rows = [];
    error = browseError;
    isLoading = browseLoading;
  } else if (!isDeep) {
    rows = parsed.text === "" ? browseRows : filterRows(browseRows, parsed, settings.searchMode);
    error = browseError;
    isLoading = browseLoading;
  } else if (deepResult && deepResult.key === deepRequestKey) {
    rows = deepResult.rows;
    error = deepResult.error;
    isLoading = false;
  } else {
    rows = [];
    error = null;
    isLoading = true;
  }

  const revalidate = () => {
    cache.clear();
    setDeepResult(null);
    setRefreshToken((token) => token + 1);
  };

  const refresh = () => {
    revalidate();
    void refreshShell(true);
  };

  const goUp = () => {
    if (!currentPath) return;
    const parent = path.dirname(currentPath);
    if (parent === currentPath) return;
    setCurrentPath(parent);
  };

  return {
    root,
    currentPath,
    shellPath: shell?.shellPath ?? resolveShellPath(),
    rows,
    isLoading,
    error,
    browseNotice: !isDeep && parsed.text === "" ? browseNotice : null,
    depthExpanded: isDeep && deepResult !== null && deepResult.key === deepRequestKey && deepResult.depthExpanded,
    goUp,
    revalidate,
    refresh,
    setCurrentPath,
  };
}
