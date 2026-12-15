import { usesExactMatch, type ParsedQuery, type SearchMode } from "./query";

export interface FilterableRow {
  name: string;
  relativePath: string;
  isParent?: boolean;
}

function isSubsequence(text: string, query: string): boolean {
  let index = 0;
  for (let position = 0; position < text.length && index < query.length; position += 1) {
    if (text[position] === query[index]) index += 1;
  }
  return index === query.length;
}

/** Matches like fzf's default smart-case: lowercase queries ignore case, uppercase queries do not. */
export function matchesText(text: string, query: string, exact: boolean): boolean {
  if (query === "") return true;
  const caseSensitive = query !== query.toLowerCase();
  const haystack = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  if (exact) return haystack.includes(needle);
  return isSubsequence(haystack, needle);
}

/** Filters the rows already loaded for the current folder. Keeps browse order. */
export function filterRows<T extends FilterableRow>(rows: T[], parsed: ParsedQuery, mode: SearchMode): T[] {
  if (parsed.text === "") return rows;
  const exact = usesExactMatch(mode, parsed.invert);
  return rows.filter((row) => {
    if (row.isParent) return false;
    const text = row.relativePath || row.name;
    return matchesText(text, parsed.text, exact);
  });
}
