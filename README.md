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
- `rg` optional: `brew install ripgrep`. Only the contents search (`?text`) needs it.

The extension sources your shell rc file so `FZF_DEFAULT_COMMAND` resolves like in a terminal.

### Install

```sh
mkdir -p raycast/assets
cp alfred/src/icon.png raycast/assets/icon.png
make raycast-install
make raycast-dev
```

Raycast loads the command as **Finder Search**. Assign an alias (`fff`) or a hotkey in Raycast settings.

### Develop

Run these from the repo root as `make raycast-<target>`, or from `raycast/` as `make <target>`.

| Target | What it does |
|---|---|
| `install` | `npm ci` and the git hooks path |
| `dev` | `ray develop` |
| `import` | Builds the extension into Raycast and exits |
| `check` | Format check, typecheck, lint, tests and a build. `FAST=1` skips the build |
| `lint-store` | Full `ray lint`. Run it before publishing |

Other targets: `build`, `fmt`, `fmt-check`, `typecheck`, `lint`, `test`, `clean`. The shared tooling lives in `raycast/.raycast-kit/` (managed by `raycast-kit/sync`, do not edit).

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
- `3:` or `:` alone shows loaded rows and lists nothing deeper; the depth listing starts once text follows.
- `?text` searches file contents with ripgrep (see below). `\?text` searches for file names containing `?text`.
- `/path/` completes entries in that folder. A segment starting with an operator ends the path and searches from that folder: `~/:foo` (Home, any depth), `~/3:foo` (Home, depth 3), `/:?todo` (contents from `/`, any depth), `/private/var/folders/:?foo` (contents in that folder). An operator with nothing after it (`/a/:`, `/a/:?`) keeps the completion list of `/a/` until text follows. Path mode needs `/` or `~/`; bare `~` and `~foo` are plain search text.
- `\:x` keeps an operator-like segment literal: `/a/\:x` completes the entry named `:x`, and `/a/\:x/:foo` searches in `/a/:x`.

Depth flags in `FZF_DEFAULT_COMMAND` are rewritten for the requested depth. If the command has no depth flag, it runs unchanged with a notice.

**Contents search (`?`):** `?text` searches the current folder only, `2:?text` two levels deep, `:?text` to the Any-Depth Cap (unlimited when blank). Typing shows one row, `Search contents for "text"`; press **Enter** on it to run `rg`, so a long pattern does not start a run per keystroke. Editing the query clears the results. Each hit is a row `relative/path:line` with the matched line as its subtitle and the matched word as a colored tag; **Enter** opens the file. With the preview open, the row keeps only the tag, and the preview shows the lines around the match with a bold caption, line numbers, and a `▶ ┃` marker on the hit line. To open at the match, use a custom command with `{location}` (the default **Open in VS Code**, **Sublime Text**, and **Zed** commands do), or `{line}` and `{column}` for editors that take them separately, e.g. `phpstorm --line {line} --column {column} {path}`. Hits have no Create actions. `^` does not invert a contents search.

- Matching is literal and smart-case (lowercase ignores case). **Use Regex** (⌥⌘E) switches to a regex; an invalid regex shows an inline message.
- **Contents Search: Respect .gitignore** (preference, on by default) skips files that `.gitignore`, `.ignore`, and `.rgignore` exclude. **Use .gitignore** (⌥⌘G) overrides it and is remembered. Browse and name search keep their own **Respect Ignore Files** preference. `.git` is never searched and `.rayignore` always applies.
- Limits: 20 matching lines per file, 300 characters per line, **Max Search Results** hits in total, and a 10 s timeout.

**Keys:**

- **Enter** drills into a folder, opens a file, or goes up on `..`. `~/` + Enter opens Home.
- **Tab** drills into a folder (in path mode it appends the selected entry instead, escaping operator-like names with `\`).
- **⌘Backspace** (Go Up) in path mode goes up a folder: completion when completing a path, or returns to completion in the search folder during a path search.
- **⌘Enter** opens the selection with another app.
- **⌃⌘D** sends the selected item to the front Open/Save dialog. It only exists while the app behind Raycast shows one (shortcut is unverified).
- **⌥⌘P** toggles the preview panel.
- **⌘R** clears the cache and reloads.

`..` is always first except at `/`.

**Preview:** shows text (first 64 KB or 400 lines), common images, or file metadata for the selected item. Toggle with **⌥⌘P** or the action; the **Show Preview Panel** preference sets whether it starts visible.

**Actions:** Open, Open in Finder, Show in Finder, Open With, Quick Look, Use in Open/Save Dialog, Copy, Copy File Info (a submenu: all fields, or one of name, path, size, dates, permissions), Move to Trash, Rename, New Folder, New File, Go Up, Refresh, Reveal in Terminal, Show/Hide Preview, and Configure Custom Commands.

**Open/Save dialog:** **Use in Open/Save Dialog** (⌃⌘D) points the front macOS Open/Save dialog at the selected row's path; on the `..` row or a broken link it uses the folder currently shown in Raycast. The action appears only while the app behind Raycast shows such a dialog; if the check fails because access is missing, it stays visible so running it can explain why. The separate no-view command **Go to Finder Folder in Dialog** sends the current Finder folder (selection, else front window, else Home). Raycast needs Accessibility and Automation access; the command shows a settings action when access is missing.

**Custom commands:** configure from the **Custom Commands** command or **Configure Custom Commands…** in the action panel. Each has a title and shell command. A first launch starts with three editors: **Open in VS Code** (`code -g {location}`), **Open in Sublime Text** (`subl {location}`), and **Open in Zed** (`zed {location}`). Edit or delete any of them and add your own; deleting all of them keeps the list empty. **Restore Default Commands** adds back any default whose title is missing without touching the rest. `{path}`, `{name}`, `{dir}`, `{line}`, `{column}`, and `{location}` are shell-quoted before running. `{line}` and `{column}` locate a contents-search hit (the column counts characters, 1-based) and are empty for other rows. `{location}` is the path, or `path:line:column` for a hit, so one command opens a normal file or a hit at the match. `FINDER_SEARCH_PATH`, `FINDER_SEARCH_NAME`, `FINDER_SEARCH_DIR`, `FINDER_SEARCH_LINE`, and `FINDER_SEARCH_COLUMN` are also set. Commands run through your login shell in the item's folder and are stored in Raycast LocalStorage.

**Caching:** listings stay in memory for the session only (default 60 s, configurable). ⌘R and file operations clear the cache. There is no disk cache.
