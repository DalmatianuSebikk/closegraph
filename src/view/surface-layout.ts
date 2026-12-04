/**
 * Surface card layout (design §7.9, the wide layout): the PURE composer that draws an
 * open page as composite cards — the functionality column, the endpoint column beside
 * it, a `calls` arrow across the gutter into every endpoint card, and the wires as a
 * `wired to › …` line on the functionality card (design §6.4 / §11.1: drawn wires are
 * deferred, and as the wires stay data in the model, this module is the one place that
 * decides). No OpenTUI import: the cells are the IDE's (`Cell`, `toSegments`, theme and
 * geometry) and the route only maps `rows` onto its segment rows.
 *
 * Rulings pinned here:
 * - Geometry is the IDE's: 35×5 cards at a vertical pitch of 7, a 6-wide gutter. A card
 *   is border / title / two detail lines / border, one pad column each side of a 31-wide
 *   content block; a line cut by that width ends with `…` — the inspector has the whole
 *   of it.
 * - The title keeps the family's 4-wide marker column (`!!! x` · `!   x`, as the query
 *   tool prints it) in `markerColor` — the surface's own, never the graph's
 *   `markerBucket`, whose buckets mean something else — so titles line up under each
 *   other whatever their marker.
 * - Every interior cell of a card carries its ref — a card is one click target, the
 *   IDE's rule; border and arrow cells carry none.
 * - The selected card has the selected border and a bold title; an out-of-scope card is
 *   muted in every text colour, and still shows the selection: the analyst must see
 *   both where the cursor is and that the node is out of scope.
 * - A `calls` arrow is straight: it crosses the gutter into an endpoint card on that
 *   card's middle row, and needs a functionality card on the canvas to come from. It
 *   says which column calls, not which card — with functionalities of different heights
 *   it sits level with whichever shares its row — and it never overwrites a card cell.
 * - Below `SURFACE_WIDE_MIN` only the functionality column fits: the endpoint cards are
 *   dropped and counted in `undrawn` — disclosed, never silently missing.
 */
import type { SurfaceMarker, SurfacePagePayload } from "../../rpc/index.js";
import { CARD_H, CARD_MID_ROW, CARD_W, GUTTER_W, V_PITCH, toSegments, type Cell, type IdeSegment } from "./ide-layout.js";
import { IDE_THEME, UNICODE_GLYPHS } from "./ide-theme.js";
import { markerColor } from "./surface-model.js";

export interface SurfaceCardInput {
  /** node ref (functionality ref or endpoint ref) */
  ref: string;
  /** card title line */
  title: string;
  /** exactly two detail lines ("" allowed) */
  lines: string[];
  marker: SurfaceMarker;
  /** out of scope */
  dim?: boolean;
  /** 0 = functionalities, 1 = endpoints */
  column: 0 | 1;
}

export interface SurfaceWire {
  from: string;
  to: string;
  toName: string;
}

export interface SurfaceLayoutInput {
  cards: SurfaceCardInput[];
  /** functionality → functionality, drawn as text on the from-card */
  wires: SurfaceWire[];
  selectedRef?: string;
  /** columns available for the canvas */
  width: number;
}

export interface SurfaceCanvas {
  /** one row of width-pinned segments per canvas row */
  rows: IdeSegment[][];
  /** the width every row is pinned to: the available width, never less than the cards drawn */
  width: number;
  /** the lowest card bottom */
  height: number;
  /** the endpoint cards a narrow canvas could not draw */
  undrawn: number;
}

export const SURFACE_CARD_W = CARD_W;
export const SURFACE_CARD_H = CARD_H;
export const SURFACE_GUTTER_W = GUTTER_W;
export const SURFACE_V_PITCH = V_PITCH;
/** The narrowest canvas that holds both columns: 78 is what an 80-column terminal leaves the route. */
export const SURFACE_WIDE_MIN = SURFACE_CARD_W * 2 + SURFACE_GUTTER_W + 2;

/** The content block between the two border columns and their pad columns: 35 − 4. */
const INNER_W = SURFACE_CARD_W - 4;
/** The marker column before a title — `!!!` and a space; the query tool's width. */
const MARKER_W = 4;
const NO_PARAMS = "no params";

/** Truncate with an ellipsis or pad to exactly `width` — ide-layout's `fit`, which is private there. */
function fit(text: string, width: number): string {
  return text.length > width ? text.slice(0, width - UNICODE_GLYPHS.ellipsis.length) + UNICODE_GLYPHS.ellipsis : text.padEnd(width);
}

/** A card's border colour — the IDE's kind colours by analogy: a functionality is the group (its Class), an endpoint the callable (its Function). */
const accentColor = (column: 0 | 1): string => (column === 0 ? IDE_THEME.purple : IDE_THEME.cyan);

const wiredLine = (names: readonly string[]): string => `wired to › ${names.join(", ")}`;

/**
 * The page payload as cards and wires, in the payload's order: a functionality card,
 * then the endpoint cards under it. A functionality's first line is why its access is
 * restricted when its claim says why, else its description, else nothing; its second is
 * its wires' line. An endpoint's lines are its param chips (`sort (query)` — `no params`
 * is said, never left blank) and the roles line as the rpc rendered it.
 */
export function cardsForPage(page: SurfacePagePayload): { cards: SurfaceCardInput[]; wires: SurfaceWire[] } {
  const cards: SurfaceCardInput[] = [];
  const wires: SurfaceWire[] = [];
  for (const fn of page.functionalities) {
    const names = fn.wiredTo.map((other) => other.name);
    cards.push({
      ref: fn.ref,
      title: fn.name,
      lines: [fn.intendedBecause || fn.description || "", names.length > 0 ? wiredLine(names) : ""],
      marker: fn.marker,
      dim: fn.outOfScope,
      column: 0,
    });
    for (const other of fn.wiredTo) wires.push({ from: fn.ref, to: other.ref, toName: other.name });
    for (const endpoint of fn.endpoints) {
      cards.push({
        ref: endpoint.ref,
        title: `${endpoint.method} ${endpoint.path}`,
        lines: [endpoint.params.length > 0 ? endpoint.params.map((param) => `${param.name} (${param.location})`).join(", ") : NO_PARAMS, endpoint.roles],
        marker: endpoint.marker,
        dim: endpoint.outOfScope,
        column: 1,
      });
    }
  }
  return { cards, wires };
}

interface Placed {
  card: SurfaceCardInput;
  x: number;
  y: number;
}

/**
 * Paint one card at (x, y): border, title row, two detail rows, border. `wired` is the
 * second detail line as the wires state it — the card's own line when no wire leaves it.
 */
function paintCard(cells: (Cell | undefined)[][], { card, x, y }: Placed, selected: boolean, wired: string): void {
  const dim = card.dim === true;
  const bg = IDE_THEME.background;
  const borderFg = selected ? IDE_THEME.selectedBorder : dim ? IDE_THEME.textMuted : accentColor(card.column);
  const border = (char: string): Cell => ({ char, fg: borderFg, bg });
  const interior = (char: string, fg: string, bold: boolean): Cell => (bold ? { char, fg, bg, ref: card.ref, bold: true } : { char, fg, bg, ref: card.ref });
  const right = x + SURFACE_CARD_W - 1;
  const bottom = y + SURFACE_CARD_H - 1;

  cells[y][x] = border(UNICODE_GLYPHS.tl);
  cells[y][right] = border(UNICODE_GLYPHS.tr);
  cells[bottom][x] = border(UNICODE_GLYPHS.bl);
  cells[bottom][right] = border(UNICODE_GLYPHS.br);
  for (let i = 1; i < SURFACE_CARD_W - 1; i++) {
    cells[y][x + i] = border(UNICODE_GLYPHS.h);
    cells[bottom][x + i] = border(UNICODE_GLYPHS.h);
  }

  const contents = [fit(`${card.marker.padEnd(MARKER_W)}${card.title}`, INNER_W), fit(card.lines[0] ?? "", INNER_W), fit(wired, INNER_W)];
  contents.forEach((content, r) => {
    const row = y + 1 + r;
    cells[row][x] = border(UNICODE_GLYPHS.v);
    cells[row][right] = border(UNICODE_GLYPHS.v);
    // a pad column, the content block, a pad column — 33 cells, every one the card's
    for (let j = 0; j < SURFACE_CARD_W - 2; j++) {
      const i = j - 1; // where in the content block this cell sits; the pads sit outside it
      const inMarker = r === 0 && !dim && i >= 0 && i < card.marker.length;
      const fg = inMarker ? markerColor(card.marker) : dim || r > 0 ? IDE_THEME.textMuted : IDE_THEME.text;
      cells[row][x + 1 + j] = interior(content[i] ?? " ", fg, r === 0 && selected && i >= MARKER_W);
    }
  });
}

export function surfaceLayout(input: SurfaceLayoutInput): SurfaceCanvas {
  const wide = input.width >= SURFACE_WIDE_MIN;
  const drawn = wide ? input.cards : input.cards.filter((card) => card.column === 0);
  const undrawn = input.cards.length - drawn.length;
  if (drawn.length === 0) return { rows: [], width: 0, height: 0, undrawn };

  const width = Math.max(input.width, wide ? 2 * SURFACE_CARD_W + SURFACE_GUTTER_W : SURFACE_CARD_W);
  // cards stack top-down at the pitch, in input order, each in its own column
  const next: [number, number] = [0, 0];
  const placed: Placed[] = drawn.map((card) => {
    const y = next[card.column] * SURFACE_V_PITCH;
    next[card.column]++;
    return { card, x: card.column * (SURFACE_CARD_W + SURFACE_GUTTER_W), y };
  });
  const height = Math.max(...placed.map((p) => p.y + SURFACE_CARD_H));
  const cells: (Cell | undefined)[][] = Array.from({ length: height }, () => Array<Cell | undefined>(width).fill(undefined));

  // the wires' lines by the card each is drawn on; a wire whose from-card is not on the canvas lands nowhere
  const wired = new Map<string, string[]>();
  for (const wire of input.wires) wired.set(wire.from, [...(wired.get(wire.from) ?? []), wire.toName]);
  const secondLine = (card: SurfaceCardInput): string => {
    const names = wired.get(card.ref);
    return names === undefined ? (card.lines[1] ?? "") : wiredLine(names);
  };
  for (const p of placed) paintCard(cells, p, p.card.ref === input.selectedRef, secondLine(p.card));

  // calls arrows, straight across the gutter into each endpoint card's middle row. The
  // first functionality card always sits at the top of its column: it is what they come from.
  const gutterX = SURFACE_CARD_W;
  const arrowX = SURFACE_CARD_W + SURFACE_GUTTER_W - 1;
  if (wide && placed.some((p) => p.card.column === 0)) {
    for (const p of placed) {
      if (p.card.column !== 1) continue;
      const row = p.y + CARD_MID_ROW;
      for (let col = gutterX; col <= arrowX; col++) {
        if (cells[row][col] !== undefined) continue; // never overwrites a card cell
        cells[row][col] = { char: col === arrowX ? UNICODE_GLYPHS.arrowR : UNICODE_GLYPHS.h, fg: IDE_THEME.edgeCallee, bg: IDE_THEME.background };
      }
    }
  }

  return { rows: toSegments(cells, width), width, height, undrawn };
}
