import { Toast, closeMainWindow, showHUD, showToast } from "@raycast/api";

import { openAccessibilitySettings, openAutomationSettings, resolveFinderPath } from "./lib/finder";
import { runOsascript, sendPathToDialog } from "./lib/dialog";

export default async function Command() {
  let target: string;
  try {
    target = await resolveFinderPath();
  } catch (error) {
    await showToast({
      style: Toast.Style.Failure,
      title: "Could not read Finder",
      message: error instanceof Error ? error.message : String(error),
    });
    return;
  }

  await sendPathToDialog(target, runOsascript, {
    closeMainWindow,
    showHUD,
    showToast: (opts) => showToast(opts as Toast.Options),
    ToastStyleFailure: Toast.Style.Failure,
    openAccessibilitySettings,
    openAutomationSettings,
  });
}
