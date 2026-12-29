# Finder Search

Finder+fzf search for Alfred and Raycast.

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

Import `Finder-fzf-Search.alfredworkflow` into Alfred.

### Build

From the repo root:

```sh
make alfred-build
```

Output: `Finder-fzf-Search.alfredworkflow`.

Or manually:

```sh
cd src && zip -r ../Finder-fzf-Search.alfredworkflow . -x "*.DS_Store" -x ".*" -x ".*/"
```