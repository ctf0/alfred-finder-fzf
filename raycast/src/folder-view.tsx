import {
  Action,
  ActionPanel,
  Clipboard,
  Color,
  Form,
  Icon,
  Keyboard,
  List,
  Toast,
  closeMainWindow,
  open,
  showHUD,
  showToast,
  useNavigation,
} from "@raycast/api";
import { homedir } from "node:os";
import path from "node:path";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { saveContentFlags } from "./content-flags-store";
import { saveCustomCommands } from "./custom-command-store";
import { CustomCommandsManager } from "./custom-commands-manager";
import { CopyInfoActions } from "./copy-info-actions";
import { FilePreview } from "./file-preview";
import {
  refreshShell,
  setContentFlagsPersisted,
  setCustomCommandsPersisted,
  setShowPreview,
  useAppState,
} from "./lib/app-state";
import { effectiveGitignore, type ContentFlags } from "./lib/content-flags";
import { expandCustomCommand, type CustomCommand } from "./lib/custom-commands";
import {
  createFile,
  createFolder,
  formatBytes,
  listCompletionEntries,
  normalizePath,
  renameEntry,
  sortRowsByMode,
  validateEntryName,
  type CompletionEntry,
  type SortMode,
} from "./lib/files";
import { openAccessibilitySettings, openAutomationSettings, isAutomationDenied, resolveFinderPath } from "./lib/finder";
import { runOsascript, sendPathToDialog } from "./lib/dialog";
import { groupByKind } from "./lib/groups";
import {
  expandPathHint,
  hasOperator,
  parsePathPrefix,
  parsePathSearch,
  parseQuery,
  pathHintGoUp,
  pathSearchDirQuery,
  unescapeSegment,
} from "./lib/query";
import { runShellAction } from "./lib/shell";
import { middleTruncate } from "./lib/text";
import { useDialogOpen } from "./use-dialog-open";
import { useListing, type ContentState, type Row, type Scope, type Settings } from "./use-listing";

const MAX_PUSH_DEPTH = 32;
const CONTENT_PROMPT_ID = "__content_prompt__";
const LOADING_ROW_ID = "__loading__";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeScope(value: string): Scope {
  return value === "home" || value === "everything" ? value : "finder";
}

export function displayPath(target: string): string {
  const home = homedir();
  if (target === home) return "~";
  if (target.startsWith(`${home}${path.sep}`)) return `~${target.slice(home.length)}`;
  return target;
}

function unescapeHintPath(hint: string): string {
  if (hint.startsWith("~/")) return `~/${hint.slice(2).split("/").map(unescapeSegment).join("/")}`;
  return hint.split("/").map(unescapeSegment).join("/");
}

const MATCH_WORD_MAX = 40;

/** The matched word of a contents hit, middle-truncated, or null when no match was located. */
function matchWord(row: Row): string | null {
  if (row.lineText === null || row.matchStart === null || row.matchEnd === null) return null;
  return middleTruncate(row.lineText.slice(row.matchStart, row.matchEnd), MATCH_WORD_MAX);
}

function rowSubtitle(row: Row, showPreview: boolean): string | undefined {
  if (row.lineText !== null) {
    // With the preview open the tag carries the word, and the narrow row has no room for the line.
    return showPreview && matchWord(row) !== null ? undefined : row.lineText.trim();
  }
  return row.linkTarget ? middleTruncate(row.linkTarget) : undefined;
}

function rowAccessories(row: Row, showPreview: boolean): List.Item.Accessory[] | undefined {
  if (row.line !== null) {
    const word = matchWord(row);
    return word === null ? undefined : [{ tag: { value: word, color: Color.Orange } }];
  }
  if (showPreview) return undefined;
  if (row.isBroken) {
    return [{ icon: { source: Icon.ExclamationMark, tintColor: Color.Red }, tooltip: "Broken symlink" }];
  }
  if (row.size === null) return undefined;
  return [{ text: formatBytes(row.size) }];
}

export interface FolderViewProps {
  isRoot: boolean;
  initialPath?: string;
  defaultScope?: Scope;
  settings: Settings;
  depth?: number;
}

export function FolderView(props: FolderViewProps) {
  const { isRoot, initialPath, settings } = props;
  const depth = props.depth ?? 0;
  const { push, pop } = useNavigation();
  const { customCommands, showPreview, contentFlags } = useAppState();

  const [scope, setScope] = useState<Scope>(() => props.defaultScope ?? "finder");
  const [query, setQuery] = useState("");
  const [sortBy, setSortBy] = useState<SortMode>("name");
  const [sortInverted, setSortInverted] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    void refreshShell();
  }, []);

  const onNotice = useCallback((message: string, style?: Toast.Style) => {
    void showToast({ style: style ?? Toast.Style.Failure, title: message });
  }, []);

  // A query starting with "/" or "~/" is path mode: completion while it is a plain path, and a
  // search from the typed folder once a segment starts with an operator. The completion list shows
  // the deepest resolved directory's entries filtered by the last segment — Tab appends the selected
  // entry so the user builds the path from the list, Enter opens it (directory → folder, file → open).
  const pathMode = parsePathPrefix(query);
  const typedPathSearch = parsePathSearch(query);
  // A bare operator with nothing after it ("/a/:", "/a/3:", "/a/:?") keeps the completion list of
  // its folder; the search starts once text follows.
  const pathSearch = typedPathSearch !== null && parseQuery(typedPathSearch.op).text !== "" ? typedPathSearch : null;
  const pathSearchDirHint = typedPathSearch === null ? null : pathSearchDirQuery(typedPathSearch.dir);
  const pathHint = pathSearch !== null ? null : (pathSearchDirHint ?? pathMode);
  const searchQuery = pathSearch?.op ?? query;
  const searchIn = pathSearch ? normalizePath(expandPathHint(pathSearch.dir, homedir())) : null;
  const unescapedHint = pathHint !== null ? unescapeHintPath(pathHint) : null;
  const expandedHint = unescapedHint !== null ? expandPathHint(unescapedHint, homedir()) : null;
  const hintResolvable = expandedHint !== null && path.isAbsolute(expandedHint);
  const hintEndsWithSlash = unescapedHint !== null && unescapedHint.endsWith("/");
  const hintDir =
    !hintResolvable || expandedHint === null ? null : hintEndsWithSlash ? expandedHint : path.dirname(expandedHint);
  const hintSegment = !hintResolvable || hintEndsWithSlash ? "" : path.basename(expandedHint ?? "");
  // Entries are tagged with the directory they came from: while a new directory loads, the old
  // list must not render against the new dir — its names would join into nonexistent targets
  // (realpath ENOENT in Raycast's icon/Quick Look resolution).
  const [hintData, setHintData] = useState<{ dir: string; entries: CompletionEntry[] } | null>(null);
  // Folder left behind on go-up (full path, possibly partial last segment); read by hintMatches.
  const [pendingHintUp, setPendingHintUp] = useState<string | null>(null);
  useEffect(() => {
    if (hintDir === null) {
      setHintData(null);
      return;
    }
    let cancelled = false;
    listCompletionEntries(hintDir)
      .then((entries) => {
        if (cancelled) return;
        setHintData({ dir: hintDir, entries });
      })
      .catch(() => {
        if (cancelled) return;
        setHintData({ dir: hintDir, entries: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [hintDir]);
  const hintMatches = useMemo(() => {
    if (hintData === null || hintData.dir !== hintDir) return null;
    const prefix = hintSegment.toLowerCase();
    // A segment without a leading dot also matches hidden entries: "doc" finds ".documents" too.
    const matched = hintData.entries
      .filter((entry) => {
        const comparable = prefix.startsWith(".") ? entry.name : entry.name.replace(/^\./, "");
        return comparable.toLowerCase().startsWith(prefix);
      })
      .slice(0, 200);
    const sorted = sortRowsByMode(matched, sortBy, sortInverted);
    // After a go-up, pin the folder we came from to the top so Raycast's default first-row
    // selection lands on it. The pin stays until the query changes: moving it back to its natural
    // position would reorder the list without scrolling, leaving the selection off-screen.
    if (pendingHintUp !== null && path.dirname(pendingHintUp) === normalizePath(hintDir)) {
      const wanted = path.basename(pendingHintUp).toLowerCase();
      const index = sorted.findIndex((entry) => {
        const comparable = wanted.startsWith(".") ? entry.name : entry.name.replace(/^\./, "");
        return comparable.toLowerCase().startsWith(wanted);
      });
      if (index > 0) {
        const ordered = [...sorted];
        ordered.unshift(...ordered.splice(index, 1));
        return ordered;
      }
    }
    return sorted;
  }, [hintData, hintDir, hintSegment, sortBy, sortInverted, pendingHintUp]);

  const completeHint = (name: string, isDirectory: boolean) => {
    if (pathHint === null) return;
    setPendingHintUp(null);
    const suffix = isDirectory ? "/" : "";
    const completed = `${hasOperator(name) ? `\\${name}` : name}${suffix}`;
    if (pathHint.endsWith("/")) {
      setQuery(`${pathHint}${completed}`);
      return;
    }
    setQuery(`${pathHint.slice(0, pathHint.lastIndexOf("/") + 1)}${completed}`);
  };

  // The root resolves a scope change through useListing's scope effect. A drilled-down view
  // retargets itself directly: Home and Everything are constants, Finder re-reads the front window.
  const onScopeChange = (next: Scope) => {
    setScope(next);
    // A scope switch leaves path mode: the input resets and the view jumps to the new scope.
    if (pathMode !== null) setQuery("");
    if (isRoot) return;
    if (next === "home") {
      state.setCurrentPath(homedir());
      return;
    }
    if (next === "everything") {
      state.setCurrentPath(path.sep);
      return;
    }
    void resolveFinderPath()
      .then((target) => state.setCurrentPath(target))
      .catch((resolveError) => {
        const denied = isAutomationDenied(resolveError);
        void showToast({
          style: Toast.Style.Failure,
          title: denied ? "Finder access is off" : "Could not read Finder",
          message: denied ? "Allow Raycast to control Finder in System Settings." : messageOf(resolveError),
        });
      });
  };

  const onSortPick = (next: SortMode, descending: boolean) => {
    // inverted = flipped away from the mode's default direction (name asc, size/date desc).
    setSortBy(next);
    setSortInverted(next === "name" ? descending : !descending);
  };

  const state = useListing({
    scope: isRoot ? scope : "finder",
    query: searchQuery,
    searchIn,
    settings,
    onNotice,
    initialPath,
  });

  // Going up keeps the parent's trailing slash so the view lists that directory's own items,
  // and records the removed segment so it is pinned to the top of that list — Raycast selects
  // the first row, so the folder we came from is the selected one. The pin lasts until the
  // query changes.
  const goUpFromHint = (hint: string) => {
    const next = pathHintGoUp(hint, homedir());
    setPendingHintUp(next.absolute);
    // Pre-set the selection to that path: the pinned row carries it as its id, so the
    // selection matches the row the moment it mounts (the pattern browse mode uses).
    setSelectedId(next.absolute);
    setQuery(next.query);
  };

  const goUpFromPathSearch = () => {
    if (pathSearchDirHint === null) return;
    // Return to completion in the search folder (drops the operator); the real folder never moves.
    setPendingHintUp(null);
    setSelectedId(null);
    setQuery(pathSearchDirHint);
  };

  const onSearchTextChange = (next: string) => {
    // cmd+backspace clears the field in a single empty event (Raycast consumes the key itself);
    // in path mode that means "go up a level" instead of wiping the typed path. A single-character
    // query ("/") is the exception: a plain backspace also produces that empty event, and there is
    // nothing to go up from, so it clears the field and leaves path mode.
    if (next === "" && query.length > 1) {
      if (typedPathSearch !== null) {
        goUpFromPathSearch();
        return;
      }
      if (pathHint !== null && hintResolvable) {
        goUpFromHint(pathHint);
        return;
      }
    }
    // Typing ends the go-up pin; an echo of the programmatic query (next === query) must not.
    if (next !== query) setPendingHintUp(null);
    setQuery(next);
  };

  const goUp = () => {
    if (typedPathSearch !== null) {
      goUpFromPathSearch();
      return;
    }
    if (pathHint !== null && hintResolvable) {
      goUpFromHint(pathHint);
      return;
    }
    if (isRoot) {
      state.goUp();
      return;
    }
    pop();
  };

  // After a folder change, re-select the folder we came from once its row renders (Go Up,
  // scope jumps). Drill restores selection in the parent view itself, via drill().
  const previousPathRef = useRef<string | null>(null);
  const pathSearchRef = useRef(pathSearch);
  pathSearchRef.current = pathSearch;
  useEffect(() => {
    const previous = previousPathRef.current;
    previousPathRef.current = state.currentPath;
    if (previous && previous !== state.currentPath && pathSearchRef.current === null) {
      setSelectedId(previous);
    }
  }, [state.currentPath]);

  const browsing = parseQuery(searchQuery).text === "";
  // The menu reorders loaded rows in every mode; "name" keeps browse order and search rank order as-is.
  const sortedRows = useMemo(
    () => sortRowsByMode(state.rows, sortBy, sortInverted),
    [sortBy, sortInverted, state.rows],
  );
  const groups = useMemo(() => (browsing ? groupByKind(sortedRows) : []), [browsing, sortedRows]);
  const flatRows = useMemo(() => sortedRows.filter((row) => !row.isParent), [sortedRows]);
  const renderedRows = useMemo(
    () => (browsing ? groups.flatMap((group) => group.rows) : flatRows),
    [browsing, groups, flatRows],
  );

  const selectedRow = renderedRows.find((row) => row.id === selectedId) ?? renderedRows[0];

  const contentGitignore = effectiveGitignore(contentFlags, settings.rgRespectGitignore);
  const contentToggles: ContentToggles = {
    regex: contentFlags.regex,
    gitignore: contentGitignore,
    onToggleRegex: () => updateContentFlags({ ...contentFlags, regex: !contentFlags.regex }),
    onToggleGitignore: () => updateContentFlags({ ...contentFlags, gitignore: !contentGitignore }),
  };

  const updateCustomCommands = useCallback(async (next: CustomCommand[]) => {
    await setCustomCommandsPersisted(next, saveCustomCommands);
  }, []);

  // The toggle applies at once; a failed LocalStorage write only means it is forgotten next launch.
  const updateContentFlags = (next: ContentFlags) => {
    void setContentFlagsPersisted(next, saveContentFlags).catch((saveError) => {
      console.error("[finder-fzf] could not save contents-search toggles", saveError);
    });
  };

  const manageCustomCommands = () => {
    push(<CustomCommandsManager commands={customCommands} onChange={updateCustomCommands} />);
  };

  const drill = (row: Row) => {
    if (row.isParent) {
      goUp();
      return;
    }
    if (row.isDirectory) {
      if (depth >= MAX_PUSH_DEPTH) {
        void showToast({
          style: Toast.Style.Failure,
          title: "Too many nested folders",
          message: `Navigation stopped at ${MAX_PUSH_DEPTH} levels to avoid a symlink loop.`,
        });
        return;
      }
      const onPop = () => state.revalidate();
      // Re-select this folder when the child pops back.
      setSelectedId(row.path);
      push(<FolderView isRoot={false} initialPath={row.path} settings={settings} depth={depth + 1} />, onPop);
      return;
    }
    void open(row.path);
  };

  const runCustom = async (custom: CustomCommand, row: Row) => {
    const dir = row.isDirectory ? row.path : path.dirname(row.path);
    const vars = {
      path: row.path,
      name: row.name,
      dir,
      line: row.line === null ? "" : String(row.line),
      column: row.column === null ? "" : String(row.column),
    };
    try {
      await runShellAction({
        shellPath: state.shellPath,
        command: expandCustomCommand(custom.command, vars),
        cwd: dir,
        env: {
          FINDER_SEARCH_PATH: vars.path,
          FINDER_SEARCH_NAME: vars.name,
          FINDER_SEARCH_DIR: vars.dir,
          FINDER_SEARCH_LINE: vars.line,
          FINDER_SEARCH_COLUMN: vars.column,
        },
      });
      await showToast({ style: Toast.Style.Success, title: custom.title, message: "Running" });
    } catch (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: `Could not run ${custom.title}`,
        message: messageOf(error),
      });
    }
  };

  // In path mode the title badge mirrors the path being typed or searched, not the Finder window's path.
  const title =
    pathSearch !== null
      ? displayPath(searchIn ?? "")
      : pathHint !== null && hintResolvable
        ? displayPath(normalizePath(expandedHint ?? ""))
        : isRoot
          ? displayPath(selectedRow && !selectedRow.isParent ? selectedRow.path : (state.searchRoot ?? ""))
          : displayPath(state.searchRoot ?? initialPath ?? "");
  const navigationTitle = title === "" ? "Finder Search" : title;

  const emptyView = renderEmptyView({
    state,
    scope,
    query: searchQuery,
    onScopeChange,
    onManageCustom: manageCustomCommands,
    onGoUp: goUp,
    contentToggles,
  });

  const renderRow = (row: Row) => (
    <List.Item
      key={row.id}
      id={row.id}
      title={middleTruncate(row.line === null ? row.relativePath : `${row.relativePath}:${row.line}`)}
      subtitle={rowSubtitle(row, showPreview)}
      icon={
        row.isParent
          ? Icon.ArrowUp
          : row.isBroken
            ? { source: Icon.ExclamationMark, tintColor: Color.Red }
            : { fileIcon: row.path }
      }
      quickLook={row.isBroken ? undefined : { path: row.path, name: row.name }}
      accessories={rowAccessories(row, showPreview)}
      detail={showPreview ? <FilePreview row={row} active={row.id === selectedRow?.id} /> : undefined}
      actions={
        <ItemActions
          row={row}
          currentPath={state.searchRoot ?? ""}
          customCommands={customCommands}
          showPreview={showPreview}
          contentToggles={row.line !== null ? contentToggles : undefined}
          tabDrill
          onCustom={runCustom}
          onDrill={drill}
          onUp={goUp}
          onRefresh={state.refresh}
          onManageCustom={manageCustomCommands}
          onTogglePreview={() => setShowPreview(!showPreview)}
        />
      }
    />
  );

  return (
    <List
      filtering={false}
      throttle={false}
      isLoading={state.isLoading}
      isShowingDetail={
        showPreview && (pathHint === null ? state.rows.length > 0 : hintMatches !== null && hintMatches.length > 0)
      }
      searchText={query}
      selectedItemId={selectedId ?? undefined}
      onSearchTextChange={onSearchTextChange}
      onSelectionChange={(id) => {
        // The placeholder row and the null it emits when it vanishes must not clobber the restore.
        if (id === null || id === "__path_missing__" || id === LOADING_ROW_ID || id === CONTENT_PROMPT_ID) return;
        setSelectedId(id);
      }}
      navigationTitle={navigationTitle}
      searchBarPlaceholder="Search files — N: depth, : any depth, ? contents, /path/:x"
      searchBarAccessory={
        <BrowseDropdown
          scope={scope}
          onScopeChange={onScopeChange}
          sortBy={sortBy}
          sortInverted={sortInverted}
          onSortPick={onSortPick}
        />
      }
    >
      {pathHint !== null ? (
        renderHintRows({
          dir: hintDir,
          segment: hintSegment,
          entries: hintMatches,
          onComplete: completeHint,
          onDrill: drill,
          selectedId,
          hoistId:
            pendingHintUp !== null && hintDir !== null && path.dirname(pendingHintUp) === normalizePath(hintDir)
              ? pendingHintUp
              : null,
          customCommands,
          showPreview,
          onCustom: runCustom,
          onUp: goUp,
          onRefresh: state.refresh,
          onManageCustom: manageCustomCommands,
          onTogglePreview: () => setShowPreview(!showPreview),
        })
      ) : state.content !== null && !state.content.submitted && state.error === null ? (
        <ContentPromptRow content={state.content} toggles={contentToggles} />
      ) : state.rows.length === 0 ? (
        emptyView
      ) : browsing ? (
        groups.map((group, index) => (
          <List.Section
            key={group.id}
            title={group.title}
            subtitle={index === 0 ? (state.browseNotice ?? undefined) : undefined}
          >
            {group.rows.map((row) => renderRow(row))}
          </List.Section>
        ))
      ) : (
        <List.Section
          title={state.content ? "Contents" : state.depthExpanded ? "Any Depth" : undefined}
          subtitle={
            state.content
              ? state.content.notice?.message
              : state.depthExpanded
                ? "No matches at the requested depth — showing results from any depth."
                : undefined
          }
        >
          {flatRows.map((row) => renderRow(row))}
        </List.Section>
      )}
    </List>
  );
}

function BrowseDropdown(props: {
  scope: Scope;
  onScopeChange: (next: Scope) => void;
  sortBy: SortMode;
  sortInverted: boolean;
  onSortPick: (next: SortMode, descending: boolean) => void;
}) {
  // Each sort has asc and desc variants: a native menu only fires onChange when the value changes,
  // so inverting means picking the same sort's other arrow. name defaults ascending, size and date descending.
  return (
    <List.Dropdown
      tooltip="Sort and scope"
      value={`sort:${props.sortBy}:${(props.sortBy !== "name") !== props.sortInverted ? "desc" : "asc"}`}
      onChange={(value) => {
        if (value.startsWith("sort:")) {
          const [mode, direction] = value.slice(5).split(":");
          props.onSortPick(mode as SortMode, direction === "desc");
          return;
        }
        if (value.startsWith("scope:")) {
          props.onScopeChange(normalizeScope(value.slice(6)));
        }
      }}
    >
      <List.Dropdown.Section title="Sort By">
        {(["name", "size", "date"] as const).flatMap((mode) => {
          const label = mode === "name" ? "Name" : mode === "size" ? "Size" : "Date Modified";
          return [
            <List.Dropdown.Item key={`${mode}:asc`} title={label} value={`sort:${mode}:asc`} icon={Icon.ArrowUp} />,
            <List.Dropdown.Item key={`${mode}:desc`} title={label} value={`sort:${mode}:desc`} icon={Icon.ArrowDown} />,
          ];
        })}
      </List.Dropdown.Section>
      <List.Dropdown.Section title="Scope">
        <List.Dropdown.Item title="Finder" value="scope:finder" icon={Icon.Finder} />
        <List.Dropdown.Item title="Home" value="scope:home" icon={Icon.House} />
        <List.Dropdown.Item title="Everything" value="scope:everything" icon={Icon.Globe} />
      </List.Dropdown.Section>
    </List.Dropdown>
  );
}

function renderHintRows(props: {
  dir: string | null;
  segment: string;
  entries: CompletionEntry[] | null;
  onComplete: (name: string, isDirectory: boolean) => void;
  onDrill: (row: Row) => void;
  selectedId: string | null;
  hoistId: string | null;
  customCommands: CustomCommand[];
  showPreview: boolean;
  onCustom: (custom: CustomCommand, row: Row) => void;
  onUp: () => void;
  onRefresh: () => void;
  onManageCustom: () => void;
  onTogglePreview: () => void;
}) {
  const {
    dir,
    segment,
    entries,
    onComplete,
    onDrill,
    selectedId,
    hoistId,
    customCommands,
    showPreview,
    onCustom,
    onUp,
    onRefresh,
    onManageCustom,
    onTogglePreview,
  } = props;

  if (entries === null || entries.length === 0 || dir === null) {
    // A selectable item, not EmptyView: with zero items Raycast misplaces focus and drops the
    // pending selection restore.
    return (
      <List.Item
        key="__path_missing__"
        id="__path_missing__"
        title={entries === null ? "Checking path…" : "No matching entries"}
        subtitle={entries === null ? undefined : `Nothing here starts with “${segment}” — check the path`}
        icon={entries === null ? Icon.MagnifyingGlass : { source: Icon.ExclamationMark, tintColor: Color.Red }}
      />
    );
  }

  // The go-up pin is the first row, and only when its name matches the folder we came from.
  const pinnedName = hoistId === null ? null : path.basename(hoistId).toLowerCase();
  const matchesPin = (name: string) => {
    if (pinnedName === null) return false;
    const comparable = pinnedName.startsWith(".") ? name : name.replace(/^\./, "");
    return comparable.toLowerCase().startsWith(pinnedName);
  };
  const hasPin = hoistId !== null && matchesPin(entries[0].name);

  const items = entries.map((entry, index) => {
    const target = path.join(dir, entry.name);
    // Same shape the regular rows use, so the default action panel applies as-is.
    const row: Row = {
      id: target,
      path: target,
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
    // While the go-up pin is active, the pinned row carries the typed path as its id so the
    // pre-set selection matches it the moment it mounts.
    const rowId = hasPin && index === 0 && hoistId !== null ? hoistId : target;
    const active = selectedId === null ? index === 0 : selectedId === rowId;
    return (
      <List.Item
        key={rowId}
        id={rowId}
        title={entry.name}
        subtitle={entry.linkTarget ? middleTruncate(displayPath(entry.linkTarget)) : undefined}
        icon={row.isBroken ? { source: Icon.ExclamationMark, tintColor: Color.Red } : { fileIcon: target }}
        accessories={rowAccessories(row, showPreview)}
        quickLook={row.isBroken ? undefined : { path: row.path, name: row.name }}
        detail={showPreview ? <FilePreview row={row} active={active} /> : undefined}
        actions={
          <ItemActions
            row={row}
            // Create actions target the hinted directory, not the Finder window's path.
            currentPath={dir}
            customCommands={customCommands}
            showPreview={showPreview}
            onCustom={onCustom}
            onDrill={onDrill}
            onUp={onUp}
            onRefresh={onRefresh}
            onManageCustom={onManageCustom}
            onTogglePreview={onTogglePreview}
            extra={
              <Action
                title="Complete Path"
                icon={Icon.Text}
                shortcut={{ modifiers: [], key: "tab" }}
                onAction={() => onComplete(entry.name, entry.isDirectory)}
              />
            }
          />
        }
      />
    );
  });

  if (!hasPin) return <>{items}</>;
  return (
    <>
      <List.Section title="Previous Folder">{items[0]}</List.Section>
      {items.length > 1 && <List.Section title="Contents">{items.slice(1)}</List.Section>}
    </>
  );
}

interface ContentToggles {
  regex: boolean;
  gitignore: boolean;
  onToggleRegex: () => void;
  onToggleGitignore: () => void;
}

function ContentToggleActions(props: { toggles: ContentToggles }) {
  const { regex, gitignore, onToggleRegex, onToggleGitignore } = props.toggles;
  return (
    <>
      <Action
        title={regex ? "Use Literal Match" : "Use Regex"}
        icon={Icon.Code}
        shortcut={{ modifiers: ["opt", "cmd"], key: "e" }}
        onAction={onToggleRegex}
      />
      <Action
        // eslint-disable-next-line @raycast/prefer-title-case -- ".gitignore" is a file name; keep the dot and case
        title={gitignore ? "Stop Using .gitignore" : "Use .gitignore"}
        icon={gitignore ? Icon.EyeDisabled : Icon.Eye}
        shortcut={{ modifiers: ["opt", "cmd"], key: "g" }}
        onAction={onToggleGitignore}
      />
    </>
  );
}

function describeContentDepth(depth: number | null): string {
  if (depth === null) return "any depth";
  return depth === 1 ? "this folder" : `${depth} levels`;
}

/** The only row while a contents query waits for Enter, so the search never runs per keystroke. */
function ContentPromptRow(props: { content: ContentState; toggles: ContentToggles }) {
  const { content, toggles } = props;
  return (
    <List.Item
      key={CONTENT_PROMPT_ID}
      id={CONTENT_PROMPT_ID}
      title={`Search contents for “${content.pattern}”`}
      subtitle={`Press Enter · ${describeContentDepth(content.depth)}`}
      icon={Icon.MagnifyingGlass}
      accessories={[
        { tag: toggles.regex ? "Regex" : "Literal" },
        { tag: toggles.gitignore ? ".gitignore on" : ".gitignore off" },
      ]}
      actions={
        <ActionPanel>
          <ActionPanel.Section>
            <Action title="Search Contents" icon={Icon.MagnifyingGlass} onAction={content.submit} />
          </ActionPanel.Section>
          <ActionPanel.Section title="Contents Search">
            <ContentToggleActions toggles={toggles} />
          </ActionPanel.Section>
        </ActionPanel>
      }
    />
  );
}

function renderEmptyView(props: {
  state: ReturnType<typeof useListing>;
  scope: Scope;
  query: string;
  onScopeChange?: (next: Scope) => void;
  onManageCustom: () => void;
  onGoUp: () => void;
  contentToggles: ContentToggles;
}) {
  const { state, scope, query, onScopeChange, onManageCustom, onGoUp, contentToggles } = props;
  const error = state.error;
  const content = state.content;

  if (error?.kind === "automation") {
    return (
      <List.EmptyView
        icon={Icon.Lock}
        title="Finder access is off"
        description="Raycast needs permission to read the current Finder window. Allow it in System Settings, then refresh."
        actions={
          <ActionPanel>
            <Action title="Open Automation Settings" icon={Icon.Gear} onAction={() => void openAutomationSettings()} />
            {onScopeChange && (
              <Action title="Use Home Folder" icon={Icon.House} onAction={() => onScopeChange("home")} />
            )}
            <Action title="Refresh" icon={Icon.ArrowClockwise} onAction={state.refresh} />
          </ActionPanel>
        }
      />
    );
  }

  if (error?.kind === "fzf-missing") {
    return (
      <List.EmptyView
        icon={Icon.Terminal}
        title="fzf is not installed"
        description="Install fzf with Homebrew, then refresh. Browse mode still works without it."
        actions={
          <ActionPanel>
            <Action.CopyToClipboard title="Copy Install Command" content="brew install fzf" />
            <Action title="Refresh" icon={Icon.ArrowClockwise} onAction={state.refresh} />
          </ActionPanel>
        }
      />
    );
  }

  if (error?.kind === "rg-missing") {
    return (
      <List.EmptyView
        icon={Icon.Terminal}
        title="ripgrep is not installed"
        description="Install ripgrep with Homebrew, then refresh. Name search still works without it."
        actions={
          <ActionPanel>
            <Action.CopyToClipboard title="Copy Install Command" content="brew install ripgrep" />
            <Action title="Refresh" icon={Icon.ArrowClockwise} onAction={state.refresh} />
          </ActionPanel>
        }
      />
    );
  }

  if (error) {
    return (
      <List.EmptyView
        icon={Icon.ExclamationMark}
        title={content ? "Could not search contents" : "Could not load files"}
        description={error.message}
        actions={
          <ActionPanel>
            <Action title="Refresh" icon={Icon.ArrowClockwise} onAction={state.refresh} />
            <Action.CopyToClipboard title="Copy Error" content={error.message} />
          </ActionPanel>
        }
      />
    );
  }

  if (state.isLoading) {
    // A selectable row, not EmptyView: a zero-item frame makes Raycast misplace keyboard focus, so
    // the next keystrokes (and cmd+W) are dropped until an arrow key moves the selection.
    return (
      <List.Item
        key={LOADING_ROW_ID}
        id={LOADING_ROW_ID}
        icon={Icon.MagnifyingGlass}
        title={content ? "Searching contents…" : "Loading…"}
      />
    );
  }

  if (content?.notice?.invalidRegex) {
    return (
      <List.EmptyView
        icon={{ source: Icon.ExclamationMark, tintColor: Color.Red }}
        title="Invalid regex"
        description={content.notice.message}
        actions={
          <ActionPanel>
            <ActionPanel.Section title="Contents Search">
              <ContentToggleActions toggles={contentToggles} />
            </ActionPanel.Section>
            <Action.CopyToClipboard title="Copy Query" content={query} />
          </ActionPanel>
        }
      />
    );
  }

  if (content) {
    return (
      <List.EmptyView
        icon={Icon.MagnifyingGlass}
        title="No matches"
        description={`No file in ${state.searchRoot ? displayPath(state.searchRoot) : "this scope"} contains “${content.pattern}” (${describeContentDepth(content.depth)}).`}
        actions={
          <ActionPanel>
            <ActionPanel.Section title="Contents Search">
              <ContentToggleActions toggles={contentToggles} />
            </ActionPanel.Section>
            <Action title="Refresh" icon={Icon.ArrowClockwise} onAction={state.refresh} />
            <Action.CopyToClipboard title="Copy Query" content={query} />
          </ActionPanel>
        }
      />
    );
  }

  if (parseQuery(query).text !== "") {
    return (
      <List.EmptyView
        icon={Icon.MagnifyingGlass}
        title="No matches"
        description={`Nothing in ${state.searchRoot ? displayPath(state.searchRoot) : "this scope"} matches “${query}”.`}
        actions={
          <ActionPanel>
            <Action title="Refresh" icon={Icon.ArrowClockwise} onAction={state.refresh} />
            <Action.CopyToClipboard title="Copy Query" content={query} />
            <Action title="Configure Custom Commands…" icon={Icon.Gear} onAction={onManageCustom} />
          </ActionPanel>
        }
      />
    );
  }

  return (
    <List.EmptyView
      icon={Icon.Folder}
      title={scope === "everything" ? "Nothing at /" : "Empty folder"}
      description={state.isLoading ? "Loading…" : "This folder has no visible entries."}
      actions={
        <ActionPanel>
          {state.searchRoot && <CreateActions target={state.searchRoot} onDone={state.refresh} />}
          <Action
            title="Go up"
            icon={Icon.ArrowUp}
            shortcut={{ modifiers: ["cmd"], key: "backspace" }}
            onAction={onGoUp}
          />
          <Action title="Configure Custom Commands…" icon={Icon.Gear} onAction={onManageCustom} />
          <Action title="Refresh" icon={Icon.ArrowClockwise} onAction={state.refresh} />
        </ActionPanel>
      }
    />
  );
}

function ItemActions(props: {
  row: Row;
  currentPath: string;
  customCommands: CustomCommand[];
  showPreview: boolean;
  onCustom: (custom: CustomCommand, row: Row) => void;
  onDrill: (row: Row) => void;
  onUp: () => void;
  onRefresh: () => void;
  onManageCustom: () => void;
  onTogglePreview: () => void;
  /** Appended to the first section, e.g. the path-hint "Complete Path" action. */
  extra?: ReactNode;
  /** Normal-mode rows bind Tab to Drill In. Path-hint rows spend Tab on path completion instead. */
  tabDrill?: boolean;
  /** Set on contents-search hits: adds the regex and .gitignore toggles. */
  contentToggles?: ContentToggles;
}) {
  const {
    row,
    currentPath,
    customCommands,
    showPreview,
    onCustom,
    onDrill,
    onUp,
    onRefresh,
    onManageCustom,
    onTogglePreview,
  } = props;
  const dialogOpen = useDialogOpen();
  // The selected row, or the folder shown in Raycast when the row is the ".." entry or a broken link.
  const dialogTarget = row.isBroken || row.isParent ? currentPath : row.path;
  const sendToDialog = (targetPath: string) => (
    <Action
      title="Use in Open/Save Dialog"
      icon={Icon.AppWindow}
      shortcut={{ modifiers: ["ctrl", "cmd"], key: "d" }}
      onAction={async () => {
        await sendPathToDialog(targetPath, runOsascript, {
          closeMainWindow,
          showHUD,
          showToast: (opts) => showToast(opts as Toast.Options),
          ToastStyleFailure: Toast.Style.Failure,
          openAccessibilitySettings,
          openAutomationSettings,
        });
      }}
    />
  );

  return (
    <ActionPanel>
      {(!row.isBroken || props.extra || (dialogOpen && currentPath !== "")) && (
        <ActionPanel.Section>
          {!row.isBroken && (
            <>
              {row.isDirectory ? (
                <Action
                  title="Drill in"
                  icon={Icon.Folder}
                  shortcut={props.tabDrill ? { modifiers: [], key: "tab" } : undefined}
                  onAction={() => onDrill(row)}
                />
              ) : (
                <Action title="Open" icon={Icon.Document} onAction={() => onDrill(row)} />
              )}
              <Action.OpenWith path={row.path} shortcut={{ modifiers: ["cmd"], key: "return" }} />
              {!row.isDirectory && <Action.ShowInFinder path={row.path} />}
              <Action.ToggleQuickLook />
            </>
          )}
          {dialogOpen && dialogTarget !== "" && sendToDialog(dialogTarget)}
          {props.extra}
        </ActionPanel.Section>
      )}

      <ActionPanel.Section title="Manage">
        {!row.isBroken && (
          <Action
            title="Copy"
            icon={Icon.Clipboard}
            shortcut={{ modifiers: ["cmd"], key: "c" }}
            onAction={async () => {
              await Clipboard.copy({ file: row.path });
              await showToast({ style: Toast.Style.Success, title: "Copied", message: row.name });
            }}
          />
        )}
        <CopyInfoActions row={row} />
        <Action.Push
          title="Rename"
          icon={Icon.Pencil}
          shortcut={{ modifiers: ["cmd", "shift"], key: "r" }}
          target={<RenameForm row={row} onDone={onRefresh} />}
        />
        <Action.Trash
          paths={[row.path]}
          title="Delete"
          shortcut={{ modifiers: ["ctrl"], key: "x" }}
          onTrash={onRefresh}
        />
      </ActionPanel.Section>

      {/* A contents hit belongs to a search, not a folder, so "New File Here" would have no clear target. */}
      {!props.contentToggles && (
        <ActionPanel.Section title="Create">
          <CreateActions target={currentPath} onDone={onRefresh} />
        </ActionPanel.Section>
      )}

      <ActionPanel.Section title="Custom">
        {!row.isParent &&
          customCommands.map((custom, index) => (
            <Action
              key={`${index}\u0000${custom.title}\u0000${custom.command}`}
              title={custom.title}
              icon={Icon.Terminal}
              onAction={() => onCustom(custom, row)}
            />
          ))}
        <Action title="Configure Custom Commands…" icon={Icon.Gear} onAction={onManageCustom} />
      </ActionPanel.Section>

      {props.contentToggles && (
        <ActionPanel.Section title="Contents Search">
          <ContentToggleActions toggles={props.contentToggles} />
        </ActionPanel.Section>
      )}

      <ActionPanel.Section title="Navigate">
        <Action
          title={showPreview ? "Hide Preview" : "Show Preview"}
          icon={Icon.Eye}
          shortcut={{ modifiers: ["opt", "cmd"], key: "p" }}
          onAction={onTogglePreview}
        />
        <Action title="Go up" icon={Icon.ArrowUp} shortcut={{ modifiers: ["cmd"], key: "backspace" }} onAction={onUp} />
        <Action
          title="Refresh"
          icon={Icon.ArrowClockwise}
          shortcut={Keyboard.Shortcut.Common.Refresh}
          onAction={onRefresh}
        />
      </ActionPanel.Section>
    </ActionPanel>
  );
}

function CreateActions(props: { target: string; onDone: () => void }) {
  const { target, onDone } = props;

  return (
    <>
      <Action.Push
        title="New Folder Here"
        icon={Icon.Folder}
        shortcut={{ modifiers: ["cmd", "shift"], key: "n" }}
        target={<NewItemForm kind="folder" target={target} onDone={onDone} />}
      />
      <Action.Push
        title="New File Here"
        icon={Icon.Document}
        shortcut={Keyboard.Shortcut.Common.New}
        target={<NewItemForm kind="file" target={target} onDone={onDone} />}
      />
    </>
  );
}

function RenameForm(props: { row: Row; onDone: () => void }) {
  const { row, onDone } = props;
  const { pop } = useNavigation();
  const [name, setName] = useState(row.name);
  const [error, setError] = useState<string | undefined>();

  const submit = async () => {
    const problem = validateEntryName(name);
    if (problem) {
      setError(problem);
      return;
    }
    if (name.trim() === row.name) {
      pop();
      return;
    }
    try {
      const nextPath = await renameEntry(row.path, name);
      await showToast({ style: Toast.Style.Success, title: "Renamed", message: path.basename(nextPath) });
      onDone();
      pop();
    } catch (renameError) {
      setError(messageOf(renameError));
    }
  };

  return (
    <Form
      navigationTitle={`Rename ${row.name}`}
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Rename" icon={Icon.Pencil} onSubmit={submit} />
        </ActionPanel>
      }
    >
      <Form.TextField id="name" title="Name" value={name} error={error} onChange={setName} autoFocus />
    </Form>
  );
}

function NewItemForm(props: { kind: "folder" | "file"; target: string; onDone: () => void }) {
  const { kind, target, onDone } = props;
  const { pop } = useNavigation();
  const [name, setName] = useState("");
  const [error, setError] = useState<string | undefined>();

  const submit = async () => {
    const problem = validateEntryName(name);
    if (problem) {
      setError(problem);
      return;
    }
    try {
      const created = kind === "folder" ? await createFolder(target, name) : await createFile(target, name);
      await showToast({
        style: Toast.Style.Success,
        title: kind === "folder" ? "Folder created" : "File created",
        message: path.basename(created),
      });
      onDone();
      pop();
    } catch (createError) {
      setError(messageOf(createError));
    }
  };

  return (
    <Form
      navigationTitle={
        kind === "folder" ? `New Folder in ${displayPath(target)}` : `New File in ${displayPath(target)}`
      }
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Create" icon={Icon.Plus} onSubmit={submit} />
        </ActionPanel>
      }
    >
      <Form.TextField
        id="name"
        title="Name"
        placeholder={kind === "folder" ? "Folder name" : "file.txt"}
        value={name}
        error={error}
        onChange={setName}
        autoFocus
      />
    </Form>
  );
}
