import { Action, ActionPanel, Form, Icon, Keyboard, List, Toast, showToast, useNavigation } from "@raycast/api";
import { useEffect, useState } from "react";

import { missingDefaultCommands, validateCustomCommand, type CustomCommand } from "./lib/custom-commands";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function CustomCommandsManager(props: {
  commands: CustomCommand[];
  onChange: (next: CustomCommand[]) => Promise<void>;
}) {
  const { commands, onChange } = props;
  const [items, setItems] = useState(commands);

  useEffect(() => {
    setItems(commands);
  }, [commands]);

  const persist = async (next: CustomCommand[], toastTitle: string) => {
    await onChange(next);
    setItems(next);
    await showToast({ style: Toast.Style.Success, title: toastTitle });
  };

  const remove = async (index: number) => {
    try {
      await persist(
        items.filter((_, itemIndex) => itemIndex !== index),
        "Custom Command Removed",
      );
    } catch (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Could not remove custom command",
        message: messageOf(error),
      });
    }
  };

  // Adds back only the defaults whose title is missing, so edited or custom entries are never overwritten.
  const missingDefaults = missingDefaultCommands(items);
  const restore = async () => {
    try {
      await persist([...items, ...missingDefaults], `Restored ${missingDefaults.length} Default Command(s)`);
    } catch (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Could not restore default commands",
        message: messageOf(error),
      });
    }
  };
  const restoreAction = () =>
    missingDefaults.length === 0 ? null : (
      <Action title="Restore Default Commands" icon={Icon.ArrowClockwise} onAction={() => void restore()} />
    );

  const addAction = () => (
    <Action.Push
      title="Add Custom Command"
      icon={Icon.Plus}
      shortcut={Keyboard.Shortcut.Common.New}
      target={
        <CustomCommandForm
          navigationTitle="Add Custom Command"
          submitTitle="Add"
          onSubmit={(next) => persist([...items, next], "Custom Command Added")}
        />
      }
    />
  );

  return (
    <List navigationTitle="Custom Commands" searchBarPlaceholder="Search custom commands">
      {items.length === 0 ? (
        <List.EmptyView
          icon={Icon.Terminal}
          title="No custom commands"
          description="Add a title and shell command, or press Enter to restore the defaults. They appear in Finder Search's action panel."
          actions={
            <ActionPanel>
              {restoreAction()}
              {addAction()}
            </ActionPanel>
          }
        />
      ) : (
        items.map((item, index) => (
          <List.Item
            key={`${index}\u0000${item.title}\u0000${item.command}`}
            title={item.title}
            subtitle={item.command}
            icon={Icon.Terminal}
            actions={
              <ActionPanel>
                <Action.Push
                  title="Edit Custom Command"
                  icon={Icon.Pencil}
                  target={
                    <CustomCommandForm
                      navigationTitle={`Edit ${item.title}`}
                      submitTitle="Save"
                      initial={item}
                      onSubmit={(next) =>
                        persist(
                          items.map((current, currentIndex) => (currentIndex === index ? next : current)),
                          "Custom Command Updated",
                        )
                      }
                    />
                  }
                />
                {addAction()}
                {restoreAction()}
                <Action
                  title="Delete Custom Command"
                  icon={Icon.Trash}
                  style={Action.Style.Destructive}
                  shortcut={{ modifiers: ["ctrl"], key: "x" }}
                  onAction={() => void remove(index)}
                />
              </ActionPanel>
            }
          />
        ))
      )}
    </List>
  );
}

function CustomCommandForm(props: {
  navigationTitle: string;
  submitTitle: string;
  initial?: CustomCommand;
  onSubmit: (command: CustomCommand) => Promise<void>;
}) {
  const { navigationTitle, submitTitle, initial, onSubmit } = props;
  const { pop } = useNavigation();
  const [title, setTitle] = useState(initial?.title ?? "");
  const [command, setCommand] = useState(initial?.command ?? "");
  const [titleError, setTitleError] = useState<string | undefined>();
  const [commandError, setCommandError] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);

  const submit = async () => {
    if (saving) return;
    const errors = validateCustomCommand(title, command);
    setTitleError(errors.title);
    setCommandError(errors.command);
    if (errors.title || errors.command) return;

    setSaving(true);
    try {
      await onSubmit({ title: title.trim(), command: command.trim() });
      pop();
    } catch (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Could not save custom command",
        message: messageOf(error),
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Form
      navigationTitle={navigationTitle}
      actions={
        <ActionPanel>
          <Action.SubmitForm title={submitTitle} icon={Icon.Check} onSubmit={submit} />
        </ActionPanel>
      }
    >
      <Form.TextField
        id="title"
        title="Title"
        placeholder="Open in VS Code"
        value={title}
        error={titleError}
        onChange={(value) => {
          setTitle(value);
          if (titleError) setTitleError(undefined);
        }}
        autoFocus
      />
      <Form.TextField
        id="command"
        title="Command"
        placeholder="code {path}"
        value={command}
        error={commandError}
        onChange={(value) => {
          setCommand(value);
          if (commandError) setCommandError(undefined);
        }}
      />
      <Form.Description
        title="Placeholders"
        text="{path}, {name}, {dir}, {line}, {column}, and {location} are shell-quoted before the command runs. {line} and {column} locate a contents search hit (?text) and are empty for other rows. {location} is the path, or path:line:column for a hit, so `code -g {location}` opens at the match. FINDER_SEARCH_PATH, FINDER_SEARCH_NAME, FINDER_SEARCH_DIR, FINDER_SEARCH_LINE, and FINDER_SEARCH_COLUMN are also set. The command runs in the item's folder through your login shell."
      />
    </Form>
  );
}
