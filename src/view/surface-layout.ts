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
 * - Cards are grouped: a functionality sits level with its first endpoint, its other
 *   endpoints follow at the pitch, and the next functionality starts one pitch after the
 *   group's last card (one without endpoints is a group of one). No functionality's lane
 *   then passes another functionality's card, however large the page.
 * - The title keeps the family's 4-wide marker column (`!!! x` · `!   x`, as the query
 *   tool prints it) in `markerColor` — the surface's own, never the graph's
 *   `markerBucket`, whose buckets mean something else — so titles line up under each
 *   other whatever their marker.
 * - Every interior cell of a card carries its ref — a card is one click target, the
 *   IDE's rule; border and arrow cells carry none.
 * - The selected card has the selected border and a bold title; an out-of-scope card is
 *   muted in every text colour, and still shows the selection: the analyst must see
 *   both where the cursor is and that the node is out of scope.
 * - A `calls` arrow leaves the functionality on its middle row: straight into its first
 *   endpoint; for each further one it turns down the one gutter lane, beside the
 *   functionality column, and enters the endpoint on its middle row. The calling
 *   functionality is the nearest functionality card before the endpoint, the order
 *   `cardsForPage` emits. Every arrow of a page is drawn — `undrawnArrows` is always 0 and
 *   stays for the route's footer. Arrows are drawn after the cards and never overwrite a
 *   card cell.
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
  /**
   * The calls arrows not drawn. Always 0: the cards are grouped under their functionality,
   * so every arrow has its lane. It stays because the route prints it when it is non-zero.
   */
  undrawnArrows: number;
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
/** The chip of an endpoint that requires auth, after its param chips: what the analyst must bring before the request is answered. */
const AUTH_CHIP = "[auth]";

/**
 * An endpoint card's first line — its chips: the params (`sort (query)` — `no params` is
 * said, never left blank), then `[auth]` when the endpoint requires auth.
 */
const endpointChips = (endpoint: SurfacePagePayload["functionalities"][number]["endpoints"][number]): string => {
  const params = endpoint.params.length > 0 ? endpoint.params.map((param) => `${param.name} (${param.location})`).join(", ") : NO_PARAMS;
  return endpoint.requiresAuth ? `${params} · ${AUTH_CHIP}` : params;
};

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
        lines: [endpointChips(endpoint), endpoint.roles],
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

// --- calls arrows: ide-layout's 4-bit stroke algebra, which is private there ---

/** The arms a stroke has through one gutter cell. */
const U = 1;
const D = 2;
const L = 4;
const R = 8;

/**
 * Arm mask → glyph, for the strokes a group draws — the sharp box-drawing set `ide-layout`
 * draws edges with: the turn out of a functionality under its straight arrow, the lane, the
 * branch into an endpoint, the last turn, and the run.
 */
const STROKES: Record<number, string> = {
  [U | D]: UNICODE_GLYPHS.v,
  [L | R]: UNICODE_GLYPHS.h,
  [L | D]: "┐",
  [U | R]: "└",
  [U | D | R]: "├",
  [L | R | D]: "┬",
};

/** The one gutter lane, beside the functionality column (the IDE's first), and the column an arrowhead lands in. */
const LANE_X = SURFACE_CARD_W;
const ARROW_X = SURFACE_CARD_W + SURFACE_GUTTER_W - 1;
/** Both columns' width — the stride of a gutter cell's key, `row * DRAWN_W + col`. */
const DRAWN_W = SURFACE_CARD_W * 2 + SURFACE_GUTTER_W;

/** A card group: a functionality and the endpoints after it, one slot at the pitch each. */
interface Group {
  /** the slot the group starts at — its functionality's, which is also its first endpoint's */
  start: number;
  /** absent for endpoints that come before any functionality: they get no arrow */
  owner?: Placed;
  endpoints: Placed[];
}

/**
 * The cards in input order, grouped: a functionality starts a group level with its first
 * endpoint, the endpoints after it follow at the pitch, and the next group starts one pitch
 * after the group's last card. A functionality without endpoints is a group of one.
 */
function groupCards(cards: SurfaceCardInput[]): Group[] {
  const groups: Group[] = [];
  for (const card of cards) {
    const current = groups[groups.length - 1];
    if (card.column === 0 || current === undefined) {
      const start = current === undefined ? 0 : current.start + Math.max(1, current.endpoints.length);
      groups.push({ start, endpoints: [], ...(card.column === 0 ? { owner: { card, x: 0, y: start * SURFACE_V_PITCH } } : {}) });
    }
    if (card.column === 1) {
      const group = groups[groups.length - 1]!;
      group.endpoints.push({ card, x: SURFACE_CARD_W + SURFACE_GUTTER_W, y: (group.start + group.endpoints.length) * SURFACE_V_PITCH });
    }
  }
  return groups;
}

/**
 * A group's strokes: its first endpoint is level with the functionality and gets the straight
 * arrow; each further one is entered on its own middle row from the lane that leaves the
 * functionality's middle row. One lane serves every group — no group's rows overlap another's.
 */
function strokesOf(mid: number, rows: readonly number[]): Map<number, number> {
  const strokes = new Map<number, number>();
  const add = (row: number, col: number, arms: number): void => {
    const key = row * DRAWN_W + col;
    strokes.set(key, (strokes.get(key) ?? 0) | arms);
  };
  for (const row of rows) {
    if (row === mid) {
      for (let col = LANE_X; col < ARROW_X; col++) add(mid, col, L | R);
      continue;
    }
    add(mid, LANE_X, L | D);
    for (let r = mid + 1; r < row; r++) add(r, LANE_X, U | D);
    add(row, LANE_X, U | R);
    for (let col = LANE_X + 1; col < ARROW_X; col++) add(row, col, L | R);
  }
  return strokes;
}

export function surfaceLayout(input: SurfaceLayoutInput): SurfaceCanvas {
  const wide = input.width >= SURFACE_WIDE_MIN;
  const drawn = wide ? input.cards : input.cards.filter((card) => card.column === 0);
  const undrawn = input.cards.length - drawn.length;
  if (drawn.length === 0) return { rows: [], width: 0, height: 0, undrawn, undrawnArrows: 0 };

  const width = Math.max(input.width, wide ? 2 * SURFACE_CARD_W + SURFACE_GUTTER_W : SURFACE_CARD_W);
  const groups = groupCards(drawn);
  const placed = groups.flatMap((group) => [...(group.owner === undefined ? [] : [group.owner]), ...group.endpoints]);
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

  // the arrows after the cards: each group's first endpoint straight from its functionality, its others down the lane
  const strokes = new Map<number, number>();
  const heads = new Set<number>();
  if (wide) {
    for (const { owner, endpoints } of groups) {
      if (owner === undefined) continue;
      const rows = endpoints.map((p) => p.y + CARD_MID_ROW);
      for (const [key, arms] of strokesOf(owner.y + CARD_MID_ROW, rows)) strokes.set(key, (strokes.get(key) ?? 0) | arms);
      for (const row of rows) heads.add(row);
    }
  }
  for (const [key, arms] of strokes) {
    const row = Math.floor(key / DRAWN_W);
    const col = key % DRAWN_W;
    if (cells[row][col] !== undefined) continue; // never over a card cell
    cells[row][col] = { char: STROKES[arms] ?? "·", fg: IDE_THEME.edgeCallee, bg: IDE_THEME.background };
  }
  // the arrowheads after every stroke, each on its endpoint's middle row
  for (const row of heads) {
    if (cells[row][ARROW_X] !== undefined) continue;
    cells[row][ARROW_X] = { char: UNICODE_GLYPHS.arrowR, fg: IDE_THEME.edgeCallee, bg: IDE_THEME.background };
  }

  return { rows: toSegments(cells, width), width, height, undrawn, undrawnArrows: 0 };
}
