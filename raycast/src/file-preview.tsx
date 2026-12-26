import { Color, List } from "@raycast/api";
import { useEffect, useState } from "react";

import { displayPath, formatBytes } from "./lib/files";
import { fileInfoFromRow, formatSize, formatTimestamp, readFileInfo, type FileInfo } from "./lib/file-info";
import {
  PREVIEW_MAX_BYTES,
  PREVIEW_MAX_LINES,
  readFilePreview,
  readHitContext,
  type FilePreviewResult,
} from "./lib/preview";
import type { Row } from "./use-listing";

/**
 * Raycast draws the metadata table below the markdown, so any markdown pushes the table down. Only content that
 * needs the space (a text or image preview) goes there; every status note moves into the table as a "Preview" row.
 */
function previewMarkdown(result: FilePreviewResult | null): string | undefined {
  switch (result?.kind) {
    case "image":
      return result.markdown;
    case "text":
      return result.markdown;
    default:
      return undefined;
  }
}

function previewNote(row: Row, result: FilePreviewResult | null): string | null {
  if (row.isBroken) return "Broken symlink, its target does not exist";
  switch (result?.kind) {
    case "text":
      return result.truncated
        ? `Truncated to the first ${formatBytes(PREVIEW_MAX_BYTES)} or ${PREVIEW_MAX_LINES} lines`
        : null;
    case "empty":
      return "Empty file";
    case "binary":
      return "No text preview, press Space for Quick Look";
    case "error":
      return `Could not preview: ${result.message}`;
    default:
      return null;
  }
}

function previewMetadata(row: Row, result: FilePreviewResult | null, info: FileInfo) {
  const { Label, TagList } = List.Item.Detail.Metadata;
  const lineInfo = row.line !== null;
  const created = formatTimestamp(info.createdAt);
  const modified = formatTimestamp(info.modifiedAt);
  const note = previewNote(row, result);
  return (
    <List.Item.Detail.Metadata>
      <Label title="General Information" />
      <Label title="Name" text={info.name} />
      <Label title="Type" text={info.type} />
      {info.sizeBytes !== null && <Label title="Size" text={formatSize(info.sizeBytes)} />}
      {!row.isDirectory && <Label title="Extension" text={info.extension} />}
      <Label title="MIME Type" text={info.mimeType} />
      {lineInfo && <Label title="Line" text={String(row.line)} />}
      {lineInfo && row.column !== null && <Label title="Column" text={String(row.column)} />}
      {result?.kind === "image" && result.dimensions !== null && (
        <TagList title="Dimensions">
          <TagList.Item text={`${result.dimensions.width} × ${result.dimensions.height}`} color={Color.Blue} />
        </TagList>
      )}
      {note !== null && <Label title="Preview" text={note} />}

      <Label title="Location" />
      <Label title="Path" text={displayPath(info.path)} />
      {info.linkTarget !== null && <Label title="Link Target" text={info.linkTarget} />}
      {info.linkTarget === null && row.isBroken && <Label title="Link Target" text={row.linkTarget ?? "Unknown"} />}

      {(created !== null || modified !== null) && (
        <>
          <Label title="Timestamps" />
          {created !== null && <Label title="Created" text={created} />}
          {modified !== null && <Label title="Modified" text={modified} />}
        </>
      )}

      {(info.modeOctal !== null || info.owner !== null || info.group !== null) && (
        <>
          <Label title="Permissions" />
          {info.modeOctal !== null && (
            <TagList title="Mode">
              <TagList.Item
                text={`${info.modeOctal} (${info.permissions ?? ""})`}
                color={info.permissions?.includes("w") ? Color.Green : Color.Yellow}
              />
            </TagList>
          )}
          {info.owner !== null && (
            <Label title="Owner" text={info.owner === "root" ? { value: info.owner, color: Color.Red } : info.owner} />
          )}
          {info.group !== null && <Label title="Group" text={info.group} />}
        </>
      )}
    </List.Item.Detail.Metadata>
  );
}

export function FilePreview(props: { row: Row; active: boolean }) {
  const { row, active } = props;
  const [preview, setPreview] = useState<FilePreviewResult | null>(null);
  const [info, setInfo] = useState<FileInfo | null>(null);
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

  useEffect(() => {
    if (!active) {
      setInfo(null);
      return;
    }
    let cancelled = false;
    setInfo(null);
    void readFileInfo(row).then((result) => {
      if (cancelled) return;
      setInfo(result);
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
  const currentInfo = info !== null && info.path === row.path ? info : fileInfoFromRow(row);

  return (
    <List.Item.Detail
      isLoading={loading}
      markdown={previewMarkdown(result)}
      metadata={previewMetadata(row, result, currentInfo)}
    />
  );
}
