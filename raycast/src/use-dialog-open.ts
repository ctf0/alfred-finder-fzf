import { useEffect, useState } from "react";

import { detectOpenDialog, runOsascript } from "./lib/dialog";

/** Every row shares one answer, so the check runs once per launch instead of once per action panel. */
const FRESH_MS = 5_000;
let cached: { at: number; result: Promise<boolean> } | null = null;

function dialogOpen(): Promise<boolean> {
  const now = Date.now();
  if (!cached || now - cached.at > FRESH_MS) {
    cached = { at: now, result: detectOpenDialog(runOsascript) };
  }
  return cached.result;
}

/** True while the app behind Raycast shows an Open/Save dialog (or when that could not be told). */
export function useDialogOpen(): boolean {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    void dialogOpen().then((value) => {
      if (alive) setOpen(value);
    });
    return () => {
      alive = false;
    };
  }, []);

  return open;
}
