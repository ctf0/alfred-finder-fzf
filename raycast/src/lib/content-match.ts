export interface MatchSpan {
  /** 0-based character offset of the first character in the line. */
  start: number;
  /** 0-based character offset just past the last character. */
  end: number;
}

const WORD_CHAR = /[\p{L}\p{M}\p{N}_]/u;

/** True when the code point starting at `index` is a letter, mark, digit, or `_`. */
function wordCharAt(text: string, index: number): boolean {
  const codePoint = text.codePointAt(index);
  return codePoint !== undefined && WORD_CHAR.test(String.fromCodePoint(codePoint));
}

/** Width in UTF-16 units of the word character that ends at `index`, or 0 when there is none. */
function wordCharWidthBefore(text: string, index: number): number {
  if (index <= 0) return 0;
  const low = text.charCodeAt(index - 1);
  const high = index >= 2 ? text.charCodeAt(index - 2) : 0;
  const width = low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? 2 : 1;
  return wordCharAt(text, index - width) ? width : 0;
}

/** Expands a span to its surrounding word (letters, marks, digits, `_`), one code point at a time. */
export function expandWordSpan(lineText: string, span: MatchSpan): MatchSpan | null {
  if (span.end <= span.start || span.start < 0 || span.end > lineText.length) return null;
  let { start, end } = span;
  const startsWord = wordCharAt(lineText, start);
  const endsWord = wordCharWidthBefore(lineText, end) > 0;
  if (!startsWord && !endsWord) return { start, end };
  if (startsWord) {
    for (let width = wordCharWidthBefore(lineText, start); width > 0; width = wordCharWidthBefore(lineText, start)) {
      start -= width;
    }
  }
  if (endsWord) {
    while (end < lineText.length && wordCharAt(lineText, end)) {
      end += (lineText.codePointAt(end) ?? 0) > 0xffff ? 2 : 1;
    }
  }
  return { start, end };
}
