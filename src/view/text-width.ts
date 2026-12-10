/**
 * Terminal columns (the surface route's measure, moved here from tui/index.tsx): how
 * many cells a string takes in the terminal. The route clips its list rows by it, and
 * the surface model wraps the inspector's lines by it — one definition, so a row the
 * route says fits and a line the model says fits are measured the same way.
 *
 * Code point ranges that take two terminal columns — East Asian Wide and Fullwidth:
 * Hangul, kana, the CJK ideographs and their extensions, the fullwidth forms, the
 * emoji. Everything else a surface row draws is one column, the ambiguous-width ones
 * included (`—` `·` `›`): one cell each under each of the renderer's width methods.
 * The renderer's own `stringWidth` is not exported from `@opentui/core`, so this is
 * the route's measure of what it draws.
 */
const WIDE_COLUMNS: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf],
  [0xa960, 0xa97f], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f],
  [0xff00, 0xff60], [0xffe0, 0xffe6], [0x1f300, 0x1f64f], [0x1f900, 0x1f9ff], [0x20000, 0x3fffd],
]
/** Combining marks: drawn on the cell before them, so no column of their own. */
const ZERO_COLUMNS: readonly (readonly [number, number])[] = [[0x0300, 0x036f], [0x1ab0, 0x1aff], [0x1dc0, 0x1dff], [0x20d0, 0x20f0], [0xfe00, 0xfe0f], [0xfe20, 0xfe2f]]

const within = (ranges: readonly (readonly [number, number])[], point: number): boolean => ranges.some(([lo, hi]) => point >= lo && point <= hi)

/** The terminal columns one character takes. */
function columnsOf(char: string): number {
  const point = char.codePointAt(0)!
  return within(WIDE_COLUMNS, point) ? 2 : within(ZERO_COLUMNS, point) ? 0 : 1
}

/** The columns a string takes in the terminal, by code point. */
export function columnWidthOf(text: string): number {
  let width = 0
  for (const char of text) width += columnsOf(char)
  return width
}

/**
 * `text` cut to `width` terminal columns — a wide character that would straddle the edge is
 * left out. A row is clipped by this and not by a sized text node: sized, a node wraps by
 * words and hides what does not fit of a word. Clipped by the same count that measures it,
 * what a row keeps beyond the cut is exactly what the surface route's footer counts.
 */
export function clipColumns(text: string, width: number): string {
  let clipped = ""
  let used = 0
  for (const char of text) {
    const columns = columnsOf(char)
    if (used + columns > width) break
    clipped += char
    used += columns
  }
  return clipped
}

/** `text` at exactly `width` columns: whole, or cut at the edge (the caller decides where the cut falls). */
export function padColumns(text: string, width: number): string {
  const used = columnWidthOf(text)
  return used >= width ? clipColumns(text, width) : text + " ".repeat(width - used)
}

/**
 * `text` fitted to exactly `width` columns: whole, or cut with an ellipsis — at the end, or
 * (`keepTail`) keeping the last columns too, so a path keeps the segment that tells
 * `/api/item-a` from `/api/item-b` while its head is cut.
 */
export function fitColumns(text: string, width: number, keepTail = false): string {
  if (columnWidthOf(text) <= width) return padColumns(text, width)
  if (!keepTail) return padColumns(clipColumns(text, width - 1) + "…", width)
  const head = Math.floor((width - 1) / 2)
  let tail = ""
  let used = 0
  for (const char of [...text].reverse()) {
    const columns = columnsOf(char)
    if (columns === 0 || used + columns > width - 1 - head) break
    tail = char + tail
    used += columns
  }
  return padColumns(clipColumns(text, head) + "…" + tail, width)
}
