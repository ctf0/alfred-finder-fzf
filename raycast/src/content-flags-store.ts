import { LocalStorage } from "@raycast/api";

import { parseStoredContentFlags, serializeContentFlags, type ContentFlags } from "./lib/content-flags";

const STORAGE_KEY = "finder-search.content-flags";

export async function loadContentFlags(): Promise<ContentFlags> {
  const raw = await LocalStorage.getItem<string>(STORAGE_KEY);
  return parseStoredContentFlags(raw);
}

export async function saveContentFlags(flags: ContentFlags): Promise<void> {
  await LocalStorage.setItem(STORAGE_KEY, serializeContentFlags(flags));
}
