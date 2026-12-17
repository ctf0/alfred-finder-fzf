export function countLines(text: string): number {
  if (text === "") return 0;
  const newlines = text.split("\n").length - 1;
  return text.endsWith("\n") ? newlines : newlines + 1;
}

/** Middle-truncates long paths so the filename at the tail stays visible. */
export function middleTruncate(text: string, max = 64): string {
  if (max < 8 || text.length <= max) return text;
  const head = Math.floor((max - 1) * 0.35);
  const tail = max - 1 - head;
  return `${text.slice(0, head)}…${text.slice(-tail)}`;
}
