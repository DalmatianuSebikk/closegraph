/**
 * Surface workspace graph layout: the PURE composer of the Graph panel's neighbourhood grid —
 * the focused node (the root) in the middle, the nodes with a recorded edge INTO it on the
 * left, the nodes it has a recorded edge TO on the right, one connector trunk per side and an
 * arrow beside every target. Same input ⇒ same canvas. No OpenTUI import: the model
 * (surface-workspace-model.ts) composes each box's three lines and turns the canvas into
 * rows, and the route only maps those rows onto the screen.
 *
 * Rulings pinned here (modelled on ego-layout.ts, the IDE's three-column canvas, and on
 * surface-layout.ts's one-lane arrows):
 * - Boxes are 5 rows (border / title / relation / status / border) at a vertical pitch of 6.
 *   The box width is adaptive — `clamp(16, (width − gutters) / columns, 36)` — and an empty
 *   side is not drawn, so a root with one side gets wider boxes in the same panel. A grid
 *   that cannot fit its columns at the minimum width is not drawn at all (`undefined`): the
 *   model draws the list form there, never a squeezed grid.
 * - The root is vertically centred against the taller side (ego-layout's rule).
 * - Each side has ONE trunk in its gutter (surface-layout's lane): every neighbour's row turns
 *   into the trunk and the root's row meets it. No edge is dropped for want of a lane, however
 *   many neighbours a page holds; which edge is which is said on each neighbour's own row
 *   (its relation line), so a merged trunk loses nothing that was readable.
 * - A line that meets a box border joins it (`┤`); the arrow `▶` sits in the gutter cell
 *   beside the target, so a target's border stays whole.
 * - Every box has single-line borders, the selection included: neighbours and selection share
 *   one glyph set, and the selection is marked three ways that do not depend on colour alone —
 *   its tone on every cell, a `●` before its title, and bold text in the route. An out-of-scope
 *   node is muted in every cell, the selection included; the marker run keeps its own tone
 *   (`markerColor`'s three colours).
 * - Every cell is one terminal column (text-width.ts): a line is fitted by column count, and
 *   a long title keeps its head AND its tail (`GET /…tem-a`), because the tail is what tells
 *   two endpoints of one route family apart. Never half a wide character.
 */
import { STROKE_ARMS, strokeGlyphs } from "./ide-layout.js";
import { UNICODE_GLYPHS } from "./ide-theme.js";
import { columnWidthOf, fitColumns } from "./text-width.js";

/** A cell's colour class; the route maps each to the palette (one place, for every panel). */
export type GraphTone = "border" | "accent" | "selected" | "muted" | "text" | "m3" | "m2" | "m1" | "edge";

export interface SurfaceGraphNode {
  /** the node's stable ref — a click on the box selects it */
  ref: string;
  /** the kind word: Page, Functionality, Endpoint, Param, Cookie, Role */
  badge: string;
  /** the title: the node's name, or an endpoint's `METHOD /path` */
  title: string;
  /** a neighbour: its recorded relation to the root (`calls · observed`); the root: its summary line */
  relation: string;
  /** the status line: `~ 3 tips · in scope` */
  status: string;
  marker?: string;
  /** out of scope */
  dim?: boolean;
}

export interface SurfaceGraphInput {
  root: SurfaceGraphNode;
  /** nodes with a recorded edge into the root, in the model's order (drawn top-down) */
  incoming: SurfaceGraphNode[];
  /** nodes the root has a recorded edge to, in the model's order (drawn top-down) */
  outgoing: SurfaceGraphNode[];
  /** the selection — its box wears the selection tone and a `●` before its title */
  selectedRef?: string;
  /** columns available inside the Graph panel */
  width: number;
}

export interface SurfaceGraphBox {
  ref: string;
  x: number;
  y: number;
  w: number;
  /** the canvas row of the box's relation row — where its lines leave and enter, and its sort key */
  anchor: number;
  root: boolean;
  selected: boolean;
  dim: boolean;
}

export interface SurfaceGraphSegment {
  /** a run of same-styled cells: its column width is the width of its text (a wide character is one cell's text) */
  text: string;
  tone?: GraphTone;
  /** set on a box's interior cells — the box's click target */
  ref?: string;
}

export interface SurfaceGraphCanvas {
  /** one row of segments per canvas row; a row's segments concatenate to exactly `width` */
  rows: SurfaceGraphSegment[][];
  /** every box, in reading order (by anchor row, then by column) */
  boxes: SurfaceGraphBox[];
  /** the drawn width — never more than the panel's, and never less than the boxes drawn */
  width: number;
  height: number;
}

/** the narrowest box that holds `!!! x` and a clipped title */
export const GRAPH_BOX_MIN = 16;
/** the widest box: past it a panel's spare columns stay blank */
export const GRAPH_BOX_MAX = 36;
export const GRAPH_BOX_H = 5;
/** a connector lane, a run, an arrow */
export const GRAPH_GUTTER = 4;
const MID_ROW = 2;
const PITCH = GRAPH_BOX_H + 1;

interface GraphCell {
  /** one terminal column of text (a combining mark rides the column before it) */
  text: string;
  tone: GraphTone;
  ref?: string;
  /** the second column of a wide character: drawn by the column before it, never a segment of its own */
  skip?: boolean;
}

const { U, D, L, R } = STROKE_ARMS;
/** Arm mask → glyph: ide-layout's table for the sharp box-drawing set — the same strokes the IDE's and the page's canvases draw with. */
const STROKES: Record<number, string> = strokeGlyphs(UNICODE_GLYPHS);
/** A vertical border a line leaves to the right. */
const JOINS: Record<string, string> = { "│": "┤" };

const markerTone = (marker: string | undefined): GraphTone | undefined =>
  marker === "!!!" ? "m3" : marker === "!!" ? "m2" : marker === "!" ? "m1" : undefined;

function paintBox(cells: (GraphCell | undefined)[][], node: SurfaceGraphNode, x: number, y: number, boxW: number, root: boolean, selected: boolean): void {
  const dim = node.dim === true;
  const borderTone: GraphTone = selected ? "selected" : dim ? "muted" : root ? "accent" : "border";
  const textTone: GraphTone = selected ? "selected" : dim ? "muted" : "text";
  const tone = markerTone(node.marker);
  const marker = tone === undefined ? "" : (node.marker ?? "");
  const right = x + boxW - 1;
  const bottom = y + GRAPH_BOX_H - 1;
  const border = (char: string, at: number, row: number): void => {
    cells[row]![at] = { text: char, tone: borderTone };
  };
  const line = (content: string, row: number, ...leads: { text: string; tone: GraphTone }[]): void => {
    border("│", x, row);
    let at = x + 1;
    const put = (text: string, cellTone: GraphTone): void => {
      for (const char of text) {
        const columns = columnWidthOf(char);
        if (columns === 0) {
          const before = cells[row]![at - 1];
          if (before !== undefined) before.text += char;
          continue;
        }
        cells[row]![at] = { text: char, tone: cellTone, ref: node.ref };
        if (columns > 1) cells[row]![at + 1] = { text: "", tone: cellTone, ref: node.ref, skip: true };
        at += columns;
      }
    };
    put(" ", textTone);
    for (const lead of leads) put(lead.text, lead.tone);
    put(content, textTone);
    put(" ", textTone);
    border("│", right, row);
  };
  // the content block between the border columns and their pad columns
  const contentW = boxW - 4;
  const leads: { text: string; tone: GraphTone }[] = [];
  if (selected) leads.push({ text: "● ", tone: textTone });
  if (tone !== undefined) leads.push({ text: `${marker} `, tone });
  border("┌", x, y);
  border("┐", right, y);
  border("└", x, bottom);
  border("┘", right, bottom);
  for (let i = 1; i < boxW - 1; i++) {
    border("─", x + i, y);
    border("─", x + i, bottom);
  }
  line(fitColumns(node.title, contentW - leads.reduce((sum, lead) => sum + lead.text.length, 0), true), y + 1, ...leads);
  line(fitColumns(root ? `${node.badge} · ${node.relation}` : `${node.relation} · ${node.badge}`, contentW, false), y + 2);
  line(fitColumns(node.status, contentW, false), y + 3);
}

/** The drawn width of a side of `count` boxes: one blank row between boxes, none after the last. */
const sideHeight = (count: number): number => (count === 0 ? 0 : count * PITCH - 1);

export function surfaceGraphLayout(input: SurfaceGraphInput): SurfaceGraphCanvas | undefined {
  const columns = 1 + (input.incoming.length > 0 ? 1 : 0) + (input.outgoing.length > 0 ? 1 : 0);
  const gutters = columns - 1;
  if (input.width < columns * GRAPH_BOX_MIN + gutters * GRAPH_GUTTER) return undefined;
  const boxW = Math.min(GRAPH_BOX_MAX, Math.max(GRAPH_BOX_MIN, Math.floor((input.width - gutters * GRAPH_GUTTER) / columns)));

  const hasLeft = input.incoming.length > 0;
  const hasRight = input.outgoing.length > 0;
  const rootX = hasLeft ? boxW + GRAPH_GUTTER : 0;
  const rightX = rootX + boxW + GRAPH_GUTTER;
  const width = columns * boxW + gutters * GRAPH_GUTTER;
  const tallest = Math.max(sideHeight(input.incoming.length), sideHeight(input.outgoing.length), GRAPH_BOX_H);
  const rootY = Math.min(Math.floor(tallest / 2), Math.max(0, tallest - GRAPH_BOX_H));
  const mid = rootY + MID_ROW;
  const height = Math.max(tallest, rootY + GRAPH_BOX_H);
  const cells: (GraphCell | undefined)[][] = Array.from({ length: height }, () => Array<GraphCell | undefined>(width).fill(undefined));

  const boxes: SurfaceGraphBox[] = [];
  const paint = (node: SurfaceGraphNode, x: number, y: number, root: boolean): void => {
    const selected = node.ref === input.selectedRef;
    paintBox(cells, node, x, y, boxW, root, selected);
    boxes.push({ ref: node.ref, x, y, w: boxW, anchor: y + MID_ROW, root, selected, dim: node.dim === true });
  };
  input.incoming.forEach((node, i) => paint(node, 0, i * PITCH, false));
  input.outgoing.forEach((node, i) => paint(node, rightX, i * PITCH, false));
  paint(input.root, rootX, rootY, true);

  // --- connectors: ide-layout's 4-bit stroke algebra and stroke table, both imported —
  // the same arms and the same glyphs the IDE's canvas draws its edges with ---
  const strokes = new Map<number, number>();
  const joins = new Set<number>();
  const arrows = new Set<number>();
  const add = (row: number, col: number, arms: number): void => {
    const key = row * width + col;
    strokes.set(key, (strokes.get(key) ?? 0) | arms);
  };
  /** `rows` above and below `mid`: the vertical run between each of them and the root's row, through the trunk at `col`. */
  const trunk = (rows: number[], col: number): void => {
    for (const row of rows) {
      if (row === mid) continue;
      add(row, col, row < mid ? D : U);
      for (let y = Math.min(row, mid) + 1; y < Math.max(row, mid); y++) add(y, col, U | D);
      add(mid, col, row < mid ? U : D);
    }
  };
  if (hasLeft) {
    // the trunk beside the arrow column: each line runs from its neighbour's border, then turns
    const lane = rootX - 2;
    const arrow = rootX - 1;
    const anchors = input.incoming.map((_, i) => i * PITCH + MID_ROW);
    trunk(anchors, lane);
    add(mid, lane, R);
    for (let col = lane + 1; col < arrow; col++) add(mid, col, L | R);
    arrows.add(mid * width + arrow);
    for (const row of anchors) {
      joins.add(row * width + (boxW - 1)); // the line leaves the neighbour's right border
      add(row, lane, R);
      for (let col = boxW; col < lane; col++) add(row, col, L | R);
    }
  }
  if (hasRight) {
    const lane = rootX + boxW;
    const arrow = rightX - 1;
    const anchors = input.outgoing.map((_, i) => i * PITCH + MID_ROW);
    joins.add(mid * width + (rootX + boxW - 1)); // the line leaves the root's right border
    add(mid, lane, L);
    trunk(anchors, lane);
    for (const row of anchors) {
      add(row, lane, R);
      for (let col = lane + 1; col < arrow; col++) add(row, col, L | R);
      arrows.add(row * width + arrow);
    }
  }
  for (const key of joins) {
    const cell = cells[Math.floor(key / width)]![key % width];
    if (cell !== undefined && cell.text in JOINS) cell.text = JOINS[cell.text] ?? cell.text;
  }
  for (const [key, arms] of strokes) {
    const row = Math.floor(key / width);
    const col = key % width;
    if (cells[row]![col] !== undefined) continue; // never over a box cell
    cells[row]![col] = { text: STROKES[arms] ?? UNICODE_GLYPHS.dot, tone: "edge" };
  }
  // the arrows after every stroke, each beside its target's border
  for (const key of arrows) {
    const row = Math.floor(key / width);
    const col = key % width;
    if (cells[row]![col] === undefined) cells[row]![col] = { text: "▶", tone: "edge" };
  }

  const rows = cells.map((row) => {
    const segments: SurfaceGraphSegment[] = [];
    for (const cell of row) {
      if (cell?.skip === true) continue;
      const last = segments[segments.length - 1];
      const text = cell?.text ?? " ";
      const tone = cell?.tone;
      const ref = cell?.ref;
      if (last !== undefined && last.tone === tone && last.ref === ref) last.text += text;
      else segments.push({ text, ...(tone === undefined ? {} : { tone }), ...(ref === undefined ? {} : { ref }) });
    }
    return segments;
  });
  boxes.sort((a, b) => a.anchor - b.anchor || a.x - b.x);
  return { rows, boxes, width, height };
}
