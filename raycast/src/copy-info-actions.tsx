import { Action, ActionPanel, Icon } from "@raycast/api";
import { useEffect, useState } from "react";

import { fileInfoFields, fileInfoFromRow, formatFileInfoText, readFileInfo, type FileInfo } from "./lib/file-info";
import type { Row } from "./use-listing";

const FIELD_ICONS: Record<string, Icon> = {
  Name: Icon.Text,
  Type: Icon.Tag,
  Size: Icon.HardDrive,
  Extension: Icon.Document,
  "MIME Type": Icon.Code,
  Path: Icon.Folder,
  "Link Target": Icon.Link,
  Created: Icon.Calendar,
  Modified: Icon.Clock,
  Accessed: Icon.Eye,
  Mode: Icon.Lock,
  Owner: Icon.Person,
  Group: Icon.TwoPeople,
};

/**
 * One submenu instead of a dozen actions: "Copy All" first, then one entry per fact. The submenu is searchable,
 * so typing "mod" narrows it to the Modified date.
 */
export function CopyInfoActions(props: { row: Row }) {
  const { row } = props;
  const [info, setInfo] = useState<FileInfo | null>(null);

  useEffect(() => {
    let cancelled = false;
    setInfo(null);
    void readFileInfo(row).then((result) => {
      if (!cancelled) setInfo(result);
    });
    return () => {
      cancelled = true;
    };
  }, [row]);

  const fields = fileInfoFields(info ?? fileInfoFromRow(row), row.isDirectory);

  return (
    <ActionPanel.Submenu title="Copy File Info" icon={Icon.Info}>
      <Action.CopyToClipboard title="Copy All" icon={Icon.BulletPoints} content={formatFileInfoText(fields)} />
      {fields.map((field) => (
        <Action.CopyToClipboard
          key={field.title}
          title={`${field.title}: ${field.value}`}
          icon={FIELD_ICONS[field.title]}
          content={field.value}
        />
      ))}
    </ActionPanel.Submenu>
  );
}
