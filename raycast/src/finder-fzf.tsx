import { getPreferenceValues } from "@raycast/api";
import { useEffect, useMemo } from "react";

import { loadContentFlags } from "./content-flags-store";
import { loadCustomCommands } from "./custom-command-store";
import { FolderView } from "./folder-view";
import { refreshShell, setContentFlags, setCustomCommands, setShowPreview } from "./lib/app-state";
import type { Scope, Settings } from "./use-listing";

interface Prefs {
  default_scope: string;
  search_mode: string;
  preview_default: string;
  cache_ttl: string;
  max_results: string;
  any_depth: string;
  depth_debounce: string;
  respect_ignore_files: boolean;
  rg_respect_gitignore: boolean;
  auto_expand_depth: boolean;
}

function positiveInt(value: string, fallback: number): number {
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function positiveIntOrNull(value: string): number | null {
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function nonNegativeInt(value: string, fallback: number): number {
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function normalizeScope(value: string): Scope {
  return value === "home" || value === "everything" ? value : "finder";
}

export default function Command() {
  const preferences = useMemo(() => getPreferenceValues<Prefs>(), []);
  const settings = useMemo<Settings>(
    () => ({
      searchMode: preferences.search_mode === "strict" ? "strict" : "loose",
      cacheTtlMs: nonNegativeInt(preferences.cache_ttl, 60) * 1000,
      maxResults: positiveInt(preferences.max_results, 200),
      anyDepth: positiveIntOrNull(preferences.any_depth),
      depthDebounceMs: nonNegativeInt(preferences.depth_debounce, 300),
      respectIgnoreFiles: preferences.respect_ignore_files === true,
      // Unset reads as on: the preference defaults to checked.
      rgRespectGitignore: preferences.rg_respect_gitignore !== false,
      autoExpandDepth: preferences.auto_expand_depth === true,
    }),
    [preferences],
  );

  useEffect(() => {
    setShowPreview(preferences.preview_default !== "hide");
    void refreshShell();
    loadCustomCommands()
      .then((stored) => setCustomCommands(stored))
      .catch(() => {
        // Storage read failure leaves the custom command list empty.
      });
    loadContentFlags()
      .then((flags) => setContentFlags(flags))
      .catch(() => {
        // Storage read failure keeps the default contents-search toggles.
      });
  }, [preferences.preview_default]);

  return <FolderView isRoot defaultScope={normalizeScope(preferences.default_scope)} settings={settings} depth={0} />;
}
