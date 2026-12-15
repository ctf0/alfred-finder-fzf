import { LocalStorage } from "@raycast/api";

import { parseStoredCustomCommands, serializeCustomCommands, type CustomCommand } from "./lib/custom-commands";

const STORAGE_KEY = "finder-search.custom-commands";

export async function loadCustomCommands(): Promise<CustomCommand[]> {
  const raw = await LocalStorage.getItem<string>(STORAGE_KEY);
  return parseStoredCustomCommands(raw);
}

export async function saveCustomCommands(commands: CustomCommand[]): Promise<void> {
  if (commands.length === 0) {
    await LocalStorage.removeItem(STORAGE_KEY);
    return;
  }
  await LocalStorage.setItem(STORAGE_KEY, serializeCustomCommands(commands));
}
