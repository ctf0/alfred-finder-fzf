# Finder Search

Finder+fzf search for Alfred and Raycast.

## Alfred

Type `fff` in Alfred to search from the front Finder folder with fzf.

### Requirements

- Alfred with Powerpack (workflows enabled)
- Node.js on `/usr/bin/env node`
- `fzf` available in your login shell environment

### Usage

1. Open a Finder window at the folder to search.
2. Type `fff <keyword> [depth|-] [up]` in Alfred.
3. Select a result and press Enter.

- `keyword`: search text. Prefix with `^` to invert the configured **Search mode**.
- `depth`: number, or `-` to keep the `FZF_DEFAULT_COMMAND` default.
- `up`: number of folders to go up from the Finder folder. `0` starts from `~`.

Examples:

- `fff config` searches the top level for `config`
- `fff config 3` searches up to 3 levels deep
- `fff config 3 2` searches depth 3 from 2 folders up
- `fff config - 1` uses the default depth from the parent folder
- `fff config x` shows an error

### Install

Import `alfred/Finder-fzf-Search.alfredworkflow` into Alfred.

### Build

From the repo root:

```sh
make alfred-build
```

Output: `alfred/Finder-fzf-Search.alfredworkflow`.

Or manually:

```sh
cd alfred/src && zip -r ../Finder-fzf-Search.alfredworkflow . -x "*.DS_Store" -x ".*" -x ".*/"
```

## Raycast

One Raycast command that browses the current Finder folder, filters files as you type, searches deeper with fzf, previews files, and manages results.

### Requirements

- macOS and Raycast
- `fzf` from your login shell: `brew install fzf`
- `fd` optional: `brew install fd`. Used for browsing and as search fallback, then `find`.

The extension sources your shell rc file so `FZF_DEFAULT_COMMAND` resolves like in a terminal.

### Install

```sh
cd raycast
mkdir -p assets
cp ../alfred/src/icon.png assets/icon.png
npm install
npm run dev
```

Raycast loads the command as **Finder Search**. Assign an alias (`fff`) or a hotkey in Raycast settings.

### Build

```sh
cd raycast
npm run build
```

Or from the repo root: `make raycast-build`.

### Usage

Folders come before files. `.DS_Store` is excluded. Row titles stay short; the selected item's path is shown in the bottom bar. Broken symlinks show a red warning icon.

- Empty search bar: browse the current folder.
- Plain query: filters loaded rows instantly in memory.
- Numeric depth prefix (`3:query`): lists to depth 3 and ranks with fzf.

**Scope:** Finder (selection or front window, falling back to Home), Home, or Everything (`/`, best effort).

**Query syntax:**

- `report` filters loaded rows: fuzzy, or exact when Search Mode is strict.
- `^report` inverts Search Mode for this query.
- `3:report` lists up to depth 3, then ranks with fzf.
- `\3:2` searches for the literal text `3:2`.
- `3:` shows loaded rows; depth applies once text follows.

Depth flags in `FZF_DEFAULT_COMMAND` are rewritten for the requested depth. If the command has no depth flag, it runs unchanged with a notice.

**Keys:**

- **Enter** drills into a folder, opens a file, or goes up on `..`.
- **Tab** drills into a folder (in path mode it appends the selected entry instead).
- **⌘Enter** opens the selection with another app.
- **⌥⌘P** toggles the preview panel.
- **⌘R** clears the cache and reloads.

`..` is always first except at `/`.

**Preview:** shows text (first 64 KB or 400 lines), common images, or file metadata for the selected item. Toggle with **⌥⌘P** or the action; the **Show Preview Panel** preference sets whether it starts visible.

**Actions:** Open, Open in Finder, Show in Finder, Open With, Quick Look, Copy, Copy Path, Copy Name, Move to Trash, Rename, New Folder, New File, Go Up, Refresh, Reveal in Terminal, Show/Hide Preview, and Configure Custom Commands.

**Custom commands:** configure from the **Custom Commands** command or **Configure Custom Commands…** in the action panel. Each has a title and shell command, e.g. title `Open in VS Code`, command `code {path}`. `{path}`, `{name}`, and `{dir}` are shell-quoted before running. `FINDER_SEARCH_PATH`, `FINDER_SEARCH_NAME`, and `FINDER_SEARCH_DIR` are also set. Commands run through your login shell in the item's folder and are stored in Raycast LocalStorage.

**Caching:** listings stay in memory for the session only (default 60 s, configurable). ⌘R and file operations clear the cache. There is no disk cache.
