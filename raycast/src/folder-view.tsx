import {
  Action,
  ActionPanel,
  Clipboard,
  Color,
  Form,
  Icon,
  List,
  Toast,
  open,
  showToast,
  useNavigation,
} from "@raycast/api";
import { homedir } from "node:os";
import path from "node:path";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { saveCustomCommands } from "./custom-command-store";
import { CustomCommandsManager } from "./custom-commands-manager";
import { FilePreview } from "./file-preview";
import { refreshShell, setCustomCommandsPersisted, setShowPreview, useAppState } from "./lib/app-state";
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
import { openAutomationSettings, isAutomationDenied } from "./lib/finder";
import { groupByKind } from "./lib/groups";
import { expandPathHint, parsePathPrefix, parseQuery } from "./lib/query";
import { runShellAction } from "./lib/shell";
import { middleTruncate } from "./lib/text";
import { resolveFinderPath, useListing, type Row, type Scope, type Settings } from "./use-listing";

const MAX_PUSH_DEPTH = 32;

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

function rowAccessories(row: Row, showPreview: boolean): List.Item.Accessory[] | undefined {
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
  const { customCommands, showPreview } = useAppState();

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

  // A query starting with "~" or "/" is a path hint: no searching while it is typed. The list shows
  // the deepest resolved directory's entries filtered by the last segment — Tab appends the selected
  // entry so the user builds the path from the list, Enter opens it (directory → folder, file → open).
  const pathHint = parsePathPrefix(query);
  const expandedHint = pathHint !== null ? expandPathHint(pathHint, homedir()) : null;
  // "~doc" does not expand to an absolute path, so it can never resolve.
  const hintResolvable = expandedHint !== null && path.isAbsolute(expandedHint);
  const hintEndsWithSlash = pathHint !== null && pathHint.endsWith("/");
  const hintDir =
    !hintResolvable || expandedHint === null
      ? null
      : pathHint === "~" || hintEndsWithSlash
        ? expandedHint
        : path.dirname(expandedHint);
  const hintSegment = !hintResolvable || pathHint === "~" || hintEndsWithSlash ? "" : path.basename(expandedHint ?? "");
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
    if (pathHint === "~" || pathHint.endsWith("/")) {
      setQuery(`${pathHint === "~" ? "~/" : pathHint}${name}${suffix}`);
      return;
    }
    setQuery(`${pathHint.slice(0, pathHint.lastIndexOf("/") + 1)}${name}${suffix}`);
  };

  // The root resolves a scope change through useListing's scope effect. A drilled-down view
  // retargets itself directly: Home and Everything are constants, Finder re-reads the front window.
  const onScopeChange = (next: Scope) => {
    setScope(next);
    // A scope switch leaves path-hint mode: the input resets and the view jumps to the new scope.
    if (pathHint !== null) setQuery("");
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
    query,
    settings,
    onNotice,
    initialPath,
    isRoot,
  });

  // Going up keeps the parent's trailing slash so the view lists that directory's own items,
  // and records the removed segment so it is pinned to the top of that list — Raycast selects
  // the first row, so the folder we came from is the selected one. The pin lasts until the
  // query changes.
  const goUpFromHint = (hint: string) => {
    const base = hint.endsWith("/") ? hint.slice(0, -1) : hint;
    // Absolute, so it compares against the expanded hint directory ("~/x" never equals "/Users/me/x").
    const absolute = expandPathHint(base, homedir());
    setPendingHintUp(absolute);
    // Pre-set the selection to that path: the pinned row carries it as its id, so the
    // selection matches the row the moment it mounts (the pattern browse mode uses).
    setSelectedId(absolute);
    // "~" has no slash to cut at: its parent is the folder holding the home directory.
    setQuery(base === "~" ? path.join(path.dirname(absolute), "/") : base.slice(0, base.lastIndexOf("/") + 1) || "/");
  };

  const onSearchTextChange = (next: string) => {
    // cmd+backspace clears the field in a single empty event (Raycast consumes the key itself);
    // in path mode that means "go up a level" instead of wiping the typed path. A single-character
    // query ("/" or "~") is the exception: a plain backspace also produces that empty event, and
    // there is nothing to go up from, so it clears the field and leaves path mode.
    if (pathHint !== null && hintResolvable && next === "" && query.length > 1) {
      goUpFromHint(pathHint);
      return;
    }
    // Typing ends the go-up pin; an echo of the programmatic query (next === query) must not.
    if (next !== query) setPendingHintUp(null);
    setQuery(next);
  };

  const goUp = () => {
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
  useEffect(() => {
    const previous = previousPathRef.current;
    previousPathRef.current = state.currentPath;
    if (previous && previous !== state.currentPath) {
      setSelectedId(previous);
    }
  }, [state.currentPath]);

  const browsing = parseQuery(query).text === "";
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

  const selectedRow = renderedRows.find((row) => row.path === selectedId) ?? renderedRows[0];

  const updateCustomCommands = useCallback(async (next: CustomCommand[]) => {
    await setCustomCommandsPersisted(next, saveCustomCommands);
  }, []);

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
    const vars = { path: row.path, name: row.name, dir };
    try {
      await runShellAction({
        shellPath: state.shellPath,
        command: expandCustomCommand(custom.command, vars),
        cwd: dir,
        env: { FINDER_SEARCH_PATH: vars.path, FINDER_SEARCH_NAME: vars.name, FINDER_SEARCH_DIR: vars.dir },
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

  // In path-hint mode the title badge mirrors the path being typed, not the Finder window's path.
  const title =
    pathHint !== null && hintResolvable
      ? displayPath(normalizePath(expandedHint ?? ""))
      : isRoot
        ? displayPath(selectedRow && !selectedRow.isParent ? selectedRow.path : (state.currentPath ?? ""))
        : displayPath(state.currentPath ?? initialPath ?? "");
  const navigationTitle = title === "" ? "Finder Search" : title;

  const emptyView = renderEmptyView({
    state,
    scope,
    query,
    onScopeChange,
    onManageCustom: manageCustomCommands,
    onGoUp: goUp,
  });

  const renderRow = (row: Row) => (
    <List.Item
      key={row.path}
      id={row.path}
      title={middleTruncate(row.relativePath)}
      subtitle={row.linkTarget ? middleTruncate(row.linkTarget) : undefined}
      icon={
        row.isParent
          ? Icon.ArrowUp
          : row.isBroken
            ? { source: Icon.ExclamationMark, tintColor: Color.Red }
            : { fileIcon: row.path }
      }
      quickLook={row.isBroken ? undefined : { path: row.path, name: row.name }}
      accessories={rowAccessories(row, showPreview)}
      detail={showPreview ? <FilePreview row={row} active={row.path === selectedRow?.path} /> : undefined}
      actions={
        <ItemActions
          row={row}
          currentPath={state.currentPath ?? ""}
          customCommands={customCommands}
          showPreview={showPreview}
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
        if (id === null || id === "__path_missing__") return;
        setSelectedId(id);
      }}
      navigationTitle={navigationTitle}
      searchBarPlaceholder="Search files — N: depth, : any depth"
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
          currentPath: state.currentPath ?? "",
          customCommands,
          showPreview,
          onCustom: runCustom,
          onUp: goUp,
          onRefresh: state.refresh,
          onManageCustom: manageCustomCommands,
          onTogglePreview: () => setShowPreview(!showPreview),
        })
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
          title={state.depthExpanded ? "Any Depth" : undefined}
          subtitle={
            state.depthExpanded ? "No matches at the requested depth — showing results from any depth." : undefined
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
  currentPath: string;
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
    currentPath,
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
      path: target,
      name: entry.name,
      relativePath: entry.name,
      isDirectory: entry.isDirectory,
      size: entry.size,
      modifiedAt: entry.modifiedAt,
      linkTarget: entry.linkTarget,
      isParent: false,
      isBroken: entry.isBroken ?? false,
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

function renderEmptyView(props: {
  state: ReturnType<typeof useListing>;
  scope: Scope;
  query: string;
  onScopeChange?: (next: Scope) => void;
  onManageCustom: () => void;
  onGoUp: () => void;
}) {
  const { state, scope, query, onScopeChange, onManageCustom, onGoUp } = props;
  const error = state.error;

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

  if (error) {
    return (
      <List.EmptyView
        icon={Icon.ExclamationMark}
        title="Could not load files"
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
    return <List.EmptyView icon={Icon.MagnifyingGlass} title="Loading…" />;
  }

  if (parseQuery(query).text !== "") {
    return (
      <List.EmptyView
        icon={Icon.MagnifyingGlass}
        title="No matches"
        description={`Nothing in ${state.currentPath ? displayPath(state.currentPath) : "this scope"} matches “${query}”.`}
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
          {state.currentPath && <CreateActions target={state.currentPath} onDone={state.refresh} />}
          <Action
            title="Go Up"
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

  return (
    <ActionPanel>
      {(!row.isBroken || props.extra) && (
        <ActionPanel.Section>
          {!row.isBroken && (
            <>
              {row.isDirectory ? (
                <Action
                  title="Drill In"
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
        <Action.CopyToClipboard title="Copy Path" content={row.path} />
        <Action.CopyToClipboard title="Copy Name" content={row.name} />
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

      <ActionPanel.Section title="Create">
        <CreateActions target={currentPath} onDone={onRefresh} />
      </ActionPanel.Section>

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

      <ActionPanel.Section title="Navigate">
        <Action
          title={showPreview ? "Hide Preview" : "Show Preview"}
          icon={Icon.Eye}
          shortcut={{ modifiers: ["opt", "cmd"], key: "p" }}
          onAction={onTogglePreview}
        />
        <Action title="Go Up" icon={Icon.ArrowUp} shortcut={{ modifiers: ["cmd"], key: "backspace" }} onAction={onUp} />
        <Action
          title="Refresh"
          icon={Icon.ArrowClockwise}
          shortcut={{ modifiers: ["cmd"], key: "r" }}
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
        shortcut={{ modifiers: ["cmd"], key: "n" }}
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
