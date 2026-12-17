import { useCallback, useEffect, useState } from "react";

import { loadCustomCommands, saveCustomCommands } from "./custom-command-store";
import type { CustomCommand } from "./lib/custom-commands";

export function useCustomCommands() {
  const [commands, setCommands] = useState<CustomCommand[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    let active = true;
    loadCustomCommands()
      .then((stored) => {
        if (active) setCommands(stored);
      })
      .catch((loadError) => {
        // Storage read failure leaves the custom command list empty.
        console.error("[finder-fzf] could not load custom commands", loadError);
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const update = useCallback(async (next: CustomCommand[]) => {
    await saveCustomCommands(next);
    setCommands(next);
  }, []);

  return { commands, isLoading, update };
}
