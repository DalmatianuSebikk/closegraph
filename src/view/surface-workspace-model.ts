/**
 * Terminal-independent surface workspace. All relationships come from stored edges;
 * presentation never writes to the store or asks an agent.
 *
 * Rows carry `segments` (tone per run of text) and `picks` (column ranges a click or
 * Enter resolves), so the component draws and hit-tests without recomputing layout.
 */
import type { SurfaceWorkspacePayload } from "../../rpc/index.js";
import type { StoredObservation, SurfaceEdge, SurfaceNode, VerdictRecord } from "../surface/types.js";
import type { Tip } from "../surface/tips.js";
import { markerFor } from "../surface/tips.js";
import { clipColumns, columnWidthOf, fitColumns } from "./text-width.js";
import { surfaceGraphLayout, type SurfaceGraphBox, type SurfaceGraphNode, type SurfaceGraphSegment } from "./surface-graph-layout.js";

export const SURFACE_TABS = ["Overview", "Graph", "Endpoints", "Tips", "Matrix", "Evidence", "Legend"] as const;
export type WorkspaceTab = typeof SURFACE_TABS[number];
export type WorkspacePanel = "tabs" | "tree" | "main" | "inspector";
export type TipFilter = typeof TIP_FILTERS[number];
export const TIP_FILTERS = ["all", "open", "tested", "untested", "inconclusive", "evidence", "name", "role-gap", "confirmed", "functionality", "endpoint"] as const;
export const ENDPOINT_SORTS = ["path", "method", "functionality", "scope", "marker", "tested", "tips"] as const;
export type EndpointSort = typeof ENDPOINT_SORTS[number];
export const MARKER_FILTERS = ["any", "!!!", "!!", "!", "none"] as const;
export const TESTING_FILTERS = ["any", "✓", "~", "○", "blank"] as const;
export interface WorkspaceFilters { marker: (typeof MARKER_FILTERS)[number]; testing: (typeof TESTING_FILTERS)[number]; method: string }
export type WorkspaceTone = "m3" | "m2" | "m1" | "muted" | "accent" | "selected" | "ok" | "denied" | "partial" | "unknown";
export interface WorkspaceSegment { text: string; tone?: WorkspaceTone }
export type WorkspaceAction = "graph-prev" | "graph-next" | "group" | "more" | "tips-of" | "evidence-of" | "evidence-all" | "cell" | "toggle";
export interface WorkspacePick {
  /** Column range [x0, x1) inside the row, in terminal columns. */
  x0: number; x1: number;
  ref?: string; action?: WorkspaceAction; node?: string;
  filter?: "functionality" | "endpoint"; role?: number;
}
export interface WorkspaceRow {
  id: string;
  /** Always the concatenation of `segments`. */
  text: string;
  segments?: WorkspaceSegment[];
  ref?: string;
  dim?: boolean;
  branch?: boolean;
  action?: WorkspaceAction;
  node?: string;
  role?: number;
  filter?: "functionality" | "endpoint";
  picks?: WorkspacePick[];
  /** A keyboard stop in the graph: the row holding a box's anchor line. */
  stop?: boolean;
}
export interface WorkspaceView { height: number; inspectorWidth: number; mainWidth: number; treeWidth: number; panels: WorkspacePanel[] }
export interface WorkspaceKey { name: string; sequence?: string; ctrl?: boolean; meta?: boolean; shift?: boolean }
export type HostAction = "ops" | "test" | "additions" | "quit" | "copy" | "copy-id" | "refresh" | "targets" | "filter" | "sort";
type Summary = SurfaceWorkspacePayload["endpoints"][number] | SurfaceWorkspacePayload["functionalities"][number];
type Position = { cursor: number; offset: number };
type Bookmark = {
  tab: WorkspaceTab; selection: string | undefined; query: string; focus: WorkspacePanel;
  graphFocus: string | undefined; graphPage: number; positions: Record<WorkspacePanel, Position>;
  expanded: Set<string>; tipFilter: TipFilter; filters: WorkspaceFilters; roleIndex: number;
  matrixLevel: "functionalities" | "endpoints";
  selectedFunctionality: string | undefined; selectedEndpoint: string | undefined;
  evidenceNode: string | undefined;
};
interface InspectorLine {
  text: string; ref?: string; tone?: WorkspaceTone; action?: WorkspaceAction; node?: string;
  /** Presentation only: coloured runs of the same text, and the margin wrapped rows continue at. */
  segments?: WorkspaceSegment[]; indent?: number;
}

const DEFAULT_VIEW: WorkspaceView = { height: 20, inspectorWidth: 40, mainWidth: 80, treeWidth: 30, panels: ["tabs", "tree", "main", "inspector"] };
/** Children a collapsed-by-default branch shows before `… +N more`; related-record lists in the inspector use the same cap. */
const TREE_CAP = 6;
const LIST_CAP = 12;
/** Recorded edges to one graph page. */
const GRAPH_PAGE = 16;
const MARKER_TONE: Record<string, WorkspaceTone | undefined> = { "!!!": "m3", "!!": "m2", "!": "m1" };
const CELL_TONE: Record<string, WorkspaceTone | undefined> = { ok: "ok", denied: "denied", "~": "partial", "?": "unknown" };
const CELL_MEANING: Record<string, string> = {
  ok: "reached", denied: "refused", "~": "observations disagree", "?": "never exercised — not an error, not a refusal",
};
const MARKER_MEANING: Record<string, string> = { "!!!": "role gap or confirmed — not a severity", "!!": "evidence-backed", "!": "name-based" };
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const clamp = (low: number, value: number, high: number) => Math.max(low, Math.min(value, high));
const tipRef = (tip: Tip) => `tip:${JSON.stringify([tip.onRef, tip.ruleId])}`;
const obsRef = (id: string) => `obs:${id}`;
const json = (value: unknown) => JSON.stringify(value, null, 2);
const markerTone = (marker: string) => MARKER_TONE[marker];
const tickOfTip = (tip: Tip) => tip.verdict ? (tip.verdict.outcome === "inconclusive" ? "~" : "✓") : "○";
const familyOf = (path: string) => path.split("/").filter(Boolean).slice(0, 2).join("/") || "/";
const emptyPositions = (): Record<WorkspacePanel, Position> => ({
  tabs: { cursor: 1, offset: 0 }, tree: { cursor: 0, offset: 0 }, main: { cursor: 0, offset: 0 }, inspector: { cursor: 0, offset: 0 },
});

export function workspaceTick(counts: { tips: number; tested: number; open: number }): string {
  if (!counts.tips) return "";
  if (!counts.tested) return "○";
  return counts.tested === counts.tips && counts.open === 0 ? "✓" : "~";
}

/** The panels a terminal of `width` columns shows; the focused panel is always one of them. */
export function workspacePanels(width: number, focus: WorkspacePanel): WorkspacePanel[] {
  if (width >= 150) return ["tree", "main", "inspector"];
  if (width >= 100) return focus === "tree" ? ["tree", "main"] : ["main", "inspector"];
  return [focus === "tabs" ? "main" : focus];
}

/** Strip terminal controls only at the rendering boundary; copy retains stored text. */
export function terminalText(text: string): string {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").replace(/\t/g, "    ");
}

function wrap(text: string, width: number): string[] {
  const limit = Math.max(2, width);
  const result: string[] = [];
  for (const line of terminalText(text).split("\n")) {
    let remaining = line.trimStart();
    if (!remaining) result.push("");
    while (remaining) {
      const part = clipColumns(remaining, limit);
      const lastSpace = part.lastIndexOf(" ");
      // Break at the last space that fits; only a word longer than the width is cut by columns.
      if (part.length !== remaining.length && lastSpace > 0) {
        result.push(part.slice(0, lastSpace));
        remaining = remaining.slice(lastSpace + 1).replace(/^ +/, "");
      } else {
        result.push(part);
        remaining = remaining.slice(part.length).replace(/^ +/, "");
      }
    }
  }
  return result;
}

/**
 * Wrap a line made of coloured segments. Text breaks the way `wrap` breaks it; the tone of the
 * segment a piece came from travels with it, so a label or value keeps its colour across rows.
 */
function wrapSegments(segments: WorkspaceSegment[], width: number, indent = 0): WorkspaceSegment[][] {
  const limit = Math.max(2, width);
  // A continuation indent never fills a row on its own.
  const pad = " ".repeat(Math.min(Math.max(0, indent), limit >> 1));
  const rows: WorkspaceSegment[][] = [];
  let row: WorkspaceSegment[] = [];
  let used = 0;
  let continued = false;
  const endRow = () => { rows.push(row); row = []; used = 0; continued = true; };
  for (const segment of segments) {
    const tone = segment.tone;
    terminalText(segment.text).split("\n").forEach((part, index) => {
      if (index) endRow();
      let remaining = part;
      while (remaining) {
        // Wrapped rows continue at the margin the line was set in from.
        if (!row.length && continued && pad) { row.push({ text: pad }); used = pad.length; }
        const head = clipColumns(remaining, limit - used);
        if (!head) {
          // Nothing fits what is left of this row (a wide character at the edge): end the row, or —
          // when it holds nothing but the indent — let one character through so the loop always advances.
          if (row.length > (continued && pad ? 1 : 0)) { rows.push(row); row = []; used = 0; continue; }
          const first = String.fromCodePoint(remaining.codePointAt(0)!);
          row.push({ text: first, ...(tone ? { tone } : {}) });
          used += columnWidthOf(first);
          remaining = remaining.slice(first.length);
          continue;
        }
        const lastSpace = head.lastIndexOf(" ");
        let piece = head;
        let cut = head.length;
        if (head.length !== remaining.length && lastSpace > 0) { piece = head.slice(0, lastSpace); cut = lastSpace; }
        if (piece.trim() || row.length) {
          row.push({ text: piece, ...(tone ? { tone } : {}) });
          used += columnWidthOf(piece);
        }
        remaining = remaining.slice(cut).replace(/^ +/, "");
      }
    });
  }
  if (row.length) rows.push(row);
  if (!rows.length) rows.push([]); // an empty line is a row of its own
  return rows;
}

/** One row under construction: text grows by terminal column; picks remember where a clickable run landed. */
class Line {
  text = "";
  readonly segments: WorkspaceSegment[] = [];
  readonly picks: WorkspacePick[] = [];
  get columns(): number { return columnWidthOf(this.text); }
  add(text: string, tone?: WorkspaceTone, pick?: Omit<WorkspacePick, "x0" | "x1">): void {
    if (!text) return;
    const x0 = this.columns;
    this.text += text;
    const last = this.segments[this.segments.length - 1];
    if (last && last.tone === tone) last.text += text;
    else this.segments.push(tone ? { text, tone } : { text });
    if (pick) this.picks.push({ x0, x1: this.columns, ...pick });
  }
}

const toneOfSegment = (tone: string | undefined): WorkspaceTone | undefined =>
  tone === "border" || tone === "edge" ? "muted" : (tone as WorkspaceTone | undefined);

export class SurfaceWorkspaceModel {
  data: SurfaceWorkspacePayload;
  tab: WorkspaceTab = "Graph";
  focus: WorkspacePanel = "main";
  selection: string | undefined;
  selectedFunctionality: string | undefined;
  selectedEndpoint: string | undefined;
  graphFocus: string | undefined;
  graphPage = 0;
  query = "";
  searching = false;
  showOutOfScope = false;
  tipFilter: TipFilter = "all";
  filters: WorkspaceFilters = { marker: "any", testing: "any", method: "" };
  endpointSort: EndpointSort = "path";
  sortDescending = false;
  groupFamilies = false;
  matrixLevel: "functionalities" | "endpoints" = "functionalities";
  roleIndex = 0;
  roleOffset = 0;
  /** Node whose observations the Evidence tab lists; undefined = every stored observation. */
  evidenceNode: string | undefined;
  positions = emptyPositions();
  expanded = new Set<string>();
  history: Bookmark[] = [];
  readonly legend = [
    "!!! role gap or confirmed finding — not a severity score",
    "!! evidence-backed tip · ! name-based tip",
    "✓ every tip tested with an answer — not secure",
    "~ some tips tested or inconclusive/open · ○ tips, none tested · blank no tips",
    "Matrix: ok reached · denied refused · ~ observations disagree · ? never exercised",
    "— nothing recorded · dim / [OOS] out of scope (independent of markers)",
    "… +N more is an exact remainder (Enter reveals the rest)",
    "Edges: contains Page → Functionality · calls Functionality → Endpoint",
    "wires Functionality → Functionality · takes Endpoint → Param · receives Endpoint → Cookie",
    "No navigation/loads relationship is inferred from paths or names.",
    "URLs and request details are the sanitized stored facts, not raw secrets.",
    "Tips are deterministic rule text. Functionality descriptions and claims are stored verbatim.",
    "Observation counts may merge repeated signatures; verdicts retain the latest per rule, not an invented history.",
    "Keys: Tab/Shift+Tab panel · ↑/↓ move · ←/→ tab, tree fold, matrix role, graph column · Enter open/follow",
    "Space fold · PgUp/PgDn scroll · [ ] graph pages · / search (Enter finishes, Esc leaves input)",
    "g Graph · t Tips · m Matrix · e Evidence · O Overview · E Endpoints · ? legend",
    "s scope (in scope ↔ all) · f filter · S sort (Endpoints) / filter (Tips) · v matrix level · b route families",
    "w tree · i inspector · y copy full content · c copy id/path · r refresh · Esc back / targets",
    "o agent operations · a test selected tip with additions · q exit",
    "Testing, explaining and Repeater are explicit agent operations, never navigation side effects.",
  ];
  nodes = new Map<string, SurfaceNode>();
  tips = new Map<string, Tip>();
  observations = new Map<string, StoredObservation>();
  incident = new Map<string, SurfaceEdge[]>();
  outgoing = new Map<string, SurfaceEdge[]>();
  incoming = new Map<string, SurfaceEdge[]>();
  endpoints = new Map<string, SurfaceWorkspacePayload["endpoints"][number]>();
  functionalities = new Map<string, SurfaceWorkspacePayload["functionalities"][number]>();
  private observationsByEndpoint = new Map<string, StoredObservation[]>();
  private tipsByNode = new Map<string, Tip[]>();
  private rowCache = new Map<string, WorkspaceRow[]>();
  private inspectorCache: { key: string; rows: WorkspaceRow[] } | undefined;
  private tabPositions = new Map<WorkspaceTab, Position>();
  private fullyExpanded = new Set<string>();
  private familyExpanded = new Set<string>();
  private inspectorMore = new Set<string>();
  private reveal: string | undefined;
  private revealMain: string | undefined;
  private revealGraph = false;
  private graphCanvas: { boxes: SurfaceGraphBox[]; top: number } | undefined;

  constructor(data: SurfaceWorkspacePayload) {
    this.data = data;
    this.update(data);
    for (const n of data.snapshot.nodes) if (n.kind === "Page") this.expanded.add(n.id);
    this.selection = data.functionalities[0]?.id ?? data.endpoints[0]?.id ?? data.snapshot.nodes[0]?.id;
    this.graphFocus = this.selection;
    // The first frame shows the selected node even when its neighbourhood is taller than the panel.
    this.revealGraph = true;
    if (this.selection) this.rememberSubject(this.selection);
  }

  update(data: SurfaceWorkspacePayload): void {
    this.data = data;
    this.nodes = new Map(data.snapshot.nodes.map((n) => [n.id, n]));
    this.endpoints = new Map(data.endpoints.map((e) => [e.id, e]));
    this.functionalities = new Map(data.functionalities.map((f) => [f.id, f]));
    this.tips = new Map(data.tips.map((t) => [tipRef(t), t]));
    this.observations = new Map(data.snapshot.observations.map((o) => [obsRef(o.storedId), o]));
    this.incident.clear(); this.outgoing.clear(); this.incoming.clear();
    // Push into existing buckets: high-degree surfaces must not copy arrays per edge.
    const push = <T>(map: Map<string, T[]>, key: string, value: T) => {
      const bucket = map.get(key);
      if (bucket) bucket.push(value); else map.set(key, [value]);
    };
    for (const edge of data.snapshot.edges) {
      push(this.incident, edge.from, edge);
      if (edge.to !== edge.from) push(this.incident, edge.to, edge);
      push(this.outgoing, edge.from, edge); push(this.incoming, edge.to, edge);
    }
    this.observationsByEndpoint.clear(); this.tipsByNode.clear();
    for (const o of data.snapshot.observations) push(this.observationsByEndpoint, o.endpointQn, o);
    for (const t of data.tips) push(this.tipsByNode, t.onRef, t);
    this.rowCache.clear(); this.inspectorCache = undefined; this.graphCanvas = undefined;
    if (this.selection && !this.exists(this.selection)) this.selection = undefined;
    if (this.graphFocus && !this.nodes.has(this.graphFocus)) this.graphFocus = undefined;
    if (this.evidenceNode && !this.nodes.has(this.evidenceNode)) this.evidenceNode = undefined;
    this.roleIndex = Math.min(this.roleIndex, Math.max(0, data.roles.length - 1));
  }

  private exists(ref: string): boolean { return this.nodes.has(ref) || this.tips.has(ref) || this.observations.has(ref); }
  private bookmark(): void {
    this.history.push({
      tab: this.tab, selection: this.selection, query: this.query, focus: this.focus,
      graphFocus: this.graphFocus, graphPage: this.graphPage,
      positions: structuredClone(this.positions), expanded: new Set(this.expanded), tipFilter: this.tipFilter,
      filters: { ...this.filters }, roleIndex: this.roleIndex, matrixLevel: this.matrixLevel,
      selectedFunctionality: this.selectedFunctionality, selectedEndpoint: this.selectedEndpoint,
      evidenceNode: this.evidenceNode,
    });
    if (this.history.length > 100) this.history.shift();
  }
  back(): boolean {
    const previous = this.history.pop();
    if (!previous) return false;
    Object.assign(this, previous);
    this.rowCache.clear();
    return true;
  }
  setTab(tab: WorkspaceTab): void {
    if (this.tab === tab) return;
    this.bookmark();
    this.switchTab(tab);
  }
  /** Changes the tab without recording history: callers that already bookmarked a whole navigation use this. */
  private switchTab(tab: WorkspaceTab): void {
    if (this.tab === tab) return;
    this.tabPositions.set(this.tab, { ...this.positions.main });
    this.tab = tab;
    // Each tab retains its own row position without confusing two different inventories.
    this.positions.main = { ...(this.tabPositions.get(tab) ?? { cursor: 0, offset: 0 }) };
    if (tab === "Graph") {
      // The graph follows the selection: a tip or observation centres on its subject.
      this.graphFocus = this.subject()?.id ?? this.graphFocus;
      this.graphPage = 0; this.revealGraph = true;
    } else if (tab !== "Evidence") this.evidenceNode = undefined;
  }
  setQuery(query: string): void {
    this.query = query;
    this.positions.main = { cursor: 0, offset: 0 };
    this.positions.tree = { cursor: 0, offset: 0 };
    this.graphPage = 0;
    this.evidenceNode = undefined;
  }
  toggleScope(): void { this.showOutOfScope = !this.showOutOfScope; this.graphPage = 0; }
  setFilters(filters: Partial<WorkspaceFilters>): void {
    this.filters = { ...this.filters, ...filters };
    this.positions.main = { cursor: 0, offset: 0 };
    this.positions.tree = { cursor: 0, offset: 0 };
  }
  clearFilters(): void { this.setFilters({ marker: "any", testing: "any", method: "" }); }
  private filtering(): boolean {
    return !!this.query || this.filters.marker !== "any" || this.filters.testing !== "any" || !!this.filters.method;
  }
  private rememberSubject(ref: string): void {
    const node = this.nodes.get(ref);
    if (node?.kind === "Functionality") this.selectedFunctionality = ref;
    if (node?.kind === "Endpoint") this.selectedEndpoint = ref;
  }
  /** Moves the shared selection. Bookmarks are for navigation only (tabs, drills, links), never for a cursor move. */
  select(ref: string | undefined): void {
    if (ref && !this.exists(ref)) return;
    this.selection = ref;
    const tip = ref ? this.tips.get(ref) : undefined;
    const observation = ref ? this.observations.get(ref) : undefined;
    const nodeId = tip?.onRef ?? (observation ? `Endpoint:${observation.endpointQn}` : ref);
    const node = nodeId ? this.nodes.get(nodeId) : undefined;
    if (nodeId) this.rememberSubject(nodeId);
    if (node) {
      // A selection made anywhere is revealed in the tree: its branch line is open.
      for (const parent of this.parents(node.id)) this.expanded.add(parent);
      this.reveal = node.id;
    }
    if (this.focus === "tree" && ref && this.nodes.has(ref)) {
      this.graphFocus = ref; this.graphPage = 0;
    }
  }
  /** Centres the graph on a node: the one navigation the graph records. */
  drill(ref: string): void {
    if (!this.nodes.has(ref)) return;
    this.bookmark(); this.select(ref);
    this.graphFocus = ref; this.graphPage = 0; this.revealGraph = true;
    this.switchTab("Graph"); // after the bookmark, so the tab left behind keeps its own row position
    this.positions.main = { cursor: 0, offset: 0 };
  }
  /** Opens a record where it is read in full: a tip on the Tips tab, an observation on Evidence, a node in the graph. */
  follow(ref: string): void {
    if (this.nodes.has(ref)) { this.drill(ref); return; }
    if (!this.exists(ref)) return;
    this.bookmark(); this.select(ref);
    this.evidenceNode = undefined;
    this.revealMain = ref;
    this.switchTab(this.tips.has(ref) ? "Tips" : "Evidence");
    this.focus = "inspector"; this.positions.inspector = { cursor: 0, offset: 0 };
  }
  subject(): SurfaceNode | undefined {
    const tip = this.selection ? this.tips.get(this.selection) : undefined;
    const observation = this.selection ? this.observations.get(this.selection) : undefined;
    return this.nodes.get(tip?.onRef ?? (observation ? `Endpoint:${observation.endpointQn}` : this.selection ?? ""));
  }
  selectedTip(): Tip | undefined { return this.selection ? this.tips.get(this.selection) : undefined; }
  subjectRef(): string {
    const n = this.subject();
    return n ? (this.endpoints.get(n.id)?.ref ?? this.functionalities.get(n.id)?.ref ?? n.name) : this.selection ?? "—";
  }
  private visible(node: { outOfScope: boolean }): boolean { return this.showOutOfScope || !node.outOfScope; }
  private matches(text: string): boolean { return !this.query || text.toLowerCase().includes(this.query.toLowerCase()); }
  private parents(id: string): string[] {
    return (this.incoming.get(id) ?? []).filter((e) => e.kind === "contains" || e.kind === "calls").map((e) => e.from);
  }
  /** Walks the containing line (contains/calls) upward from the selection's node. */
  private ancestry(ref: string | undefined, visit: (id: string) => void): void {
    const node = ref ? this.nodes.get(ref) ?? this.nodes.get(this.tips.get(ref)?.onRef ?? "") ?? (this.observations.get(ref) ? this.nodes.get(`Endpoint:${this.observations.get(ref)!.endpointQn}`) : undefined) : undefined;
    const seen = new Set<string>();
    const pending = node ? [node.id] : [];
    while (pending.length) {
      const id = pending.pop()!;
      for (const parent of this.parents(id)) {
        if (seen.has(parent) || !this.nodes.has(parent)) continue;
        seen.add(parent); visit(parent); pending.push(parent);
      }
    }
  }
  private isAncestor(ancestor: string, ref: string | undefined): boolean {
    let found = false;
    this.ancestry(ref, (id) => { if (id === ancestor) found = true; });
    return found;
  }
  private children(id: string): SurfaceNode[] {
    const found: SurfaceNode[] = [];
    const seen = new Set<string>();
    for (const e of this.outgoing.get(id) ?? []) {
      if (e.kind === "wires" || seen.has(e.to)) continue;
      const node = this.nodes.get(e.to);
      if (node) { seen.add(node.id); found.push(node); }
    }
    return found;
  }
  private descendants(id: string): Set<string> {
    const found = new Set([id]); const pending = [id];
    while (pending.length) for (const n of this.children(pending.pop()!)) {
      if (!found.has(n.id)) { found.add(n.id); pending.push(n.id); }
    }
    return found;
  }
  private owners(id: string): string[] {
    return [...new Set((this.incoming.get(id) ?? []).filter((e) => e.kind === "calls").map((e) => e.from))];
  }
  private searchText(node: SurfaceNode): string {
    const description = node.attrs.description;
    return `${node.name}\n${node.qualifiedName}\n${typeof description === "string" ? description : ""}`;
  }
  /** Scope, marker, testing and method filters over a stored summary (never over an invented one). */
  private pass(summary: Summary, method: string | undefined): boolean {
    if (!this.visible(summary)) return false;
    const { marker, testing } = this.filters;
    if (marker !== "any" && (marker === "none" ? summary.marker !== "" : summary.marker !== marker)) return false;
    if (testing !== "any") {
      const tick = workspaceTick(summary);
      if (testing === "blank" ? tick !== "" : tick !== testing) return false;
    }
    return !this.filters.method || method === undefined || method.toUpperCase() === this.filters.method.toUpperCase();
  }
  /** A node with a stored summary (endpoint or functionality) against the filters; undefined for any other kind. */
  private summaryPasses(node: SurfaceNode): boolean | undefined {
    const card = this.endpoints.get(node.id);
    if (card) return this.pass(card, card.method);
    const fn = this.functionalities.get(node.id);
    if (!fn) return undefined;
    if (!this.pass(fn, undefined)) return false;
    // A functionality matches a method filter when one of its endpoints does: it stays as the branch container.
    return !this.filters.method || this.children(node.id).some((c) => this.endpoints.get(c.id)?.method.toUpperCase() === this.filters.method.toUpperCase());
  }
  private filtersActive(): boolean {
    const { marker, testing, method } = this.filters;
    return marker !== "any" || testing !== "any" || !!method;
  }
  private hasPassingDescendant(id: string): boolean {
    const seen = new Set([id]);
    const pending = this.children(id).map((c) => c.id);
    while (pending.length) {
      const next = pending.pop()!;
      if (seen.has(next)) continue;
      seen.add(next);
      const node = this.nodes.get(next);
      if (!node) continue;
      if (this.summaryPasses(node)) return true;
      for (const child of this.children(next)) pending.push(child.id);
    }
    return false;
  }
  private nodePasses(node: SurfaceNode): boolean {
    const summary = this.summaryPasses(node);
    if (summary !== undefined) return summary;
    // Under a filter a node without its own marker (page, param, cookie, role) stays only as a container of a match.
    return this.visible(node) && (!this.filtersActive() || this.hasPassingDescendant(node.id));
  }

  // ---- tree -------------------------------------------------------------------------------

  /** Row label: a kind word for records whose stored name is an internal id (roles, pages, params, cookies). */
  private displayName(node: SurfaceNode): string {
    if (node.kind === "Role") return `Role ${node.name.split("|role:").pop() || node.name}`;
    if (node.kind === "Page") return `Page ${node.name}`;
    if (node.kind === "Param") return `Param ${node.name}`;
    if (node.kind === "Cookie") return `Cookie ${node.name}`;
    return node.name;
  }
  private treeRow(node: SurfaceNode, depth: number, branch: boolean, expanded: boolean, width: number): WorkspaceRow {
    const line = new Line();
    const indent = " ".repeat(depth);
    line.add(indent + (branch ? (expanded ? "▾ " : "▸ ") : "  "), undefined, branch ? { action: "toggle", node: node.id } : undefined);
    const summary = this.endpoints.get(node.id) ?? this.functionalities.get(node.id);
    if (summary) {
      line.add(summary.marker.padEnd(3), markerTone(summary.marker));
      line.add(`${workspaceTick(summary) || " "} `);
    } else line.add("     ");
    const endpoints = node.kind === "Functionality" ? this.children(node.id).filter((c) => c.kind === "Endpoint").length : 0;
    const tail = [endpoints ? `[${endpoints}]` : "", summary?.tips ? `· ${summary.tips} tips` : "", node.outOfScope ? "[OOS]" : ""].filter(Boolean).join(" ");
    // The name takes what the counts leave, so the counts (the clickable part) always fit the panel.
    const room = Math.max(6, width - line.columns - columnWidthOf(tail) - (tail ? 1 : 0));
    line.add(fitColumns(this.displayName(node), room, true));
    if (!tail) return { id: `tree:${node.id}`, text: line.text, segments: line.segments, ref: node.id, dim: node.outOfScope, branch, node: node.id, picks: line.picks };
    line.add(" ");
    let spaced = false;
    if (endpoints) { line.add(`[${endpoints}]`, "muted"); spaced = true; }
    if (summary?.tips) {
      if (spaced) line.add(" ");
      line.add(`· ${summary.tips} tips`, "muted", { action: "tips-of", node: node.id, filter: node.kind === "Functionality" ? "functionality" : "endpoint" });
      spaced = true;
    }
    if (node.outOfScope) { if (spaced) line.add(" "); line.add("[OOS]", "muted"); }
    return { id: `tree:${node.id}`, text: line.text, segments: line.segments, ref: node.id, dim: node.outOfScope, branch, node: node.id, picks: line.picks };
  }
  private treeRows(width: number): WorkspaceRow[] {
    const rows: WorkspaceRow[] = [];
    const filtering = this.filtering();
    const memo = new Map<string, boolean>();
    const visiting = new Set<string>();
    const matchesSubtree = (node: SurfaceNode): boolean => {
      const cached = memo.get(node.id);
      if (cached !== undefined) return cached;
      if (visiting.has(node.id)) return false;
      let found = this.nodePasses(node) && this.matches(this.searchText(node));
      // A record that does not pass itself (hidden scope, a filter) still shows as a dimmed container of a passing child.
      if (!found) {
        visiting.add(node.id);
        for (const child of this.children(node.id)) if (matchesSubtree(child)) { found = true; break; }
        visiting.delete(node.id);
      }
      memo.set(node.id, found);
      return found;
    };
    const visit = (node: SurfaceNode, depth: number, ancestors: Set<string>) => {
      if (ancestors.has(node.id) || !matchesSubtree(node)) return;
      const all = this.children(node.id).filter((child) => matchesSubtree(child));
      const expanded = this.expanded.has(node.id) || filtering;
      // A branch shows every child while it holds the selection, or after `… +N more` was opened.
      const showAll = filtering || this.fullyExpanded.has(node.id) || this.isAncestor(node.id, this.selection);
      const kids = expanded ? (showAll ? all : all.slice(0, TREE_CAP)) : [];
      rows.push(this.treeRow(node, depth, all.length > 0, expanded, width));
      // The remainder row belongs to an open branch: a closed one already says how it folds.
      if (expanded && kids.length < all.length) rows.push({
        id: `more:${node.id}`, text: `${" ".repeat(depth + 1)}└─ … +${all.length - kids.length} more`, action: "more", node: node.id,
        picks: [{ x0: 0, x1: width, action: "more", node: node.id }],
      });
      for (const kid of kids) visit(kid, depth + 1, new Set([...ancestors, node.id]));
    };
    const owned = new Set(this.data.snapshot.edges.filter((e) => e.kind !== "wires").map((e) => e.to));
    for (const n of this.data.snapshot.nodes) if (!owned.has(n.id)) visit(n, 0, new Set());
    return rows;
  }

  // ---- graph ------------------------------------------------------------------------------

  graph(): { edges: SurfaceEdge[]; total: number; remaining: number; offset: number } {
    const all = (this.incident.get(this.graphFocus ?? "") ?? []).filter((e) => {
      const from = this.nodes.get(e.from), to = this.nodes.get(e.to);
      return !!from && !!to && this.visible(from) && this.visible(to) && this.matches(`${from.name} ${to.name} ${e.kind}`);
    }).sort((a, b) => compare(a.kind, b.kind) || compare(a.from, b.from) || compare(a.to, b.to));
    const page = Math.min(this.graphPage, Math.max(0, Math.ceil(all.length / GRAPH_PAGE) - 1));
    const offset = page * GRAPH_PAGE;
    const edges = all.slice(offset, offset + GRAPH_PAGE);
    return { edges, total: all.length, offset, remaining: Math.max(0, all.length - offset - edges.length) };
  }
  graphNext(delta: number): void {
    const { total } = this.graph();
    this.graphPage = Math.max(0, Math.min(this.graphPage + delta, Math.max(0, Math.ceil(total / GRAPH_PAGE) - 1)));
    this.positions.main = { cursor: 0, offset: 0 };
  }
  private graphNode(node: SurfaceNode, edge?: SurfaceEdge, incoming = false): SurfaceGraphNode {
    const card = this.endpoints.get(node.id);
    const fn = this.functionalities.get(node.id);
    const own = this.tipsByNode.get(node.id) ?? [];
    const tips = card ?? fn ? (card ?? fn)!.tips : own.length;
    const tested = card ?? fn ? (card ?? fn)!.tested : own.filter((t) => t.verdict).length;
    const open = card ?? fn ? (card ?? fn)!.open : tips - tested;
    const marker = card ?? fn ? (card ?? fn)!.marker : own.length ? markerFor(own) : "";
    const tick = workspaceTick({ tips, tested, open });
    const relation = edge
      ? `${edge.kind} ${incoming ? "▲" : "▶"} · ${edge.provenance}`
      : card
        ? `${(this.observationsByEndpoint.get(node.qualifiedName) ?? []).length} observations`
        : fn
          ? `${this.children(node.id).filter((c) => c.kind === "Endpoint").length} endpoints · ${tips} tips`
          : node.kind === "Page" ? `${this.children(node.id).length} functionalities` : `${(this.incident.get(node.id) ?? []).length} relationships`;
    return {
      ref: node.id, badge: node.kind, title: this.displayName(node), relation,
      status: `${marker.padEnd(3)}${tick || " "} ${tips ? `${tips} tips · ` : ""}${node.outOfScope ? "OOS" : "in"}`,
      marker: marker || undefined, dim: node.outOfScope,
    };
  }
  private graphRows(width: number): WorkspaceRow[] {
    const root = this.nodes.get(this.graphFocus ?? "");
    if (!root) return [{ id: "empty", text: "No recorded nodes. Ingest observations first." }];
    this.graphCanvas = undefined;
    const rows: WorkspaceRow[] = [{ id: "target-context", text: `Website ${this.data.snapshot.target} — context, not a recorded edge` }];
    const graph = this.graph();
    if (graph.offset) rows.push({ id: "prev", text: `… ${graph.offset} previous relationships · [`, action: "graph-prev", picks: [{ x0: 0, x1: width, action: "graph-prev" }] });
    const incoming = graph.edges.filter((e) => e.to === root.id && e.from !== root.id);
    const outgoing = graph.edges.filter((e) => e.from === root.id);
    const side = (edges: SurfaceEdge[], incomingSide: boolean): SurfaceGraphNode[] =>
      edges.map((e) => this.graphNode(this.nodes.get(incomingSide ? e.from : e.to)!, e, incomingSide)).filter((n) => n);
    const onPage = new Set([root.id, ...incoming.map((e) => e.from), ...outgoing.map((e) => e.to)]);
    const canvas = surfaceGraphLayout({
      root: this.graphNode(root), incoming: side(incoming, true), outgoing: side(outgoing, false),
      selectedRef: this.selection && onPage.has(this.selection) ? this.selection : root.id, width,
    });
    if (canvas) {
      const top = rows.length;
      this.graphCanvas = { boxes: canvas.boxes, top };
      canvas.rows.forEach((segments, y) => {
        let x = 0;
        const picks: WorkspacePick[] = [];
        let first: string | undefined;
        for (const segment of segments) {
          if (segment.ref) {
            picks.push({ x0: x, x1: x + columnWidthOf(segment.text), ref: segment.ref });
            first ??= segment.ref;
          }
          x += columnWidthOf(segment.text);
        }
        const anchor = canvas.boxes.find((b) => b.anchor === y);
        rows.push({
          id: `canvas:${y}`, text: segments.map((s) => s.text).join(""),
          segments: segments.map((s: SurfaceGraphSegment) => ({ text: s.text, ...(s.tone ? { tone: toneOfSegment(s.tone) } : {}) })),
          ref: anchor?.ref ?? first, stop: !!anchor, picks,
        });
      });
    } else {
      // Narrow panel: the same recorded relationships as a list, incoming above the root, outgoing below.
      const nodeRow = (node: SurfaceNode, edge: SurfaceEdge, incomingSide: boolean) => {
        const summary = this.endpoints.get(node.id) ?? this.functionalities.get(node.id);
        const tick = summary ? workspaceTick(summary) : "";
        const line = new Line();
        line.add(incomingSide ? "" : "  ");
        line.add(`${summary?.marker.padEnd(3) ?? "   "}${tick || " "} `, summary ? markerTone(summary.marker) : undefined);
        line.add(node.name, undefined, { ref: node.id });
        rows.push({ id: `node:${edge.kind}:${edge.from}:${edge.to}`, text: line.text, segments: line.segments, ref: node.id, dim: node.outOfScope, stop: true, picks: line.picks });
      };
      for (const e of incoming) {
        const node = this.nodes.get(e.from);
        if (!node) continue;
        nodeRow(node, e, true);
        rows.push({ id: `edge:${e.kind}:${e.from}:${e.to}`, text: `  └─ ${e.kind} ▼ ${e.provenance}`, segments: [{ text: `  └─ ${e.kind} ▼ ${e.provenance}`, tone: "muted" }] });
      }
      const rootSummary = this.endpoints.get(root.id) ?? this.functionalities.get(root.id);
      rows.push({
        id: `root:${root.id}`, text: `◉ ${rootSummary?.marker.padEnd(3) ?? "   "}${rootSummary ? workspaceTick(rootSummary) || " " : " "} ${root.name}`,
        segments: [{ text: "◉ " }, { text: `${rootSummary?.marker.padEnd(3) ?? "   "}`, tone: markerTone(rootSummary?.marker ?? "") }, { text: `${rootSummary ? workspaceTick(rootSummary) || " " : " "} ` }, { text: root.name }],
        ref: root.id, dim: root.outOfScope, stop: true, picks: [{ x0: 6 + 3 + 2, x1: 6 + 3 + 2 + columnWidthOf(root.name), ref: root.id }],
      });
      for (const e of outgoing) {
        const node = this.nodes.get(e.to);
        if (!node) continue;
        rows.push({ id: `edge:${e.kind}:${e.from}:${e.to}`, text: `  ├─ ${e.kind} ▶ ${e.provenance}`, segments: [{ text: `  ├─ ${e.kind} ▶ ${e.provenance}`, tone: "muted" }] });
        nodeRow(node, e, false);
      }
    }
    if (graph.remaining) rows.push({ id: "next", text: `… +${graph.remaining} more relationships · ]`, action: "graph-next", picks: [{ x0: 0, x1: width, action: "graph-next" }] });
    if (!graph.total) rows.push({ id: "none", text: "— no matching recorded relationships", dim: true });

    if (root.kind === "Endpoint") {
      const family = familyOf(root.attrs.path as string ?? "");
      const siblings = this.data.endpoints.filter((e) => familyOf(e.path) === family && this.visible(e));
      const familyKey = `family:graph:${family}`;
      rows.push({
        id: `family:${family}`, text: `Route family /${family === "/" ? "" : family} — ${siblings.length} recorded endpoint${siblings.length === 1 ? "" : "s"} share it (display grouping only)`,
        segments: [{ text: `Route family /${family === "/" ? "" : family}`, tone: "accent" }, { text: ` — ${siblings.length} recorded endpoint${siblings.length === 1 ? "" : "s"} share it (display grouping only)`, tone: "muted" }],
        action: "group", node: familyKey, picks: [{ x0: 0, x1: width, action: "group", node: familyKey }],
      });
      const open = this.familyExpanded.has(familyKey);
      const sibling = (e: typeof siblings[number]) => this.nodes.get(e.id)?.name ?? `${e.method} ${e.path}`;
      for (const e of open ? siblings : siblings.slice(0, TREE_CAP)) {
        const name = sibling(e);
        rows.push({ id: `sibling:${e.id}`, ref: e.id, text: `  ${e.marker.padEnd(3)}${workspaceTick(e) || " "} ${name}`, segments: [{ text: `  ${e.marker.padEnd(3)}`, tone: markerTone(e.marker) }, { text: `${workspaceTick(e) || " "} ` }, { text: name }], dim: e.outOfScope, stop: true, picks: [{ x0: 6, x1: 6 + columnWidthOf(name), ref: e.id }] });
      }
      if (!open && siblings.length > TREE_CAP) rows.push({ id: `family-more:${family}`, text: `  … +${siblings.length - TREE_CAP} more`, action: "more", node: familyKey, picks: [{ x0: 0, x1: width, action: "more", node: familyKey }] });
    }

    const tips = (this.tipsByNode.get(root.id) ?? []).filter((t) => this.matches(`${t.technique} ${t.ruleId}`));
    if (tips.length) {
      rows.push({ id: "graph-tips", text: `Tips on ${root.name} (${tips.length})`, segments: [{ text: `Tips on ${root.name} (${tips.length})`, tone: "accent" }] });
      for (const t of tips) {
        const line = new Line();
        line.add(`  ${markerFor([t]).padEnd(3)}${tickOfTip(t)} `, markerTone(markerFor([t])));
        line.add(`${t.technique} · ${t.verdict?.outcome ?? "untested"}`, undefined, { ref: tipRef(t) });
        rows.push({ id: `tip:${tipRef(t)}`, text: line.text, segments: line.segments, ref: tipRef(t), stop: true, picks: line.picks });
      }
    }
    const recorded = this.relatedObservations(root.id).length;
    rows.push({
      id: "evidence-of", text: `Observations: ${recorded} recorded · Enter to browse`, action: "evidence-of", node: root.id,
      picks: [{ x0: 0, x1: width, action: "evidence-of", node: root.id }],
    });
    return rows;
  }

  // ---- inventories ------------------------------------------------------------------------

  private endpointColumns(width: number): { compact: boolean; pathWidth: number; functionalityWidth: number } {
    const budget = Math.max(20, width - 6 - 9 - 2 - 2 - 4 - 2 - 8);
    const pathWidth = Math.floor(budget * 0.55);
    return { compact: width < 60, pathWidth, functionalityWidth: budget - pathWidth };
  }
  private ownerNames(id: string): string { return this.owners(id).map((o) => this.nodes.get(o)?.name ?? o).join(", "); }
  private sortedEndpoints() {
    const key = this.endpointSort;
    const rank = (marker: string) => marker === "!!!" ? 3 : marker === "!!" ? 2 : marker === "!" ? 1 : 0;
    const value = (e: SurfaceWorkspacePayload["endpoints"][number]): string | number => {
      switch (key) {
        case "method": return e.method;
        case "functionality": return this.ownerNames(e.id);
        case "scope": return Number(e.outOfScope);
        case "marker": return rank(e.marker);
        case "tested": return e.tested;
        case "tips": return e.tips;
        default: return e.path;
      }
    };
    return this.data.endpoints.filter((e) => this.visible(e) && this.pass(e, e.method) && this.matches(`${e.method} ${e.path} ${this.ownerNames(e.id)}`)).sort((a, b) => {
      const av = value(a), bv = value(b);
      const order = typeof av === "number" && typeof bv === "number" ? av - bv : compare(String(av), String(bv));
      return (order || compare(a.id, b.id)) * (this.sortDescending ? -1 : 1);
    });
  }
  private endpointRow(e: SurfaceWorkspacePayload["endpoints"][number], columns: ReturnType<SurfaceWorkspaceModel["endpointColumns"]>): WorkspaceRow {
    const line = new Line();
    line.add(e.marker.padEnd(3), markerTone(e.marker)); line.add(" ");
    line.add(workspaceTick(e) || " ", "muted"); line.add(" ");
    line.add(e.method.padEnd(7)); line.add("  ");
    if (columns.compact) {
      line.add(fitColumns(e.path, Math.max(8, columns.pathWidth + columns.functionalityWidth), true), undefined, { ref: e.id });
    } else {
      line.add(fitColumns(e.path, columns.pathWidth, true), undefined, { ref: e.id }); line.add("  ");
      line.add(fitColumns(this.ownerNames(e.id) || "unmapped", columns.functionalityWidth), this.owners(e.id).length ? undefined : "muted"); line.add("  ");
      line.add(String(e.tips).padStart(4), undefined, { action: "tips-of", node: e.id, filter: "endpoint" }); line.add("  ");
      line.add(fitColumns(e.outOfScope ? "OOS" : "in scope", 8), e.outOfScope ? "muted" : undefined);
    }
    return { id: e.id, text: line.text, segments: line.segments, ref: e.id, dim: e.outOfScope, picks: line.picks };
  }
  private endpointRows(width: number): WorkspaceRow[] {
    const columns = this.endpointColumns(width);
    const endpoints = this.sortedEndpoints();
    if (!this.groupFamilies) return endpoints.map((e) => this.endpointRow(e, columns));
    const groups = new Map<string, typeof endpoints>();
    for (const e of endpoints) {
      const family = familyOf(e.path);
      const bucket = groups.get(family);
      if (bucket) bucket.push(e); else groups.set(family, [e]);
    }
    return [...groups].flatMap(([family, members]) => {
      const id = `family:${family}`;
      const open = this.familyExpanded.has(id) || !!this.query;
      return [
        { id, text: `${open ? "▾" : "▸"} /${family === "/" ? "" : family} · ${members.length} endpoints (display group only)`, action: "toggle" as const, node: id, picks: [{ x0: 0, x1: width, action: "toggle" as const, node: id }] },
        ...(open ? members.map((e) => this.endpointRow(e, columns)) : []),
      ];
    });
  }
  columnHeader(panel: WorkspacePanel, width: number): WorkspaceRow | undefined {
    if (panel !== "main") return undefined;
    if (this.tab === "Endpoints") {
      const columns = this.endpointColumns(width);
      const line = new Line();
      line.add("MRK T "); line.add("METHOD  ");
      if (columns.compact) line.add(fitColumns("PATH", Math.max(8, columns.pathWidth + columns.functionalityWidth)));
      else {
        line.add(fitColumns("PATH", columns.pathWidth)); line.add("  ");
        line.add(fitColumns("FUNCTIONALITY", columns.functionalityWidth)); line.add("  ");
        line.add("TIPS"); line.add("  "); line.add("SCOPE   ");
      }
      return { id: "header", text: line.text, segments: line.segments.map((s) => ({ ...s, tone: "muted" as const })) };
    }
    if (this.tab === "Matrix") {
      if (!this.data.roles.length) return undefined;
      const { subjectWidth, columnWidth, visible, offset } = this.matrixGeometry(width);
      const line = new Line();
      line.add(fitColumns(this.matrixLevel === "endpoints" ? "ENDPOINT" : "FUNCTIONALITY", subjectWidth));
      for (const role of this.data.roles.slice(offset, offset + visible)) { line.add(" "); line.add(fitColumns(role.name, columnWidth)); }
      return { id: "header", text: line.text, segments: line.segments.map((s) => ({ ...s, tone: "muted" as const })) };
    }
    return undefined;
  }
  private matrixGeometry(width: number): { subjectWidth: number; columnWidth: number; visible: number; offset: number } {
    const roles = this.data.roles.length;
    const subjectWidth = clamp(12, Math.floor(width * 0.35), 45);
    const columnWidth = roles ? clamp(5, Math.ceil((width - subjectWidth - 4) / roles) - 1, 12) : 12;
    const visible = Math.max(1, Math.floor((width - subjectWidth) / (columnWidth + 1)));
    const offset = clamp(0, this.roleOffset, Math.max(0, roles - visible));
    this.roleOffset = roles && this.roleIndex < offset ? this.roleIndex : roles && this.roleIndex >= offset + visible ? this.roleIndex - visible + 1 : offset;
    return { subjectWidth, columnWidth, visible, offset: this.roleOffset };
  }
  private matrixRows(width: number): WorkspaceRow[] {
    if (!this.data.roles.length) return [{ id: "no-roles", text: "— no roles recorded: matrix cells need observations tagged with a role; no role is assumed" }];
    const { subjectWidth, columnWidth, visible, offset } = this.matrixGeometry(width);
    const subjects = (this.data[this.matrixLevel] as Summary[]).filter((n) => this.visible(n) && this.pass(n, "method" in n ? n.method : undefined) && this.matches(`${n.ref} ${"description" in n ? n.description ?? "" : ""}`));
    if (!subjects.length) return [{ id: "no-subjects", text: "— nothing recorded" }];
    return subjects.map((n) => {
      const line = new Line();
      line.add(fitColumns(`${n.marker.padEnd(3)}${workspaceTick(n) || " "} ${"name" in n ? n.name : n.ref}`, subjectWidth, true), undefined, { ref: n.id });
      this.data.roles.slice(offset, offset + visible).forEach((role, i) => {
        const cell = n.matrix.find((c) => c.role === role.name)?.cell ?? "—";
        line.add(" ");
        line.add(fitColumns(n.id === this.selection && i + offset === this.roleIndex ? `[${cell}]` : cell, columnWidth), CELL_TONE[cell] ?? "muted", { action: "cell", role: i + offset, ref: n.id });
      });
      return { id: n.id, text: line.text, segments: line.segments, ref: n.id, dim: n.outOfScope, picks: line.picks };
    });
  }
  private filteredTips(): Tip[] {
    const subject = this.tipFilter === "functionality" ? this.selectedFunctionality : this.selectedEndpoint;
    const members = subject ? this.descendants(subject) : new Set<string>();
    return this.data.tips.filter((t) => {
      const n = this.nodes.get(t.onRef);
      if (!n || !this.visible(n) || !this.matches(`${n.name} ${t.ruleId} ${t.technique} ${t.why} ${t.try} ${t.verdict?.note ?? ""}`)) return false;
      switch (this.tipFilter) {
        case "open": return !t.verdict || t.verdict.outcome === "inconclusive";
        case "tested": return !!t.verdict;
        case "untested": return !t.verdict;
        case "inconclusive": return t.verdict?.outcome === "inconclusive";
        case "confirmed": return t.verdict?.outcome === "confirmed";
        case "evidence": case "name": return t.strength === this.tipFilter;
        case "role-gap": return t.ruleId === "role-gap";
        case "functionality": case "endpoint": return members.has(t.onRef);
        default: return true;
      }
    });
  }
  private tipRow(t: Tip): WorkspaceRow {
    const line = new Line();
    const marker = markerFor([t]);
    line.add(`${marker.padEnd(3)}${tickOfTip(t)} `, markerTone(marker));
    line.add(`${t.technique} · ${this.nodes.get(t.onRef)?.name ?? t.onRef} · ${t.verdict?.outcome ?? "untested"}`, undefined, { ref: tipRef(t) });
    return { id: tipRef(t), text: line.text, segments: line.segments, ref: tipRef(t), picks: line.picks };
  }
  matrixSupport(): StoredObservation[] {
    const n = this.subject();
    if (!n) return [];
    const role = this.data.roles[this.roleIndex]?.name;
    const members = this.descendants(n.id);
    const qns = new Set([...members].map((id) => this.nodes.get(id)).filter((node) => node?.kind === "Endpoint").map((node) => node!.qualifiedName));
    return this.data.snapshot.observations.filter((o) => qns.has(o.endpointQn) && o.as?.role === role && this.visible(o));
  }
  relatedObservations(id = this.subject()?.id): StoredObservation[] {
    const node = id ? this.nodes.get(id) : undefined;
    if (!node) return [];
    if (node.kind === "Role") return this.data.snapshot.observations.filter((o) => o.as?.role === node.qualifiedName.split("|role:")[1]);
    const members = this.descendants(node.id);
    for (const e of this.incoming.get(node.id) ?? []) if (e.kind === "takes" || e.kind === "receives") members.add(e.from);
    const found = new Map<string, StoredObservation>();
    for (const member of members) {
      const n = this.nodes.get(member);
      if (n) for (const o of this.observationsByEndpoint.get(n.qualifiedName) ?? []) found.set(o.storedId, o);
      for (const key of ["evidence", "intendedEvidence"]) {
        const ids = n?.attrs[key];
        if (Array.isArray(ids)) for (const id of ids) {
          const o = this.observations.get(obsRef(String(id)));
          if (o) found.set(o.storedId, o);
        }
      }
    }
    return [...found.values()];
  }
  private coverage(): { answered: number; tips: number; percent: number | undefined } {
    const tips = this.data.tips;
    const open = tips.filter((t) => !t.verdict || t.verdict.outcome === "inconclusive").length;
    const answered = tips.length - open;
    return { answered, tips: tips.length, percent: tips.length ? Math.round((100 * answered) / tips.length) : undefined };
  }
  countsLine(): string {
    const { snapshot: s, tips, functionalities, endpoints, roles } = this.data;
    const open = tips.filter((t) => !t.verdict || t.verdict.outcome === "inconclusive").length;
    const tested = tips.filter((t) => t.verdict).length;
    const oos = endpoints.filter((e) => e.outOfScope).length;
    return `${s.target} · ${functionalities.length} functionalities · ${endpoints.length - oos} endpoints in scope${oos ? ` · ${oos} out of scope` : ""} · ${tips.length} tips · open ${open} · tested ${tested} · coverage ${this.coverage().percent ?? "—"}${this.coverage().percent === undefined ? "" : "%"} · ${roles.length} roles`;
  }
  private nodeRow(node: SurfaceNode, prefix = ""): WorkspaceRow {
    const summary = this.endpoints.get(node.id) ?? this.functionalities.get(node.id);
    const line = new Line();
    line.add(prefix, "muted");
    if (summary) { line.add(summary.marker.padEnd(3), markerTone(summary.marker)); line.add(workspaceTick(summary) || " "); line.add(" "); }
    line.add(this.displayName(node), undefined, { ref: node.id });
    if (node.outOfScope) line.add(" [OOS]", "muted");
    return { id: node.id, text: line.text, segments: line.segments, ref: node.id, dim: node.outOfScope, picks: line.picks };
  }
  private overviewRows(): WorkspaceRow[] {
    const { snapshot: s, tips, roles } = this.data;
    const coverage = this.coverage();
    const count = (marker: string) => tips.filter((t) => markerFor([t]) === marker).length;
    const oosNodes = this.hiddenCount();
    const row = (id: string, text: string): WorkspaceRow => ({ id, text, segments: [{ text, tone: "muted" }] });
    const recent = s.observations.filter((o) => o.lastSeen && this.visible(o)).sort((a, b) => compare(b.lastSeen, a.lastSeen)).slice(0, 10);
    return [
      { id: "counts", text: this.countsLine() },
      row("verdicts", `Tested tips: ${tips.filter((t) => t.verdict?.outcome === "confirmed").length} confirmed · ${tips.filter((t) => t.verdict?.outcome === "not-exploitable").length} not exploitable · ${tips.filter((t) => t.verdict?.outcome === "inconclusive").length} inconclusive`),
      coverage.tips
        ? row("coverage", `Coverage ${"█".repeat(Math.round((20 * coverage.answered) / coverage.tips))}${"░".repeat(20 - Math.round((20 * coverage.answered) / coverage.tips))} ${coverage.percent}% (${coverage.answered} of ${coverage.tips} tips answered)`)
        : row("coverage", "Coverage — no tips recorded"),
      row("markers", `Markers (tips): !!! (${count("!!!")}) · !! (${count("!!")}) · ! (${count("!")}) · none (${count("")})`),
      row("roles", roles.length ? `Roles (${roles.length}): ${roles.map((r) => `${r.name} (${r.origin})`).join(" · ")}` : "Roles (0): — none recorded"),
      row("scope", `Scope: ${s.nodes.length - oosNodes} in scope · ${oosNodes} out of scope (${this.showOutOfScope ? "shown" : "hidden"} · s toggles) · rules: ${s.scope.join(", ") || "—"}`),
      row("ingest", `Pages ${s.nodes.filter((n) => n.kind === "Page").length} · observations ${s.observations.length} · last ingest ${s.meta.lastIngest || "—"} · ${this.data.readOnly ? "READ ONLY (newer snapshot)" : "read-only viewer"}`),
      ...(recent.length ? [row("recent", `Recent observations (latest ${recent.length} of ${s.observations.length}):`), ...recent.map((o) => ({ id: obsRef(o.storedId), text: `  ${o.storedId} · ${o.request.method} ${o.request.url} · ${o.as?.role ?? "untagged"} · ${o.response?.status ?? "—"} · ${o.lastSeen}`, ref: obsRef(o.storedId), dim: o.outOfScope, segments: [{ text: `  ${o.storedId}`, tone: "muted" as const }, { text: ` · ${o.request.method} ${o.request.url} · ${o.as?.role ?? "untagged"} · ${o.response?.status ?? "—"} · ${o.lastSeen}` }] }))] : []),
      ...s.nodes.filter((n) => this.nodePasses(n) && this.matches(this.searchText(n))).map((n) => this.nodeRow(n, `${n.kind} · `)),
    ];
  }

  rows(panel: WorkspacePanel, width = 80): WorkspaceRow[] {
    if (panel === "tabs") {
      const n = (count: number) => (count ? ` (${count})` : "");
      return SURFACE_TABS.map((tab) => ({
        id: tab, text: `${tab}${tab === "Tips" ? n(this.data.tips.length) : tab === "Endpoints" ? n(this.data.endpoints.length) : tab === "Evidence" ? n(this.data.snapshot.observations.length) : ""}`,
      }));
    }
    // The tree opens every child of the branch that holds the selection, so it depends on it too.
    const selectionKey = panel === "tree" || this.tab === "Matrix" || this.tab === "Graph" ? this.selection : "";
    const key = JSON.stringify([
      this.data.revision, panel, this.tab, this.query, this.showOutOfScope, this.filters, this.tipFilter, this.endpointSort, this.sortDescending,
      this.groupFamilies, this.matrixLevel, this.roleIndex, this.roleOffset, this.selectedFunctionality, this.selectedEndpoint,
      this.graphFocus, this.graphPage, this.evidenceNode, selectionKey, width,
      [...this.expanded], [...this.fullyExpanded], [...this.familyExpanded],
    ]);
    const cached = this.rowCache.get(key);
    if (cached) return cached;
    let rows: WorkspaceRow[];
    if (panel === "tree") rows = this.treeRows(width);
    else switch (this.tab) {
      case "Graph": rows = this.graphRows(width); break;
      case "Endpoints": rows = this.endpointRows(width); break;
      case "Tips": rows = this.filteredTips().map((t) => this.tipRow(t)); break;
      case "Matrix": rows = this.matrixRows(width); break;
      case "Evidence": {
        const focus = this.evidenceNode && this.nodes.has(this.evidenceNode) ? this.evidenceNode : undefined;
        const ids = focus ? new Set(this.relatedObservations(focus).map((o) => obsRef(o.storedId))) : undefined;
        const matching = this.data.snapshot.observations.filter((o) => this.visible(o) && (!ids || ids.has(obsRef(o.storedId))) && this.matches(json(o)));
        rows = [
          ...(focus ? [{ id: "evidence-scope", text: `Observations of ${this.nodes.get(focus)?.name ?? focus} (${matching.length}) — start a search to browse every observation`, node: focus, segments: [{ text: `Observations of ${this.nodes.get(focus)?.name ?? focus} (${matching.length})`, tone: "accent" as const }, { text: " — start a search to browse every observation", tone: "muted" as const }] }] : []),
          ...matching.map((o) => ({
            id: obsRef(o.storedId), ref: obsRef(o.storedId), dim: o.outOfScope,
            text: `${o.storedId} ${o.request.method} ${o.request.url} · ${o.as?.role ?? "untagged"} · ${o.response?.status ?? "—"} · ×${o.count}${o.outOfScope ? " [OOS]" : ""}`,
            segments: [{ text: `${o.storedId} `, tone: "muted" as const }, { text: `${o.request.method} ${o.request.url} · ${o.as?.role ?? "untagged"} · ${o.response?.status ?? "—"} · ×${o.count}${o.outOfScope ? " [OOS]" : ""}` }],
          })),
        ];
        break;
      }
      case "Legend": rows = this.legend.map((text, i) => ({ id: `legend:${i}`, text })); break;
      default: rows = this.overviewRows(); break;
    }
    // Retain only the current few views, not every query ever typed.
    if (this.rowCache.size >= 8) this.rowCache.clear();
    this.rowCache.set(key, rows);
    return rows;
  }
  summary(): string[] { return this.rows("main").slice(0, 7).map((r) => r.text); }
  hiddenCount(): number { return this.data.snapshot.nodes.filter((n) => n.outOfScope).length; }

  // ---- inspector --------------------------------------------------------------------------

  private verdictsOf(node: SurfaceNode): VerdictRecord[] {
    const value = node.attrs.verdicts;
    if (!Array.isArray(value)) return [];
    return value.filter((v): v is VerdictRecord => !!v && typeof v === "object" && typeof (v as VerdictRecord).ruleId === "string" && typeof (v as VerdictRecord).outcome === "string");
  }
  private inspectorLines(): InspectorLine[] {
    const lines: InspectorLine[] = [];
    const put = (text: string, extra: Partial<InspectorLine> = {}) => { lines.push({ text, ...extra }); };
    // One section per block of the inspector; a blank line keeps them apart when wrapped.
    const section = (title: string) => {
      if (lines.length && lines[lines.length - 1].text) put("");
      put(`▌${title}`, { tone: "accent" });
    };
    const list = (title: string, key: string, items: { ref: string; label: string }[]) => {
      put(title);
      const open = this.inspectorMore.has(`list:${key}`);
      const shown = open ? items : items.slice(0, LIST_CAP);
      if (!shown.length) put("  —");
      for (const item of shown) put(`  ↗ ${item.label}`, { ref: item.ref });
      if (!open && items.length > LIST_CAP) put(`  … +${items.length - LIST_CAP} more`, { action: "more", node: `list:${key}` });
    };
    const strings = (value: unknown) => Array.isArray(value) ? value.map(String).filter((v) => v !== "") : [];
    const yesNo = (value: unknown) => typeof value === "boolean" ? (value ? "yes" : "no") : "—";
    const verdictLines = (node: SurfaceNode) => {
      const records = this.verdictsOf(node);
      put(`Verdicts (${records.length}):`);
      if (!records.length) put("  — none recorded");
      for (const r of records) put(`  ${r.ruleId}: ${r.outcome}${r.note ? ` — ${r.note}` : ""} (${r.firstSeen} → ${r.lastSeen})`);
    };
    const matrixLines = (summary: Summary) => {
      put(`Matrix (${summary.matrix.length}):`);
      if (!summary.matrix.length) put("  — no roles recorded");
      for (const c of summary.matrix) put(`  ${c.role}: ${c.cell} — ${CELL_MEANING[c.cell] ?? ""}`);
    };
    const observationLink = (o: StoredObservation) => ({ ref: obsRef(o.storedId), label: `${o.storedId} · ${o.request.method} ${o.request.url} · ${o.as?.role ?? "untagged"} · ${o.response?.status ?? "—"}` });
    const tipLink = (t: Tip) => ({ ref: tipRef(t), label: `${markerFor([t])} ${tickOfTip(t)} ${t.technique} · ${t.verdict?.outcome ?? "untested"}` });
    const tail = (node: SurfaceNode, description: string | undefined) => {
      const related = (this.incident.get(node.id) ?? []).map((e) => {
        const other = e.from === node.id ? e.to : e.from;
        return { ref: other, label: `${e.kind} ${e.from === node.id ? "→" : "←"} ${this.nodes.get(other)?.name ?? other}${e.note ? ` — ${e.note}` : ""}` };
      });
      section("Related (recorded edges)");
      list(`Relationships (${related.length})`, `rel:${node.id}`, related);
      const tips = [...this.descendants(node.id)].flatMap((id) => this.tipsByNode.get(id) ?? []);
      section("Tips");
      list(`Tips on this record and its children (${tips.length})`, `tips:${node.id}`, tips.map(tipLink));
      const observations = this.relatedObservations(node.id);
      section("Observations");
      list(`Stored observations (${observations.length})`, `obs:${node.id}`, observations.map(observationLink));
      if (description) { section("Description (verbatim)"); put(description); }
      verdictLines(node);
      section("Stored record");
      put(json(node));
    };
    const functionalityLine = (id: string) => {
      const owners = id ? this.owners(id) : [];
      const names = owners.map((o) => this.nodes.get(o)?.name ?? o).join(", ");
      put(`Functionality: ${names || "—"}`, owners.length === 1 && owners[0] ? { ref: owners[0] } : {});
    };

    const ref = this.selection;
    if (!ref) { put("Nothing selected — select a row to inspect it."); return lines; }
    const node = this.subject();
    if (this.tab === "Matrix" && node) {
      const role = this.data.roles[this.roleIndex];
      const summary = this.endpoints.get(node.id) ?? this.functionalities.get(node.id);
      section("Matrix cell");
      if (!role) put("— no roles recorded");
      else {
        const cell = summary?.matrix.find((c) => c.role === role.name)?.cell ?? "—";
        put(`${node.name} × ${role.name} = ${cell}`, { tone: CELL_TONE[cell] });
        put(`— ${CELL_MEANING[cell] ?? "nothing recorded"}`);
        if (this.matrixLevel === "functionalities") {
          const members = [...this.descendants(node.id)].map((id) => this.endpoints.get(id)).filter((e): e is NonNullable<typeof e> => !!e);
          put(`Member endpoints (${members.length}):`);
          if (!members.length) put("  —");
          for (const e of members.slice(0, LIST_CAP)) put(`  ${this.nodes.get(e.id)?.name ?? `${e.method} ${e.path}`} = ${e.matrix.find((c) => c.role === role.name)?.cell ?? "—"}`, { ref: e.id });
          if (members.length > LIST_CAP) put(`  … +${members.length - LIST_CAP} more`, { action: "more", node: `list:members:${node.id}` });
        }
        const support = this.matrixSupport();
        put(`Supporting observations (${support.length}):`);
        if (!support.length) put("  — no stored supporting observations");
        for (const o of support) put(`  ↗ ${observationLink(o).label}`, { ref: obsRef(o.storedId) });
      }
      put("");
    }

    const tip = this.tips.get(ref);
    if (tip) {
      const subject = this.nodes.get(tip.onRef);
      const marker = markerFor([tip]);
      section(`Tip ${tip.technique}`);
      put(`Marker: ${marker || "—"}${MARKER_MEANING[marker] ? ` — ${MARKER_MEANING[marker]}` : ""}`);
      put(`Rule: ${tip.ruleId} · Category: ${tip.category} · CWE: ${tip.cwe ?? "—"}`);
      put(`Strength: ${tip.strength}`);
      put(`Subject: ${subject?.name ?? tip.onRef}`, subject ? { ref: subject.id } : {});
      if (subject) functionalityLine(subject.kind === "Functionality" ? "" : subject.id);
      put(tip.verdict ? `Testing: ${tip.verdict.outcome}${tip.verdict.note ? ` — ${tip.verdict.note}` : ""} (${tip.verdict.firstSeen} → ${tip.verdict.lastSeen})` : "Testing: — untested");
      put(`Needs go-ahead: ${tip.needsGoAhead ? "yes" : "no"}`);
      put(`State changing: ${tip.stateChanging ? "yes" : "no"}`);
      put("Why:"); put(tip.why);
      put("Try:"); put(tip.try);
      section("Supporting evidence");
      const ids = [...new Set([...tip.evidence, ...(tip.verdict?.evidence ?? [])])];
      put(`Linked observations (${ids.length}) · rule shows ${tip.evidence.length} of ${tip.evidenceTotal}`);
      if (!ids.length) put("  — none linked");
      for (const id of ids) {
        const o = this.observations.get(obsRef(id));
        if (o) put(`  ↗ ${observationLink(o).label}`, { ref: obsRef(id) });
        else put(`  ${id} — linked observation unavailable`);
      }
      const recorded = subject ? this.relatedObservations(subject.id) : [];
      put(`Recorded observations on the subject (${recorded.length}):`);
      if (!recorded.length) put("  —");
      for (const o of recorded.slice(0, LIST_CAP)) put(`  ↗ ${observationLink(o).label}`, { ref: obsRef(o.storedId) });
      if (recorded.length > LIST_CAP) put(`  … +${recorded.length - LIST_CAP} more`, { action: "more", node: `list:tipobs:${tip.onRef}` });
      if (subject && typeof subject.attrs.description === "string") { section("Description (verbatim)"); put(subject.attrs.description); }
      section("Stored tip");
      put(json(tip));
      return lines;
    }

    const observation = this.observations.get(ref);
    if (observation) {
      const endpoint = this.nodes.get(`Endpoint:${observation.endpointQn}`);
      const page = observation.pageQn ? this.nodes.get(`Page:${observation.pageQn}`) : undefined;
      const role = observation.as?.role;
      const roleNode = role ? [...this.nodes.values()].find((n) => n.kind === "Role" && n.name === role) ?? this.nodes.get(`Role:${this.data.snapshot.target}|role:${role}`) : undefined;
      section(`Observation ${observation.storedId}`);
      put(`Request: ${observation.request.method} ${observation.request.url}${observation.request.contentType ? ` (${observation.request.contentType})` : ""}`);
      put(`Response: ${observation.response?.status ?? "—"}`);
      put(`Role: ${role ?? "— untagged"}`, roleNode ? { ref: roleNode.id } : {});
      put(`Page: ${page?.name ?? observation.pageUrl ?? "—"}`, page ? { ref: page.id } : {});
      put(`Endpoint: ${endpoint?.name ?? "—"}`, endpoint ? { ref: endpoint.id } : {});
      functionalityLine(endpoint?.id ?? "");
      put(`Parameters (${observation.params?.length ?? 0}): ${observation.params?.map((p) => `${p.name} (${p.in})`).join(", ") || "—"}`);
      put(`Cookies (${observation.cookies?.length ?? 0}): ${observation.cookies?.join(", ") || "—"}`);
      put(`Scope: ${observation.outOfScope ? "OUT OF SCOPE" : "in scope"}`);
      put(`Count: ${observation.count} · First seen: ${observation.firstSeen || "—"} · Last seen: ${observation.lastSeen || "—"}`);
      if (observation.note) put(`Note: ${observation.note}`);
      put(`Sources: ${observation.sources.join(", ") || "—"}`);
      if (endpoint) {
        verdictLines(endpoint);
        const tips = this.tipsByNode.get(endpoint.id) ?? [];
        put(`Tips on the endpoint (${tips.length}):`);
        if (!tips.length) put("  —");
        for (const t of tips) put(`  ↗ ${tipLink(t).label}`, { ref: tipRef(t) });
      }
      section("Stored observation (sanitized, complete)");
      put(json(observation));
      return lines;
    }

    if (!node) { put("Selected record is no longer available."); return lines; }
    const card = this.endpoints.get(node.id);
    const fn = this.functionalities.get(node.id);
    const description = typeof node.attrs.description === "string" ? node.attrs.description : undefined;
    if (card) {
      const attrs = node.attrs;
      const stored = this.observationsByEndpoint.get(node.qualifiedName) ?? [];
      const instances = [...new Set(stored.filter((o) => this.visible(o)).map((o) => o.request.url))].sort(compare);
      const family = typeof attrs.path === "string" ? familyOf(attrs.path) : "/";
      const siblings = this.data.endpoints.filter((e) => familyOf(e.path) === family).length;
      section(`Endpoint ${node.name}`);
      put(`Method: ${card.method}`);
      put(`Observed path: ${instances[0] ?? "—"}`);
      put(`Observed instances (${instances.length}):`);
      if (!instances.length) put("  —");
      for (const url of this.inspectorMore.has(`list:instances:${node.id}`) ? instances : instances.slice(0, LIST_CAP)) put(`  ${url}`);
      if (!this.inspectorMore.has(`list:instances:${node.id}`) && instances.length > LIST_CAP) put(`  … +${instances.length - LIST_CAP} more`, { action: "more", node: `list:instances:${node.id}` });
      put(`Normalized path: ${card.path}`);
      put(`Route family /${family === "/" ? "" : family} — ${siblings} recorded endpoint${siblings === 1 ? "" : "s"} share it (display grouping only)`);
      functionalityLine(node.id);
      put(`Scope: ${card.outOfScope ? "OUT OF SCOPE" : "in scope"}`);
      put(`Marker: ${card.marker || "—"}${MARKER_MEANING[card.marker] ? ` — ${MARKER_MEANING[card.marker]}` : ""}`);
      put(`Testing: ${workspaceTick(card) || "—"}${card.tips ? ` · tested ${card.tested}/${card.tips} tips` : " · no tips"}`);
      put(`Requires auth: ${yesNo(attrs.requiresAuth)}`);
      put(`State changing: ${yesNo(card.stateChanging)}`);
      put(`Parameters (${card.params.length}): ${card.params.map((p) => `${p.name} (${p.location})`).join(", ") || "—"}`);
      put(`Status seen: ${strings(attrs.statusSeen).join(", ") || "—"}`);
      put(`Content types: ${strings(attrs.contentTypeSeen).join(", ") || "—"}`);
      put(`Request content types: ${strings(attrs.requestContentTypeSeen).join(", ") || "—"}`);
      put(`Header names seen: ${strings(attrs.headerNamesSeen).join(", ") || "—"}`);
      put(`Server errors: ${typeof attrs.serverErrorCount === "number" ? attrs.serverErrorCount : "—"}`);
      put(`Sources: ${strings(attrs.sources).join(", ") || "—"}`);
      put(`First seen: ${typeof attrs.firstSeen === "string" ? attrs.firstSeen : "—"} · Last seen: ${typeof attrs.lastSeen === "string" ? attrs.lastSeen : "—"}`);
      matrixLines(card);
      tail(node, description);
      return lines;
    }
    if (fn) {
      section(`Functionality ${node.name}`);
      const page = typeof node.attrs.pageRef === "string" ? [...this.nodes.values()].find((n) => n.kind === "Page" && (n.attrs.url === node.attrs.pageRef || n.qualifiedName === `${this.data.snapshot.target}|page:${node.attrs.pageRef}`)) : undefined;
      put(`Page: ${page?.name ?? (typeof node.attrs.pageRef === "string" ? node.attrs.pageRef : "—")}`, page ? { ref: page.id } : {});
      put(`Scope: ${fn.outOfScope ? "OUT OF SCOPE" : "in scope"}`);
      put(`Marker: ${fn.marker || "—"}${MARKER_MEANING[fn.marker] ? ` — ${MARKER_MEANING[fn.marker]}` : ""}`);
      put(`Testing: ${workspaceTick(fn) || "—"}${fn.tips ? ` · tested ${fn.tested}/${fn.tips} tips` : " · no tips"}`);
      put(`Intended roles: ${strings(node.attrs.intendedRoles).join(", ") || "—"}`);
      put(`Intended provenance: ${typeof node.attrs.intendedProvenance === "string" ? node.attrs.intendedProvenance : "—"}`);
      if (typeof node.attrs.intendedBecause === "string") put(`Intended because: ${node.attrs.intendedBecause}`);
      matrixLines(fn);
      const endpoints = this.children(node.id).filter((c) => c.kind === "Endpoint");
      list(`Endpoints (${endpoints.length})`, `fnep:${node.id}`, endpoints.map((e) => ({ ref: e.id, label: e.name })));
      const wired = (this.incident.get(node.id) ?? []).filter((e) => e.kind === "wires").map((e) => ({ ref: e.from === node.id ? e.to : e.from, label: `${e.from === node.id ? "→" : "←"} ${this.nodes.get(e.from === node.id ? e.to : e.from)?.name ?? ""}${e.note ? ` — ${e.note}` : ""}` }));
      list(`Wired to (${wired.length})`, `wired:${node.id}`, wired);
      list(`Evidence (${strings(node.attrs.evidence).length})`, `fnev:${node.id}`, strings(node.attrs.evidence).map((id) => ({ ref: obsRef(id), label: this.observations.has(obsRef(id)) ? id : `${id} — linked observation unavailable` })));
      tail(node, description);
      return lines;
    }
    section(`${node.kind} ${node.name}`);
    put(`ID: ${node.id}`);
    put(`Provenance: ${node.provenance}`);
    put(`Scope: ${node.outOfScope ? "OUT OF SCOPE" : "in scope"}`);
    if (node.kind === "Page") put(`URL: ${typeof node.attrs.url === "string" ? node.attrs.url : "—"}`);
    if (node.kind === "Param") put(`Location: ${typeof node.attrs.location === "string" ? node.attrs.location : "—"}`);
    if (node.kind === "Cookie") put(`Seen on: ${strings(node.attrs.seenOn).length} endpoint${strings(node.attrs.seenOn).length === 1 ? "" : "s"}`);
    if (node.kind === "Role") put(`Origin: ${typeof node.attrs.origin === "string" ? node.attrs.origin : "—"}${typeof node.attrs.rank === "number" ? ` · rank ${node.attrs.rank}` : ""}`);
    tail(node, description);
    return lines;
  }
  detailText(): string { return this.inspectorLines().map((line) => line.text).join("\n"); }
  /**
   * Presentation pass over the inspector: labels are muted, values keep the text colour, and the
   * words that decide what a record means (testing outcome, go-ahead, state change, matrix
   * cells) carry their semantic tone. Blocks are separated by a blank line. No text changes.
   */
  private readableInspector(lines: InspectorLine[]): InspectorLine[] {
    const LABEL = /^([A-Z][A-Za-z\- ]*?)(?: \(\d+\))?: /;
    const outcomeTone = (outcome?: string): WorkspaceTone => outcome === "confirmed" ? "m3" : outcome === "not-exploitable" ? "ok" : outcome === "inconclusive" ? "partial" : "unknown";
    const tickTone = (tick: string): WorkspaceTone => tick === "✓" ? "accent" : tick === "~" ? "partial" : "unknown";
    const muted = (text: string): WorkspaceSegment => ({ text, tone: "muted" });
    const out: InspectorLine[] = [];
    let stored = false;
    let table = "";
    let prose = false;
    const gap = () => { if (out.length && out[out.length - 1].text !== "") out.push({ text: "" }); };
    lines.forEach((line, index) => {
      const text = line.text;
      const extra = { ...(line.ref ? { ref: line.ref } : {}), ...(line.action ? { action: line.action, node: line.node } : {}) };
      if (text.startsWith("▌")) { out.push(line); stored = /^▌Stored/.test(text); table = ""; prose = false; return; }
      if (!text.trim()) { gap(); prose = false; return; }
      if (stored) { out.push({ ...extra, text, segments: [muted(text)] }); return; }
      if (text === "Why:" || text === "Try:") {
        gap(); out.push({ ...extra, text, segments: [{ text, tone: "accent" }] }); table = ""; prose = false; return;
      }
      const indented = text.startsWith("  ");
      const nextIndented = lines[index + 1]?.text.startsWith("  ") ?? false;
      if (!indented && nextIndented) {
        // A list title: the rows under it carry their own colours.
        if (/^(Matrix \(\d+\)|Verdicts \(\d+\)):$/.test(text)) gap();
        out.push({ ...extra, text });
        table = /^(Matrix \(\d+\)|Member endpoints \(\d+\)):$/.test(text) ? "matrix" : /^Verdicts \(\d+\):$/.test(text) ? "verdicts" : "";
        prose = false;
        return;
      }
      if (indented) {
        const rest = text.slice(2);
        let segments: WorkspaceSegment[];
        if (rest.startsWith("↗")) segments = [{ text: "  ↗", tone: "accent" }, { text: rest.slice(1) }];
        else if (rest.startsWith("…") || rest.startsWith("—")) segments = [muted(text)];
        else if (table === "matrix") {
          const cell = /^(.+?): (ok|denied|~|\?)( — .*)?$/.exec(rest);
          segments = cell ? [muted(`  ${cell[1]}:`), { text: ` ${cell[2]}`, tone: CELL_TONE[cell[2] as keyof typeof CELL_TONE] }, muted(cell[3] ?? "")] : [{ text }];
        } else if (table === "verdicts") {
          const verdict = /^(\S+?): (confirmed|not-exploitable|inconclusive)(.*)$/.exec(rest);
          segments = verdict ? [muted(`  ${verdict[1]}:`), { text: ` ${verdict[2]}`, tone: outcomeTone(verdict[2]) }, muted(verdict[3])] : [{ text }];
        } else segments = [{ text }];
        out.push({ ...extra, text, segments });
        return;
      }
      const label = LABEL.exec(text);
      if (label) {
        const name = label[1];
        const head = label[0].trimEnd();
        // The matched prefix (`Label (n): `) is the label run; the value follows it.
        const value = text.slice(label[0].length);
        if (name === "Testing" || name === "Intended roles" || prose) gap();
        const link = line.ref ? "accent" : undefined;
        let segments: WorkspaceSegment[];
        if (name === "Marker") {
          const marker = /^(!!!|!!|!)/.exec(value);
          segments = [muted(head), marker ? { text: ` ${marker[1]}`, tone: markerTone(marker[1]) } : { text: ` ${value}`, tone: "unknown" }];
          if (marker) segments.push({ text: value.slice(marker[1].length) });
        } else if (name === "Testing") {
          // The first word carries the meaning: a verdict outcome, or a node's tick.
          const tick = /^[✓~○—]/.exec(value);
          const outcome = /^(confirmed|not-exploitable|inconclusive)\b/.exec(value);
          const lead = tick ?? outcome;
          segments = [muted(head), { text: ` ${lead ? lead[0] : value}`, tone: tick ? tickTone(tick[1]) : outcomeTone(outcome?.[1]) }];
          if (lead) segments.push({ text: value.slice(lead[0].length) });
        } else if ((name === "Needs go-ahead" || name === "State changing") && value === "yes") {
          segments = [muted(head), { text: ` ${value}`, tone: name === "Needs go-ahead" ? "partial" : "m3" }];
        } else if (name === "Scope" && value.includes("OUT OF SCOPE")) {
          segments = [muted(head), muted(` ${value}`)];
        } else segments = [muted(head), { text: ` ${value}`, tone: link }];
        out.push({ ...extra, text, segments });
        table = ""; prose = false;
        return;
      }
      // The stored text itself (why, try, a description): set in from the margin so it reads as a block.
      if (/^Route family/.test(text)) gap();
      const indentedText = `  ${text}`;
      out.push({ ...extra, text: indentedText, segments: [{ text: indentedText, ...(line.tone ? { tone: line.tone } : {}) }], indent: 2 });
      prose = true;
    });
    return out;
  }
  inspector(width: number): WorkspaceRow[] {
    const key = `${this.data.revision}:${this.selection}:${this.tab}:${this.roleIndex}:${this.matrixLevel}:${width}:${this.showOutOfScope}:${[...this.inspectorMore].join(",")}`;
    if (this.inspectorCache?.key === key) return this.inspectorCache.rows;
    const rows: WorkspaceRow[] = [];
    this.readableInspector(this.inspectorLines()).forEach((line, i) => {
      const extra = { ...(line.ref ? { ref: line.ref } : {}), ...(line.action ? { action: line.action, node: line.node } : {}) };
      const segments = line.segments ?? (line.tone ? [{ text: line.text, tone: line.tone }] : [{ text: line.text }]);
      for (const parts of wrapSegments(segments, width, line.indent ?? 0)) {
        rows.push({ id: `detail:${i}`, text: parts.map((part) => part.text).join(""), segments: parts, ...extra });
      }
    });
    this.inspectorCache = { key, rows };
    return rows;
  }
  copyText(idOnly = false): string {
    const ref = this.selection;
    const n = this.subject();
    if (idOnly) return this.selectedTip() ? `${this.selectedTip()!.onRef} ${this.selectedTip()!.ruleId}` : this.observations.get(ref ?? "")?.storedId ?? (n?.kind === "Endpoint" ? `${n.attrs.method} ${n.attrs.path}\n${n.id}` : n?.id ?? ref ?? "");
    return this.detailText();
  }

  // ---- view window, picks, keys -----------------------------------------------------------

  private rowsFor(panel: WorkspacePanel, view: WorkspaceView): WorkspaceRow[] {
    if (panel === "inspector") return this.inspector(view.inspectorWidth);
    return this.rows(panel, panel === "tree" ? view.treeWidth : view.mainWidth);
  }
  /** The rows a panel shows: a clamped cursor/offset and the slice that fits, with the exact remainder. */
  window(panel: WorkspacePanel, height: number, width = 40): { rows: WorkspaceRow[]; offset: number; total: number; remaining: number } {
    const rows = panel === "inspector" ? this.inspector(width) : this.rows(panel, width);
    const p = this.positions[panel];
    p.cursor = rows.length ? clamp(0, p.cursor, rows.length - 1) : 0;
    if (panel === "tree" && this.reveal) {
      const index = rows.findIndex((r) => r.ref === this.reveal);
      if (index >= 0) p.cursor = index;
      this.reveal = undefined;
    }
    if (panel === "main" && this.revealMain) {
      const index = rows.findIndex((r) => r.ref === this.revealMain);
      if (index >= 0) p.cursor = index;
      this.revealMain = undefined;
    }
    if (panel === "main" && this.tab === "Graph" && this.revealGraph) {
      const index = rows.findIndex((r) => r.stop && r.ref === this.graphFocus);
      if (index >= 0) {
        p.cursor = index;
        // Centred, so a tall neighbourhood shows relationships on both sides of the selection.
        p.offset = clamp(0, index - Math.floor(height / 2), Math.max(0, rows.length - height));
      }
      this.revealGraph = false;
    }
    p.offset = clamp(0, p.offset, Math.max(0, rows.length - height));
    if (p.cursor < p.offset) p.offset = p.cursor;
    if (p.cursor >= p.offset + height) p.offset = Math.max(0, p.cursor - height + 1);
    return { rows: rows.slice(p.offset, p.offset + height), offset: p.offset, total: rows.length, remaining: Math.max(0, rows.length - p.offset - height) };
  }
  private toggle(id: string): void {
    const set = id.startsWith("family:") ? this.familyExpanded : this.expanded;
    if (set.has(id)) set.delete(id); else set.add(id);
  }
  private runAction(row: WorkspaceRow): void {
    const node = row.node ?? row.id;
    switch (row.action) {
      case "graph-prev": this.graphNext(-1); return;
      case "graph-next": this.graphNext(1); return;
      case "group": case "toggle": this.toggle(node); return;
      case "more": this.inspectorMore.has(node) || node.startsWith("list:") ? this.inspectorMore.add(node) : this.fullyExpanded.add(node); return;
      case "tips-of": {
        if (row.node && this.nodes.has(row.node)) {
          this.bookmark();
          this.selectedFunctionality = this.nodes.get(row.node)!.kind === "Functionality" ? row.node : this.selectedFunctionality;
          this.selectedEndpoint = this.nodes.get(row.node)!.kind === "Endpoint" ? row.node : this.selectedEndpoint;
        }
        this.tipFilter = row.filter ?? "all";
        this.positions.main = { cursor: 0, offset: 0 };
        this.switchTab("Tips");
        return;
      }
      case "evidence-of": if (row.node && this.nodes.has(row.node)) { this.bookmark(); this.evidenceNode = row.node; this.positions.main = { cursor: 0, offset: 0 }; this.switchTab("Evidence"); } return;
      case "cell": if (row.role !== undefined) this.roleIndex = row.role; if (row.ref) this.select(row.ref); return;
      case "evidence-all": this.evidenceNode = undefined; return;
    }
  }
  private activate(row: WorkspaceRow | undefined, panel: WorkspacePanel): void {
    if (!row) return;
    if (row.action && row.action !== "cell") { this.runAction(row); return; }
    if (!row.ref) return;
    if (panel === "inspector") { this.follow(row.ref); return; }
    if (panel === "tree") { this.select(row.ref); return; }
    if (this.tab === "Graph") {
      if (this.tips.has(row.ref)) this.follow(row.ref);
      else if (row.ref === this.graphFocus) this.focus = "inspector";
      else this.drill(row.ref);
      return;
    }
    if (this.nodes.has(row.ref)) this.drill(row.ref);
    else { this.select(row.ref); this.focus = "inspector"; }
  }
  /** A click (or Enter) on `row`: the pick under `column` wins, then the row's first pick, then the row itself. */
  pick(panel: WorkspacePanel, index: number, row: WorkspaceRow, column?: number): void {
    this.focus = panel;
    this.positions[panel].cursor = index;
    if (panel === "tabs") { this.setTab(row.id as WorkspaceTab); return; }
    const pick = row.picks?.find((p) => column !== undefined && column >= p.x0 && column < p.x1) ?? row.picks?.[0];
    if (pick) {
      if (pick.action) { this.runAction({ ...row, action: pick.action, node: pick.node ?? row.node, filter: pick.filter, role: pick.role }); return; }
      if (pick.ref) { this.activate({ ...row, ref: pick.ref, action: undefined }, panel); return; }
    }
    if (row.action) { this.runAction(row); return; }
    if (row.ref) this.activate(row, panel);
  }
  private moveVertical(delta: number, view: WorkspaceView): void {
    const panel = this.focus;
    const p = this.positions[panel];
    if (panel === "tabs") { if (delta > 0) this.focus = "main"; return; }
    const rows = this.rowsFor(panel, view);
    if (!rows.length) return;
    if (panel === "main" && this.tab === "Graph") {
      // The graph walks its boxes in reading order and never re-centres on a cursor move.
      const stops: number[] = [];
      rows.forEach((r, i) => { if (r.stop) stops.push(i); });
      let target: number | undefined;
      if (delta > 0) target = stops.find((i) => i > p.cursor);
      else for (let i = stops.length - 1; i >= 0; i--) if (stops[i] < p.cursor) { target = stops[i]; break; }
      if (target === undefined) return;
      p.cursor = target;
      const row = rows[target];
      if (row?.ref) this.select(row.ref);
      return;
    }
    const here = rows[p.cursor];
    // Arriving in a list, the first arrow lands on the row under the cursor; the next ones move.
    if (here?.ref && here.ref !== this.selection && !here.action) { this.select(here.ref); return; }
    const next = clamp(0, p.cursor + delta, rows.length - 1);
    p.cursor = next;
    const row = rows[next];
    if (row?.ref && panel !== "inspector") this.select(row.ref);
    if (panel === "main") this.tabPositions.set(this.tab, { ...p });
  }
  private moveGraphColumn(delta: number, view: WorkspaceView): void {
    this.rows("main", view.mainWidth);
    const canvas = this.graphCanvas;
    if (!canvas) return;
    const current = canvas.boxes.find((b) => b.ref === this.selection) ?? canvas.boxes.find((b) => b.root);
    if (!current) return;
    const candidates = canvas.boxes.filter((b) => (delta > 0 ? b.x > current.x : b.x < current.x));
    if (!candidates.length) return;
    const nearest = candidates.reduce((best, b) => (Math.abs(b.anchor - current.anchor) < Math.abs(best.anchor - current.anchor) ? b : best));
    this.positions.main.cursor = canvas.top + nearest.anchor;
    this.select(nearest.ref);
  }
  key(key: WorkspaceKey, view: Partial<WorkspaceView> = {}): HostAction | undefined {
    const v: WorkspaceView = { ...DEFAULT_VIEW, ...view };
    const name = key.name.toLowerCase();
    if (this.searching) {
      if (name === "escape" || name === "esc" || name === "enter" || name === "return") this.searching = false;
      else if (name === "backspace") this.setQuery([...this.query].slice(0, -1).join(""));
      else if (!key.ctrl && !key.meta) {
        const text = key.sequence ?? (key.name.length === 1 ? key.name : "");
        if (text && !/[\x00-\x1f\x7f]/.test(text)) this.setQuery(this.query + text);
      }
      return;
    }
    if (key.ctrl || key.meta) return;
    if (name === "/" || key.sequence === "/") { this.searching = true; return; }
    if (name === "escape" || name === "esc") return this.back() ? undefined : "targets";
    if (name === "tab") {
      const panels = v.panels;
      this.focus = panels[(panels.indexOf(this.focus) + (key.shift ? panels.length - 1 : 1)) % panels.length];
      return;
    }
    if (name === "up" || name === "down") { this.moveVertical(name === "up" ? -1 : 1, v); return; }
    if (name === "left" || name === "right") {
      const delta = name === "left" ? -1 : 1;
      if (this.focus === "tabs") this.setTab(SURFACE_TABS[(SURFACE_TABS.indexOf(this.tab) + delta + SURFACE_TABS.length) % SURFACE_TABS.length]);
      else if (this.focus === "tree") {
        const row = this.rows("tree", v.treeWidth)[this.positions.tree.cursor];
        if (row?.branch) { const id = row.node ?? row.ref; if (id) { if (delta > 0) this.expanded.add(id); else this.expanded.delete(id); } }
      } else if (this.focus === "main" && this.tab === "Matrix") { if (this.data.roles.length) this.roleIndex = clamp(0, this.roleIndex + delta, this.data.roles.length - 1); }
      else if (this.focus === "main" && this.tab === "Graph") this.moveGraphColumn(delta, v);
      return;
    }
    if (name === "pageup" || name === "pagedown") {
      const panel = this.focus;
      if (panel === "tabs") return;
      const rows = this.rowsFor(panel, v);
      const p = this.positions[panel];
      p.cursor = clamp(0, p.cursor + (name === "pageup" ? -1 : 1) * v.height, Math.max(0, rows.length - 1));
      if (panel === "main") this.tabPositions.set(this.tab, { ...p });
      return;
    }
    if (key.sequence === "[" || key.sequence === "]" || name === "[" || name === "]") {
      if (this.tab === "Graph") this.graphNext(key.sequence === "[" || name === "[" ? -1 : 1);
      return;
    }
    if (name === "enter" || name === "return") {
      if (this.focus === "tabs") { this.focus = "main"; return; }
      this.activate(this.rowsFor(this.focus, v)[this.positions[this.focus].cursor], this.focus);
      return;
    }
    if (name === "space" || name === " ") {
      if (this.focus === "inspector" || this.focus === "tabs") return;
      const row = this.rowsFor(this.focus, v)[this.positions[this.focus].cursor];
      if (row?.action === "toggle" || row?.action === "group") this.toggle(row.node ?? row.id);
      else if (this.focus === "tree" && row?.branch) this.toggle(row.node ?? row.ref ?? row.id);
      return;
    }
    const raw = key.sequence ?? key.name;
    const char = key.shift ? raw.toUpperCase() : raw;
    switch (char) {
      case "g": this.setTab("Graph"); break;
      case "t": this.setTab("Tips"); break;
      case "m": this.setTab("Matrix"); break;
      case "e": this.setTab("Evidence"); break;
      case "?": this.setTab("Legend"); break;
      case "O": this.setTab("Overview"); break;
      case "E": this.setTab("Endpoints"); break;
      case "s": this.toggleScope(); break;
      case "f": return "filter";
      case "S": return this.tab === "Endpoints" ? "sort" : "filter";
      case "v": this.matrixLevel = this.matrixLevel === "functionalities" ? "endpoints" : "functionalities"; this.roleOffset = 0; break;
      case "b": this.groupFamilies = !this.groupFamilies; break;
      case "w": this.focus = "tree"; break;
      case "i": this.focus = "inspector"; break;
      case "y": return "copy";
      case "c": return "copy-id";
      case "r": return "refresh";
      case "q": return "quit";
      case "o": return "ops";
      case "a": return "additions";
    }
    return undefined;
  }
}

export const createSurfaceWorkspace = (data: SurfaceWorkspacePayload): SurfaceWorkspaceModel => new SurfaceWorkspaceModel(data);
