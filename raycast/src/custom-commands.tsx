import { List } from "@raycast/api";

import { CustomCommandsManager } from "./custom-commands-manager";
import { useCustomCommands } from "./use-custom-commands";

export default function CustomCommandsCommand() {
  const { commands, isLoading, update } = useCustomCommands();

  if (isLoading) {
    return <List isLoading navigationTitle="Custom Commands" />;
  }

  return <CustomCommandsManager commands={commands} onChange={update} />;
}
