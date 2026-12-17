import { LocalStorage } from "@raycast/api";

import { resolveStoredCustomCommands, serializeCustomCommands, type CustomCommand } from "./lib/custom-commands";

const STORAGE_KEY = "finder-search.custom-commands";

/** The stored commands, or the defaults on a first launch. */
export async function loadCustomCommands(): Promise<CustomCommand[]> {
  const raw = await LocalStorage.getItem<string>(STORAGE_KEY);
  return resolveStoredCustomCommands(raw);
}

/** An empty list is stored as "[]", so deleting every command does not bring the defaults back. */
export async function saveCustomCommands(commands: CustomCommand[]): Promise<void> {
  await LocalStorage.setItem(STORAGE_KEY, serializeCustomCommands(commands));
}
