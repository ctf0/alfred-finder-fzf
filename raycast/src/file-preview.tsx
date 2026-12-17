import { List } from "@raycast/api";
import path from "node:path";
import { useEffect, useState } from "react";

import { formatBytes } from "./lib/files";
import {
  PREVIEW_MAX_BYTES,
  PREVIEW_MAX_LINES,
  readFilePreview,
  readHitContext,
  type FilePreviewResult,
} from "./lib/preview";
import type { Row } from "./use-listing";

function kindLabel(row: Row): string {
  if (row.isBroken) return "Broken symlink";
  if (row.isDirectory) return row.isParent ? "Parent folder" : "Folder";
  const extension = path.extname(row.name).replace(/^\./, "").toUpperCase();
  return extension ? `${extension} file` : "File";
}

function previewMarkdown(row: Row, result: FilePreviewResult | null): string {
  if (row.isBroken) return "_Broken symlink. Its target does not exist._";
  if (!result) return "";
  switch (result.kind) {
    case "folder":
      return row.isParent ? "_Parent folder_" : "_Folder_";
    case "image":
      return result.markdown;
    case "text":
      return result.truncated
        ? `_Preview truncated to the first ${formatBytes(PREVIEW_MAX_BYTES)} or ${PREVIEW_MAX_LINES} lines._\n\n${result.markdown}`
        : result.markdown;
    case "empty":
      return "_Empty file_";
    case "binary":
      return "_No text preview for this file. Press Space for Quick Look._";
    case "error":
      return `**Could not preview this file**\n\n${result.message}`;
  }
}

function previewMetadata(row: Row, result: FilePreviewResult | null) {
  return (
    <List.Item.Detail.Metadata>
      <List.Item.Detail.Metadata.Label title="Path" text={row.path} />
      <List.Item.Detail.Metadata.Label title="Kind" text={kindLabel(row)} />
      {row.line !== null && <List.Item.Detail.Metadata.Label title="Line" text={String(row.line)} />}
      {row.size !== null && <List.Item.Detail.Metadata.Label title="Size" text={formatBytes(row.size)} />}
      {result?.kind === "text" && result.truncated && (
        <List.Item.Detail.Metadata.Label title="Preview" text="Truncated" />
      )}
    </List.Item.Detail.Metadata>
  );
}

export function FilePreview(props: { row: Row; active: boolean }) {
  const { row, active } = props;
  const [preview, setPreview] = useState<FilePreviewResult | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    if (!active || row.isDirectory || row.isBroken) {
      setIsLoading(false);
      return;
    }
    let cancelled = false;
    setIsLoading(true);
    const { matchStart, matchEnd } = row;
    const match = matchStart !== null && matchEnd !== null ? { start: matchStart, end: matchEnd } : null;
    const hit = row.lineText === null ? null : { lineText: row.lineText, match };
    const reading = row.line === null ? readFilePreview(row.path) : readHitContext(row.path, row.line, { hit });
    void reading.then((result) => {
      if (cancelled) return;
      setPreview(result);
      setIsLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [active, row]);

  if (!active) {
    return <List.Item.Detail markdown="" />;
  }

  const result: FilePreviewResult | null = row.isDirectory ? { kind: "folder" } : row.isBroken ? null : preview;
  const loading = row.isDirectory || row.isBroken ? false : isLoading || preview === null;

  return (
    <List.Item.Detail
      isLoading={loading}
      markdown={previewMarkdown(row, result)}
      metadata={previewMetadata(row, result)}
    />
  );
}
