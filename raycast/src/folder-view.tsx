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
import { useCallback, useEffect, useMemo, useState } from "react";

import { saveCustomCommands } from "./custom-command-store";
import { CustomCommandsManager } from "./custom-commands-manager";
import { FilePreview } from "./file-preview";
import { refreshShell, setCustomCommandsPersisted, setShowPreview, useAppState } from "./lib/app-state";
import { expandCustomCommand, type CustomCommand } from "./lib/custom-commands";
import {
  createFile,
  createFolder,
  formatBytes,
  renameEntry,
  sortRowsByMode,
  validateEntryName,
  type SortMode,
} from "./lib/files";
import { openAutomationSettings } from "./lib/finder";
import { groupByKind } from "./lib/groups";
import { parseQuery } from "./lib/query";
import { runShellAction } from "./lib/shell";
import { useListing, type Row, type Scope, type Settings } from "./use-listing";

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
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    void refreshShell();
  }, []);

  const onNotice = useCallback((message: string) => {
    void showToast({ style: Toast.Style.Failure, title: message });
  }, []);

  const state = useListing({
    scope: isRoot ? scope : "finder",
    query,
    settings,
    onNotice,
    initialPath,
    isRoot,
  });

  const goUp = isRoot ? state.goUp : pop;

  const browsing = parseQuery(query).text === "";
  // The menu reorders loaded rows in every mode; "name" keeps browse order and search rank order as-is.
  const sortedRows = useMemo(() => sortRowsByMode(state.rows, sortBy), [sortBy, state.rows]);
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

  const title = isRoot
    ? displayPath(selectedRow && !selectedRow.isParent ? selectedRow.path : (state.currentPath ?? ""))
    : displayPath(initialPath ?? state.currentPath ?? "");
  const navigationTitle = title === "" ? "Finder Search" : title;

  const emptyView = renderEmptyView({
    state,
    scope,
    query,
    onScopeChange: isRoot ? setScope : undefined,
    onManageCustom: manageCustomCommands,
    onGoUp: goUp,
  });

  const renderRow = (row: Row) => (
    <List.Item
      key={row.path}
      id={row.path}
      title={row.relativePath}
      subtitle={row.linkTarget ?? undefined}
      icon={row.isParent ? Icon.ArrowUp : { fileIcon: row.path }}
      quickLook={row.isBroken ? undefined : { path: row.path, name: row.name }}
      accessories={rowAccessories(row, showPreview)}
      detail={showPreview ? <FilePreview row={row} active={row.path === selectedRow?.path} /> : undefined}
      actions={
        <ItemActions
          row={row}
          currentPath={state.currentPath ?? ""}
          customCommands={customCommands}
          showPreview={showPreview}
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
      isShowingDetail={showPreview && state.rows.length > 0}
      searchText={query}
      onSearchTextChange={setQuery}
      onSelectionChange={setSelectedId}
      navigationTitle={navigationTitle}
      searchBarPlaceholder="Search files — N: depth, : any depth"
      searchBarAccessory={
        <BrowseDropdown
          isRoot={isRoot}
          scope={scope}
          onScopeChange={setScope}
          sortBy={sortBy}
          onSortChange={setSortBy}
        />
      }
    >
      {state.rows.length === 0 ? (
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
        <List.Section title={undefined}>{flatRows.map((row) => renderRow(row))}</List.Section>
      )}
    </List>
  );
}

function BrowseDropdown(props: {
  isRoot: boolean;
  scope: Scope;
  onScopeChange: (next: Scope) => void;
  sortBy: SortMode;
  onSortChange: (next: SortMode) => void;
}) {
  return (
    <List.Dropdown
      tooltip="Sort and scope"
      value={`sort:${props.sortBy}`}
      onChange={(value) => {
        if (value.startsWith("sort:")) {
          props.onSortChange(value.slice(5) as SortMode);
          return;
        }
        if (value.startsWith("scope:") && props.isRoot) {
          props.onScopeChange(normalizeScope(value.slice(6)));
        }
      }}
    >
      <List.Dropdown.Section title="Sort By">
        <List.Dropdown.Item title="Name" value="sort:name" />
        <List.Dropdown.Item title="Size" value="sort:size" />
        <List.Dropdown.Item title="Date Modified" value="sort:date" />
      </List.Dropdown.Section>
      {props.isRoot && (
        <List.Dropdown.Section title="Scope">
          <List.Dropdown.Item title="Finder" value="scope:finder" icon={Icon.Finder} />
          <List.Dropdown.Item title="Home" value="scope:home" icon={Icon.House} />
          <List.Dropdown.Item title="Everything" value="scope:everything" icon={Icon.Globe} />
        </List.Dropdown.Section>
      )}
    </List.Dropdown>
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
          <Action title="Go Up" icon={Icon.ArrowUp} onAction={onGoUp} />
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
      {!row.isBroken && (
        <ActionPanel.Section>
          {row.isDirectory ? (
            <Action title="Drill In" icon={Icon.Folder} onAction={() => onDrill(row)} />
          ) : (
            <Action title="Open" icon={Icon.Document} onAction={() => onDrill(row)} />
          )}
          <Action.OpenWith path={row.path} shortcut={{ modifiers: ["cmd"], key: "return" }} />
          {!row.isDirectory && <Action.ShowInFinder path={row.path} />}
          <Action.ToggleQuickLook />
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
        <Action title="Go Up" icon={Icon.ArrowUp} onAction={onUp} />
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
