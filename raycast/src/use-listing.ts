import { Toast } from "@raycast/api";
import { useEffect, useRef, useState } from "react";
import { homedir } from "node:os";
import path from "node:path";

import { ListingCache, type Listing } from "./lib/cache";
import { refreshShell, useAppState } from "./lib/app-state";
import { filterRows } from "./lib/filter";
import { isAutomationDenied, resolveFinderPath } from "./lib/finder";
import { mapWithConcurrency, relativePath, sortBrowseEntries, statEntry, type NamedEntry } from "./lib/files";
import { effectiveGitignore } from "./lib/content-flags";
import { expandWordSpan } from "./lib/content-match";
import {
  contentDepth,
  depthCacheKey,
  isDepthLimited,
  parseQuery,
  shouldStartDepthListing,
  usesExactMatch,
  type SearchMode,
} from "./lib/query";
import { createIgnoreMatcher, existingIgnoreFiles, loadIgnoreRules } from "./lib/ignore";
import {
  buildListingCommand,
  isAbortError,
  isRgRegexError,
  MAX_LISTING_LINES,
  parseListingOutput,
  resolveShellPath,
  runBrowse,
  runFdListing,
  runFzf,
  runListing,
  runRg,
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
  /** Quiet time after the last keystroke before a depth search ("3:foo", ":foo") runs. */
  depthDebounceMs: number;
  /** When true, fd also honors .gitignore, .ignore, and .fdignore. When false (default), fd runs with --no-ignore and only .rayignore rules filter results. */
  respectIgnoreFiles: boolean;
  /** Retries a depth-limited search at unlimited depth when it finds nothing, and flags the rows. */
  autoExpandDepth: boolean;
  /** Default for a contents search (?text): skip files that .gitignore and friends exclude. The runtime toggle overrides it. */
  rgRespectGitignore: boolean;
}

export interface Row {
  /** Unique list id and selection key. Equals `path`, except for contents hits, which add `:line:column`. */
  id: string;
  path: string;
  name: string;
  relativePath: string;
  isDirectory: boolean;
  size: number | null;
  modifiedAt: number | null;
  linkTarget: string | null;
  isParent: boolean;
  isBroken: boolean;
  /** Line of a contents-search hit. Null for every other row. */
  line: number | null;
  /** 1-based character column of the first match on `line`. Null for every other row. */
  column: number | null;
  /** The matched line's text for a contents-search hit. Null for every other row. */
  lineText: string | null;
  /** 0-based character offsets in `lineText` of the matched word. Null for non-hits and when no match could be located. */
  matchStart: number | null;
  matchEnd: number | null;
}

export type ViewError =
  { kind: "automation" } | { kind: "listing"; message: string } | { kind: "fzf-missing" } | { kind: "rg-missing" };

/** A message shown with a contents search result: an invalid pattern or a capped list. */
export interface ContentNotice {
  message: string;
  invalidRegex: boolean;
}

/** Present while the query is a contents search (`?text`). The search runs only after `submit`. */
export interface ContentState {
  pattern: string;
  /** The `rg --max-depth` the query maps to. Null is unlimited. */
  depth: number | null;
  /** True once Enter ran the search for the current query. Editing the query resets it. */
  submitted: boolean;
  notice: ContentNotice | null;
  submit: () => void;
}

export interface ListingState {
  root: string | null;
  currentPath: string | null;
  /** The folder the listing reads from: `searchIn` during a path search, otherwise `currentPath`. */
  searchRoot: string | null;
  shellPath: string;
  rows: Row[];
  isLoading: boolean;
  error: ViewError | null;
  browseNotice: string | null;
  /** True when a depth search auto-expanded to unlimited depth; the view shows a cue for it. */
  depthExpanded: boolean;
  content: ContentState | null;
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

interface ContentResult {
  /** Identifies the query, folder and toggles the rows belong to. A result for another key is stale. */
  key: string;
  rows: Row[];
  error: ViewError | null;
  notice: ContentNotice | null;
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

export function useListing(options: {
  scope: Scope;
  query: string;
  settings: Settings;
  onNotice: (message: string, style?: Toast.Style) => void;
  initialPath?: string;
  searchIn?: string | null;
}): ListingState {
  const { scope, query, settings, onNotice, initialPath, searchIn } = options;

  const { shell, contentFlags } = useAppState();
  const [root, setRoot] = useState<string | null>(() => initialPath ?? null);
  const [currentPath, setCurrentPathState] = useState<string | null>(() => initialPath ?? null);
  const searchRoot = searchIn ?? currentPath;
  const searchInRef = useRef(searchIn ?? null);
  searchInRef.current = searchIn ?? null;
  const [scopeError, setScopeError] = useState<ViewError | null>(null);
  const [browseResult, setBrowseResult] = useState<{ root: string; rows: Row[] } | null>(null);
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
    setBrowseResult(null);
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
  }, [searchRoot, refreshToken]);

  useEffect(() => {
    // Pushed child views start at their folder. They never resolve a Finder scope or flash a blank state.
    if (initialPath !== undefined) return;

    let cancelled = false;

    // A scope that resolves to the path already on screen cannot re-fire the listing effect by
    // writing the same currentPath, which would strand browseLoading at true. Re-run the listing
    // instead. The reset lives in the changed-path branch: resetting before knowing the target
    // would null currentPath and the same-path branch would never restore it.
    const resetForRetarget = () => {
      // A path search owns the listing while it runs; resolving the real folder must not clear it.
      if (searchInRef.current !== null) return;
      setRoot(null);
      setCurrentPathState(null);
      setScopeError(null);
      setBrowseError(null);
      setBrowseResult(null);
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
        setScopeError(
          isAutomationDenied(resolveError)
            ? { kind: "automation" }
            : { kind: "listing", message: messageOf(resolveError) },
        );
        if (searchInRef.current === null) setBrowseLoading(false);
      }
    };

    void resolve();
    return () => {
      cancelled = true;
    };
  }, [scope, initialPath]);

  // One depth-1 listing per folder. Plain search filters these rows locally in JS.
  useEffect(() => {
    if (!shell || !searchRoot) return;

    let cancelled = false;
    const listingSignal = listingSignalRef.current?.signal;
    setBrowseLoading(true);
    setBrowseError(null);
    setBrowseNotice(null);

    const load = async () => {
      try {
        const key = `${searchRoot}\u0000browse\u0000${settings.respectIgnoreFiles ? "respect" : "all"}`;
        let canCache = true;
        // A cut-off listing is never cached, so a cache hit is always complete.
        let listingTruncated = false;
        const listing = await cache.load(
          key,
          async () => {
            const result = await runBrowse({
              shellPath: shell.shellPath,
              fdPath: shell.fdPath,
              root: searchRoot,
              respectIgnoreFiles: settings.respectIgnoreFiles,
              signal: listingSignal,
            });
            canCache = result.code === 0 && !result.timedOut && !result.truncated;
            if (result.permissionSkipped) {
              notifyRef.current("Some folders were skipped. Grant Full Disk Access to Raycast.");
            }
            listingTruncated = result.truncated;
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
          const stat = await statEntry(path.join(searchRoot, name));
          return stat ? { name, ...stat } : null;
        });
        if (cancelled) return;

        const patterns = await loadIgnoreRules(searchRoot);
        const ignored = createIgnoreMatcher(patterns);
        const present = stats.filter(
          (entry): entry is NamedEntry => entry !== null && !ignored(entry.name, entry.isDirectory),
        );
        const sorted = sortBrowseEntries(present);
        // Cut-off only matters once there are more items than the list can show.
        if (listingTruncated && sorted.length > BROWSE_LIMIT) {
          notifyRef.current(`Listing stopped at ${MAX_LISTING_LINES.toLocaleString("en-US")} entries.`);
        }
        const visible = sorted.slice(0, BROWSE_LIMIT);
        const nextRows: Row[] = visible.map((entry) => {
          const entryPath = path.join(searchRoot, entry.name);
          return {
            id: entryPath,
            path: entryPath,
            name: entry.name,
            relativePath: entry.name,
            isDirectory: entry.isDirectory,
            size: entry.size,
            modifiedAt: entry.modifiedAt,
            linkTarget: entry.linkTarget,
            isParent: false,
            isBroken: entry.isBroken ?? false,
            line: null,
            column: null,
            lineText: null,
            matchStart: null,
            matchEnd: null,
          };
        });

        setBrowseNotice(
          sorted.length > BROWSE_LIMIT
            ? `Showing first ${BROWSE_LIMIT} of ${sorted.length} items. Press ⌘R to refresh.`
            : null,
        );
        setBrowseResult({ root: searchRoot, rows: nextRows });
      } catch (loadError) {
        if (cancelled || isAbortError(loadError)) return;
        console.error("[finder-fzf] browse listing failed", loadError);
        setBrowseError({ kind: "listing", message: messageOf(loadError) });
        setBrowseResult({ root: searchRoot, rows: [] });
      } finally {
        if (!cancelled) setBrowseLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [shell?.shellPath, shell?.fdPath, searchRoot, refreshToken, settings.respectIgnoreFiles]);

  const debouncedQuery = useDebouncedValue(query, settings.depthDebounceMs);
  // Plain queries filter loaded rows synchronously; only depth-prefixed queries need a shell scan.
  // A contents query ("?text") never uses the debounce: it runs on Enter. A stale debounced contents
  // query must not outlive an edit that turned the query into a name search either.
  const rawParsed = parseQuery(query);
  const useLiveQuery = rawParsed.depthMode === "default" || rawParsed.content || parseQuery(debouncedQuery).content;
  const effectiveQuery = useLiveQuery ? query : debouncedQuery;
  const parsed = parseQuery(effectiveQuery);
  const exact = usesExactMatch(settings.searchMode, parsed.invert);
  const isDeep = parsed.text !== "" && parsed.depthMode !== "default" && !parsed.content;
  const deepRequestKey = `${searchRoot ?? ""}\u0000${depthCacheKey(parsed)}\u0000${exact ? "exact" : "fuzzy"}\u0000${parsed.text}`;
  // Start the listing as soon as a depth prefix is typed instead of waiting for the query debounce.
  // "any" is the bare ":" prefix: it searches every depth.
  const typedDepth = !shouldStartDepthListing(rawParsed)
    ? null
    : rawParsed.depthMode === "set"
      ? rawParsed.depth
      : "any";
  const runDeepQuery =
    isDeep &&
    typedDepth !== null &&
    rawParsed.depthMode === parsed.depthMode &&
    (parsed.depthMode !== "set" || parsed.depth === typedDepth);

  // Depth-prefixed queries list at the requested depth ("any" lists every depth), then rank with fzf.
  useEffect(() => {
    if (!shell || !searchRoot || typedDepth === null) return;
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
        const patterns = await loadIgnoreRules(searchRoot);
        const ignored = createIgnoreMatcher(patterns);

        const runPass = async (expanded: boolean): Promise<Row[]> => {
          const commandKey = expanded
            ? shell.fdPath
              ? `fd --hidden${settings.respectIgnoreFiles ? "" : " --no-ignore"}`
              : "find . -mindepth 1"
            : built.command;
          // The expanded listing is depth-independent, so its cache key is too.
          const key = expanded
            ? `${searchRoot}\u0000any\u0000${commandKey}`
            : `${searchRoot}\u0000${depthCacheKey(rawParsed)}\u0000${built.command}`;
          let canCache = true;
          // A cut-off listing is never cached, so a cache hit is always complete.
          let listingTruncated = false;

          const listing = await cache.load(
            key,
            async () => {
              const result = expanded
                ? shell.fdPath
                  ? await runFdListing({
                      fdPath: shell.fdPath,
                      root: searchRoot,
                      depth: null,
                      respectIgnoreFiles: settings.respectIgnoreFiles,
                      signal: listingSignal,
                    })
                  : await runListing({
                      shellPath: shell.shellPath,
                      root: searchRoot,
                      command: "find . -mindepth 1",
                      signal: listingSignal,
                    })
                : built.usedFallback && shell.fdPath
                  ? await runFdListing({
                      fdPath: shell.fdPath,
                      root: searchRoot,
                      depth: capped ? settings.anyDepth : depth,
                      respectIgnoreFiles: settings.respectIgnoreFiles,
                      signal: listingSignal,
                    })
                  : await runListing({
                      shellPath: shell.shellPath,
                      root: searchRoot,
                      command: built.command,
                      signal: listingSignal,
                    });
              canCache = result.code === 0 && !result.timedOut && !result.truncated;
              if (result.permissionSkipped) {
                notifyRef.current("Some folders were skipped. Grant Full Disk Access to Raycast.");
              }
              listingTruncated = result.truncated;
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

          const allMatches = fzf.paths
            .filter((match) => path.basename(match) !== ".DS_Store")
            .filter((match) => !ignored(match.replace(/^\.\//, ""), false));
          // Cut-off only matters once matches exceed the result cap: a hit beyond the cut-off could outrank these.
          if (listingTruncated && allMatches.length > settings.maxResults) {
            notifyRef.current(`Listing stopped at ${MAX_LISTING_LINES.toLocaleString("en-US")} entries.`);
          }
          const matches = allMatches.slice(0, settings.maxResults);
          const stats = await mapWithConcurrency(matches, STAT_CONCURRENCY, (match) => {
            const absolute = path.resolve(searchRoot, match);
            return statEntry(absolute).then((stat) => (stat ? { absolute, stat } : null));
          });
          if (cancelled) return [];

          const nextRows: Row[] = [];
          for (const item of stats) {
            if (!item) continue;
            nextRows.push({
              id: item.absolute,
              path: item.absolute,
              name: path.basename(item.absolute),
              relativePath: relativePath(searchRoot, item.absolute),
              isDirectory: item.stat.isDirectory,
              size: item.stat.size,
              modifiedAt: item.stat.modifiedAt,
              linkTarget: item.stat.linkTarget,
              isParent: false,
              isBroken: item.stat.isBroken ?? false,
              line: null,
              column: null,
              lineText: null,
              matchStart: null,
              matchEnd: null,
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
    searchRoot,
    typedDepth,
    runDeepQuery,
    deepRequestKey,
    refreshToken,
    settings.maxResults,
    settings.anyDepth,
    settings.respectIgnoreFiles,
    settings.autoExpandDepth,
  ]);

  // Contents search ("?text"): typing only shows a prompt row. Enter records the query in
  // `submittedContentKey`, which starts one rg run. Any edit changes the key, so the run is aborted
  // and its rows disappear. Toggling regex or .gitignore changes only the run key and re-runs at once.
  const isContent = rawParsed.content && rawParsed.text !== "";
  const contentPattern = isContent ? rawParsed.text : "";
  const contentMaxDepth = isContent ? contentDepth(rawParsed, settings.anyDepth) : null;
  const contentRegex = contentFlags.regex;
  const contentGitignore = effectiveGitignore(contentFlags, settings.rgRespectGitignore);
  const contentQueryKey =
    isContent && searchRoot ? [searchRoot, contentMaxDepth ?? "", contentPattern].join("\u0000") : null;
  const contentFlagsKey = `${contentRegex ? "regex" : "literal"}\u0000${contentGitignore ? "git" : "all"}`;
  const contentRunKey = contentQueryKey === null ? null : `${contentQueryKey}\u0000${contentFlagsKey}`;
  const [submittedContentKey, setSubmittedContentKey] = useState<string | null>(null);
  const [contentResult, setContentResult] = useState<ContentResult | null>(null);
  const contentActive = contentQueryKey !== null && submittedContentKey === contentQueryKey;
  const rgPath = shell?.rgPath ?? "";

  useEffect(() => {
    if (!contentActive || !searchRoot || !rgPath || contentRunKey === null) return;

    const runKey = contentRunKey;
    let cancelled = false;
    const controller = new AbortController();

    const load = async () => {
      try {
        const ignoreFiles = await existingIgnoreFiles(searchRoot);
        const run = await runRg({
          rgPath,
          root: searchRoot,
          pattern: contentPattern,
          depth: contentMaxDepth,
          regex: contentRegex,
          respectGitignore: contentGitignore,
          ignoreFiles,
          maxResults: settings.maxResults,
          signal: controller.signal,
        });
        if (cancelled) return;

        if (run.hits.length === 0 && run.code === 2 && isRgRegexError(run.stderr)) {
          const reason = /^error:\s*(.+)$/m.exec(run.stderr)?.[1];
          setContentResult({
            key: runKey,
            rows: [],
            error: null,
            notice: { message: reason ?? "ripgrep could not parse the pattern.", invalidRegex: true },
          });
          return;
        }
        // rg exits 1 for no match and 2 when a file could not be read. Only a failure that
        // printed a message and found nothing is an error.
        if (
          run.hits.length === 0 &&
          run.code !== 0 &&
          run.code !== 1 &&
          !run.timedOut &&
          !run.truncated &&
          run.stderr.trim() !== ""
        ) {
          throw new Error(run.stderr.trim());
        }
        if (run.timedOut) {
          notifyRef.current("Search timed out. Showing partial results.", undefined, false);
        }

        // .rayignore also reaches rg through --ignore-file; this filter is the safety net.
        const ignored = createIgnoreMatcher(await loadIgnoreRules(searchRoot));
        const hits = run.hits.filter((hit) => !ignored(hit.path, false));

        // Stat each file once, however many lines of it matched.
        const uniqueFiles = [...new Set(hits.map((hit) => hit.path))];
        const files = await mapWithConcurrency(uniqueFiles, STAT_CONCURRENCY, (rel) => {
          const absolute = path.resolve(searchRoot, rel);
          return statEntry(absolute).then((stat) => ({ rel, absolute, stat }));
        });
        if (cancelled) return;
        const byRelative = new Map(files.map((file) => [file.rel, file]));

        const nextRows: Row[] = [];
        for (const hit of hits) {
          const file = byRelative.get(hit.path);
          if (!file || !file.stat) continue;
          const word =
            hit.matchStart === null || hit.matchEnd === null
              ? null
              : expandWordSpan(hit.text, { start: hit.matchStart, end: hit.matchEnd });
          nextRows.push({
            id: `${file.absolute}:${hit.line}:${hit.column}`,
            path: file.absolute,
            name: path.basename(file.absolute),
            relativePath: hit.path,
            isDirectory: false,
            size: file.stat.size,
            modifiedAt: file.stat.modifiedAt,
            linkTarget: file.stat.linkTarget,
            isParent: false,
            isBroken: file.stat.isBroken ?? false,
            line: hit.line,
            column: hit.column,
            lineText: hit.text,
            matchStart: word?.start ?? null,
            matchEnd: word?.end ?? null,
          });
        }

        const capped = `Stopped at ${settings.maxResults} matches. Narrow the pattern or the depth.`;
        setContentResult({
          key: runKey,
          rows: nextRows,
          error: null,
          notice: run.truncated ? { message: capped, invalidRegex: false } : null,
        });
      } catch (loadError) {
        if (cancelled || isAbortError(loadError)) return;
        console.error("[finder-fzf] content search failed", loadError);
        const failure: ViewError = { kind: "listing", message: messageOf(loadError) };
        setContentResult({ key: runKey, rows: [], error: failure, notice: null });
      }
    };

    void load();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    contentActive,
    searchRoot,
    rgPath,
    contentRunKey,
    contentPattern,
    contentMaxDepth,
    contentRegex,
    contentGitignore,
    settings.maxResults,
    refreshToken,
  ]);

  let rows: Row[];
  let error: ViewError | null;
  let isLoading: boolean;
  if (!searchRoot) {
    rows = [];
    error = scopeError ?? browseError;
    isLoading = browseLoading;
  } else if (isContent) {
    const current = contentResult !== null && contentResult.key === contentRunKey ? contentResult : null;
    rows = contentActive && current ? current.rows : [];
    if (shell && !shell.rgPath) {
      error = { kind: "rg-missing" };
      isLoading = false;
    } else if (!shell) {
      error = null;
      isLoading = true;
    } else {
      error = contentActive && current ? current.error : null;
      isLoading = contentActive && current === null;
    }
  } else if (!isDeep) {
    const browseRows = browseResult !== null && browseResult.root === searchRoot ? browseResult.rows : [];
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
    setContentResult(null);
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
    searchRoot,
    shellPath: shell?.shellPath ?? resolveShellPath(),
    rows,
    isLoading,
    error,
    browseNotice: !isDeep && parsed.text === "" ? browseNotice : null,
    depthExpanded: isDeep && deepResult !== null && deepResult.key === deepRequestKey && deepResult.depthExpanded,
    content: isContent
      ? {
          pattern: contentPattern,
          depth: contentMaxDepth,
          submitted: contentActive,
          notice:
            contentActive && contentResult !== null && contentResult.key === contentRunKey
              ? contentResult.notice
              : null,
          submit: () => setSubmittedContentKey(contentQueryKey),
        }
      : null,
    goUp,
    revalidate,
    refresh,
    setCurrentPath,
  };
}
