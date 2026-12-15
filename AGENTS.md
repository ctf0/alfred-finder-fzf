# Agent notes

## Layout

- `alfred/` — the existing Alfred workflow (`fff`). Build with `make alfred-build`; output `alfred/Finder-fzf-Search.alfredworkflow`.
- `raycast/` — the Raycast extension. One command, `finder-fzf`.
- `docs/plans/` — design plans.

## Checks

After every change under `raycast/`, run:

1. `npm test` (in `raycast/`) — `tsx --test` on `__tests__/*.test.ts`.
2. `npm run typecheck` — `tsc --noEmit`.
3. `npm run fmt:check` — Prettier.

Or `make raycast-check` from the repo root, which runs all three.

For any change to the manifest, preferences, or `src/*.tsx`, run `npm run dev` (`ray develop`) and exercise the command before calling it done. Typecheck alone does not prove Raycast renders the command.

## Raycast rules

- `src/lib/` must not import `@raycast/api`. Clipboard, navigation, and UI stay in `src/*.tsx`.
- Pure logic gets a unit test in `__tests__/`. Shell and filesystem behavior that needs a real machine goes in the manual QA list, not a flaky test.
- The listing cache is session-only. Do not add disk persistence or a background revalidation path.
- Shell invocation uses the user's login shell and sources the rc file so `FZF_DEFAULT_COMMAND` resolves the way it does in Alfred. Keep depth rewriting in `src/lib/shell.ts`; do not move it into `sed` inside the shell script.
- Spawn detached and kill the process group on timeout or unmount. A timed-out listing must not become an unkillable child.
- Keep the depth-prefix syntax in `src/lib/query.ts` as the single parser. Do not add a second place that reads `3:` or the bare `:` (any depth).
- Folder navigation pushes one `FolderView` per folder level. Backspace-when-empty and Esc pop through Raycast's native Go Back, so do not rebuild a flat-list backspace. Only the root view shows the scope dropdown. Drilling comes from Enter on a folder; Cmd+Enter opens with… and no parent row renders. Cap push depth so a symlink loop cannot push forever.
- Push freezes prop values, so cross-level state (shell context, custom commands, preview visibility) lives in the module store in `src/lib/app-state.ts` and is read with `useSyncExternalStore`. Do not pass root-owned state to pushed views as props.
- Kind sections (`src/lib/groups.ts`, `src/lib/kinds.ts`) render only while browsing, with no query text. Searching renders flat. Deep `3:` results keep fzf's natural rank order; do not re-add a folders-first partition there. `.app` (case-insensitive) groups under Applications before the directory check.
- On pop from a pushed folder, the parent view revalidates its listing so Create, Rename, and Trash done in a child show up fresh.

## Shell commands

- Run one command per shell call.
- Append every new project command to the `Makefile`, not to a scattered note.
