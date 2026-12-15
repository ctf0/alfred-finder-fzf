import { useSyncExternalStore } from "react";

import type { CustomCommand } from "./custom-commands";
import { resolveShellContext, resolveShellPath, type ShellContext } from "./shell";

export interface AppState {
  shell: ShellContext | null;
  customCommands: CustomCommand[];
  showPreview: boolean;
}

let state: AppState = {
  shell: null,
  customCommands: [],
  showPreview: true,
};

const listeners = new Set<() => void>();
let shellProbe: Promise<void> | null = null;

function emit(): void {
  for (const listener of listeners) listener();
}

function update(patch: Partial<AppState>): void {
  state = { ...state, ...patch };
  emit();
}

export function getAppState(): AppState {
  return state;
}

export function subscribeAppState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Pushed folder views read cross-level state from here. Props freeze at push time in Raycast, so they cannot carry it. */
export function useAppState(): AppState {
  return useSyncExternalStore(subscribeAppState, getAppState, getAppState);
}

export function setShell(shell: ShellContext | null): void {
  update({ shell });
}

/**
 * Probes the login shell once and shares the result with every folder level.
 * Concurrent and repeat calls join the in-flight probe. Pass `force` to re-probe, which is what Refresh does.
 */
export function refreshShell(force = false): Promise<void> {
  if (shellProbe) return shellProbe;
  if (state.shell && !force) return Promise.resolve();

  const shellPath = resolveShellPath();
  shellProbe = resolveShellContext(shellPath)
    .then((context) => {
      update({ shell: context });
    })
    .catch(() => {
      update({ shell: { shellPath, fzfPath: "", fdPath: "", defaultCommand: "", hasFd: false } });
    })
    .finally(() => {
      shellProbe = null;
    });
  return shellProbe;
}

export function setShowPreview(next: boolean): void {
  update({ showPreview: next });
}

export function setCustomCommands(next: CustomCommand[]): void {
  update({ customCommands: next });
}

/** Persists custom commands through the existing storage layer, then pushes the new list to every subscribed view. */
export async function setCustomCommandsPersisted(
  next: CustomCommand[],
  persist: (commands: CustomCommand[]) => Promise<void>,
): Promise<void> {
  await persist(next);
  setCustomCommands(next);
}
