/**
 * Surface view model (design §7.9): the PURE state machine the /surface route drives.
 * Four screens over the five surface rpc payloads — the target picker, the outline
 * (pages › functionalities › endpoints as tables grouped by resource, expand/collapse
 * down to a group), the leads in tip order and the functionality × role matrix — plus
 * the lazy inspector, list windowing, and the inputs of the prompts the route hands the
 * agent (surface-agent.ts builds them).
 * No OpenTUI import; the rpc is reached only through `SurfaceDeps`, and nothing is
 * ever sent to a target from here: like the sibling models it reduces payloads and
 * key events to renderable state.
 *
 * Honesty rulings pinned here:
 * - `total` is the unwindowed row count and `rows` its window (`windowOffset` is the
 *   index of rows[0]); `selected` is absolute, so a cap is never hidden by scrolling.
 * - The inspector prints every cap as `… +N more` off the exact total, a missing note
 *   as `—`, and an out-of-scope node says so — and never becomes a tip to test.
 * - A failure is state, never a throw: unavailable lands in `unavailable`, a miss in
 *   `notice` (the inspector shows its own).
 * - A read-only target — a snapshot written by a newer closegraph — opens with empty
 *   rows and says why in the footer, for as long as it is on screen.
 * - A response for a screen that is no longer current is dropped: `loadSeq` guards the
 *   target screens, `detailSeq` the inspector (two quick opens land on the last asked).
 *   `whenSettled()` waits only for the loads that can still land.
 * - The inspector loads lazily: on `open`, and only while it is shown does a moved
 *   selection load — never on an arrow key with the inspector hidden.
 * - The inspector's lines are wrapped in the model, to the panel's text width
 *   (`INSPECTOR_W - 4` terminal columns): nothing it shows is cut by the panel, and a
 *   continuation line carries the `ref` of the line it continues, so a wrapped tip,
 *   verdict or wire is still one click target. Its title is clipped with `…`.
 * - The ops menu loads the focus node's detail when it opens and none is on hand:
 *   explain is built from it — `undefined` while it loads, never the focus line and
 *   the ask alone. A hidden inspector stays hidden, and a refresh drops what it held.
 * - A tip's evidence is never padded: neither a lead row nor a detail's tip row carries
 *   the ids a tip rests on, so a test-tip prompt built here cites none.
 * - `t` is verdict-aware. A confirmed lead is never tested again by a key: `t` on one
 *   injects nothing and the footer says it was tested; with nothing else to test it says
 *   how to pick a tip and how many leads are still open. A tip tested without an answer
 *   is tested again with that verdict in the prompt, and a node is tested by its first
 *   tip still open — the ten the inspector shows, then its own leads beyond them (`leads`
 *   is uncapped; in tip order, since the cap keeps the first ten).
 * - `a` is the same pick with what the analyst adds (`additions` in the prompt's input) —
 *   no way round the verdict rule: a confirmed lead, or no pick, gets `t`'s notice and
 *   no prompt.
 * - The list's own keys (`h`, `l`, `space`, `c`, `1`–`3`) act only while the list owns
 *   the keys. The banner's leads are the open ones (a confirmed lead is a finding).
 * - The outline reads as tables. An owner's endpoints are columns measured against each
 *   other (method, path, role cells, then the params); where two or more sit on one
 *   resource — the path up to its first `{…}` — they sit under a header that `space`
 *   folds. The endpoints no functionality calls are the outline's last group: a header
 *   with the rpc's exact count, its cards beneath, and `… +N more` if the count
 *   exceeds them.
 * - A tick says what was tested, and every row with a tip beneath it wears one — a
 *   tested row and an untested one never look alike: `✓` every tip of the row carries
 *   an answer, `~` some tested, or tested without one, tips still open, `○` tips there
 *   and none tested yet; blank only where no tip sits. A group's and a functionality's
 *   tick sum their rows', and a tick never takes the marker's colour: the marker is
 *   what to look at, the tick is what was done about it.
 * - The cards are the analyst's choice (`c`), never a layout the cursor flips into:
 *   from 80 columns, on the outline, around the selected row inside an open page. While
 *   they are on and undrawn, the footer says why.
 */
import type {
  SurfaceDetailPayload,
  SurfaceEndpointCard,
  SurfaceFunctionalityRow,
  SurfaceLead,
  SurfaceMarker,
  SurfaceNotFoundPayload,
  SurfaceOverviewPayload,
  SurfacePagePayload,
  SurfaceTargetRow,
  SurfaceTargetsPayload,
  SurfaceTipRow,
  SurfaceVerdictOutcome,
  UnavailablePayload,
} from "../../rpc/index.js";
import { intendedLine, scopeRuleLine } from "../surface/render.js";
import { buildRepeaterPrompt, buildSurfaceExplainPrompt, buildTestTipPrompt, type TestTipInput } from "./surface-agent.js";
import { IDE_THEME } from "./ide-theme.js";
import { INSPECTOR_W } from "./ide-model.js";
import { columnWidthOf } from "./text-width.js";

export type SurfaceScreen = "targets" | "outline" | "leads" | "matrix";

export type SurfaceAction =
  | "up" | "down" | "left" | "right" | "open" | "expand" | "cyclePanel" | "toggleInspector" | "palette" | "cards"
  | "screenOutline" | "screenLeads" | "screenMatrix" | "testTip" | "testTipWithAdds" | "ops" | "refresh" | "help" | "back" | "quit";

/**
 * The surface's keys — the IDE's wherever the meaning matches. `palette`, `testTip`,
 * `testTipWithAdds` and `quit` are the route's to act on; `dispatch` accepts them so
 * that one keymap covers the whole screen.
 */
export const SURFACE_KEYMAP: Record<SurfaceAction, string[]> = {
  up: ["up", "k"],
  down: ["down", "j"],
  left: ["left", "h"],
  right: ["right", "l"],
  open: ["enter", "return"],
  expand: ["space"],
  cyclePanel: ["tab"],
  toggleInspector: ["i"],
  palette: ["p"],
  cards: ["c"],
  screenOutline: ["1"],
  screenLeads: ["2"],
  screenMatrix: ["3"],
  testTip: ["t"],
  testTipWithAdds: ["a"],
  ops: ["o"],
  refresh: ["r"],
  help: ["?"],
  back: ["escape", "esc"],
  quit: ["q"],
};

/** What the model reads. Every failure is a typed payload, as the surface rpc handlers answer. */
export interface SurfaceDeps {
  targets(): Promise<SurfaceTargetsPayload | UnavailablePayload>;
  overview(target: string): Promise<SurfaceOverviewPayload | SurfaceNotFoundPayload | UnavailablePayload>;
  page(target: string, ref: string): Promise<SurfacePagePayload | SurfaceNotFoundPayload | UnavailablePayload>;
  detail(target: string, ref: string): Promise<SurfaceDetailPayload | SurfaceNotFoundPayload | UnavailablePayload>;
}

export interface SurfaceRow {
  /** The ref `surfaceDetail` opens for this row; absent on a target row and the matrix header. */
  ref?: string;
  text: string;
  marker?: SurfaceMarker;
  /** What was tested on the row's node — or, for a group, on the nodes under it. */
  tick?: SurfaceTick;
  /** Out of scope: recorded, never a lead to test. */
  dim?: boolean;
  /** Outline: 0 page · 1 functionality · 2 endpoint; 0 everywhere else. */
  depth: number;
  expandable?: boolean;
  expanded?: boolean;
}

export interface SurfaceState {
  screen: SurfaceScreen;
  /** The open target; absent on the target picker. */
  target?: string;
  title: string;
  /** The header's counts line. */
  banner: string;
  /** The window of rows starting at `windowOffset`. */
  rows: SurfaceRow[];
  /** Absolute index into the unwindowed rows — the highlighted row is `rows[selected - windowOffset]`. */
  selected: number;
  windowOffset: number;
  /** The row count before windowing. */
  total: number;
  /** The panel that owns the keys. */
  panel: "list" | "inspector";
  panelIndex: 0 | 1;
  /**
   * All the inspector's lines, each soft-wrapped to the panel's text width (a continuation carries its line's `ref`);
   * the route shows `lines.slice(scroll, scroll + height)`. A line's `ref` is the node it opens — except one whose
   * `jump` is set: a wire, whose ref is another row of the outline, to jump to.
   */
  inspector?: { title: string; lines: { text: string; ref?: string; dim?: boolean; jump?: true }[]; scroll: number; height: number };
  /**
   * The ref of the node whose detail the inspector shows — present exactly when `inspector`
   * is, from its `loading…` line on through an error line. It is what the agent prompts are
   * about while the inspector has the keys (`panel === "inspector"`); otherwise the selected
   * row is.
   */
  inspectorRef?: string;
  help?: { title: string; lines: string[] };
  opsOpen?: boolean;
  /** `cards` while the cards are on (`c`), the window is wide enough and the selection sits inside an open page; `outline` otherwise — the footer says why where cards are on and still not drawn. */
  layout: "cards" | "outline";
  cards?: { page: SurfacePagePayload; selectedRef?: string };
  unavailable?: string;
  /** A footer line: the last action's miss, or — while there is none — why a read-only target shows nothing. */
  notice?: string;
}

/**
 * The surface's own marker → colour, never the graph's `markerBucket` (there `!` is
 * the medium bucket and `!!` warns): `!!!` an open role gap or a confirmed tip is
 * riskHigh, `!!` an evidence-backed tip is riskMedium, `!` a name-based tip is amber,
 * `` nothing open — or no marker at all — is plain text.
 */
export function markerColor(marker: SurfaceMarker | undefined): string {
  if (marker === "!!!") return IDE_THEME.riskHigh;
  if (marker === "!!") return IDE_THEME.riskMedium;
  if (marker === "!") return IDE_THEME.amber;
  return IDE_THEME.text;
}

/**
 * The tested tick: `done` — every tip was tested, each with an answer; `partial` — some were,
 * and tips are still open (untested, or tested without an answer); `todo` — tips sit beneath
 * the row and none was tested yet. Every row with a tip beneath it wears one of the three: a
 * tested row and an untested one never look alike.
 */
export type SurfaceTick = "done" | "partial" | "todo";

/** The list's marker column: the 4-wide marker, then the tick. */
export const MARKER_W = 5;

/** The tick's column: `✓` done, `~` partial, `○` to test, a space where no tip sits beneath the row. */
export function tickGlyph(tick: SurfaceTick | undefined): string {
  return tick === "done" ? "✓" : tick === "partial" ? "~" : tick === "todo" ? "○" : " ";
}

/** The tick's colour — a state of testing, never the marker's risk colour: answered tips are green, a partly tested node amber, an untested one muted. */
export function tickColor(tick: SurfaceTick | undefined): string {
  return tick === "done" ? IDE_THEME.green : tick === "partial" ? IDE_THEME.amber : tick === "todo" ? IDE_THEME.textMuted : IDE_THEME.text;
}

/** ` { tick }` only when there is one: a row never carries an undefined-valued key. */
const ticked = (tick: SurfaceTick | undefined): { tick?: SurfaceTick } => (tick === undefined ? {} : { tick });

/** What the tips beneath one row — or of a group's rows — add up to: none beneath, to test, every tip tested with an answer, or some. */
function tickOf(rows: readonly { tips: number; tested: number; open: number }[]): SurfaceTick | undefined {
  const total = (field: "tips" | "tested" | "open"): number => rows.reduce((n, row) => n + row[field], 0);
  if (total("tips") === 0) return undefined;
  return total("tested") === 0 ? "todo" : total("open") === 0 ? "done" : "partial";
}

/** The tick of a lead: a verdict that is an answer — confirmed, or not exploitable — is `done`; one that left it open is `partial`; an untested tip is to test. */
const verdictTick = (outcome: SurfaceVerdictOutcome | undefined): SurfaceTick => (outcome === undefined ? "todo" : outcome === "inconclusive" ? "partial" : "done");

const STRONGEST_FIRST: readonly SurfaceMarker[] = ["!!!", "!!", "!"];

/** The strongest of some markers — a group's is its most severe member's. */
const strongestMarker = (markers: readonly SurfaceMarker[]): SurfaceMarker => STRONGEST_FIRST.find((marker) => markers.includes(marker)) ?? "";

/**
 * The resource an endpoint sits on: its path up to the first `{…}` segment — `/users`
 * for `/users/{id}` and for `/users/{id}/roles`. A path with no such segment is a
 * resource of its own.
 */
const resourceOf = (path: string): string => path.split("/{", 1)[0]!;

/** A resource group's key in the fold set: the owner it sits under, and the resource. */
const resourceKey = (owner: string, resource: string): string => JSON.stringify([owner, resource]);
/** The owner of the endpoints no functionality calls in that set — under no functionality, a group of their own. */
const UNMAPPED_OWNER = "endpoints no functionality calls";

/** Terminal rows the route's chrome takes before the list: the title, the banner, the footer. The route reads this one — it keeps no copy to drift. */
export const CHROME_ROWS = 4;
/** The inspector panel's two border rows (tui's PanelBox draws its title inside the top one). */
const INSPECTOR_BORDER_ROWS = 2;
/**
 * The inspector's text width: the panel is `INSPECTOR_W` columns wide, and its two borders
 * with a pad column each side take four — the IDE inspector's own margin (`DESCRIBE_WRAP_W`
 * in ide-model.ts). Measured in terminal columns (text-width.ts), the measure the route
 * clips list rows by.
 */
const INSPECTOR_TEXT_W = INSPECTOR_W - 4;
/** Narrowest terminal that draws the cards; below it the outline list stands in, and the footer says so. */
const CARDS_MIN_WIDTH = 80;
/** Evidence ids the inspector lists; the exact remainder is counted below them. */
const EVIDENCE_SHOWN = 10;
/** The narrowest role column of the matrix. */
const MIN_ROLE_WIDTH = 6;
/** The matrix's top-left cell. The first column fits it as well as the widest name, plus the gutter. */
const MATRIX_CORNER = "Functionality";
const OUT_OF_SCOPE = " (out of scope)";
/** An empty picker is a fact about the store, never a silent blank screen. */
const NO_TARGETS = "no targets recorded yet";
/** What `t` says on the picker: no target is open, so there is no lead count to print and no inspector to open. */
const PICKER_TIP_NOTICE = "no tip selected — open a target first";
/**
 * What every surface tool says about a read-only handle — `NEWER_SNAPSHOT_MESSAGE` in
 * surface-service.ts, copied rather than imported: that module reads snapshots from
 * disk, and a view module stays pure. A test pins the two equal.
 */
const READ_ONLY_NOTICE = "snapshot written by a newer closegraph — upgrade";

const DEFAULT_DIMS = { width: 80, height: 24 };

/**
 * Every line fits the overlay at the default 80 columns — 76, after the screen's and the
 * overlay's padding. A longer line word-wraps inside its single row and loses its last word;
 * a test pins the width.
 */
const HELP: { title: string; lines: string[] } = {
  title: "SURFACE KEYS",
  lines: [
    "[j/k] move · [enter] open in the inspector · [space] [h/l] collapse · expand",
    "[tab] list ↔ inspector · [i] inspector · [p] palette · [r] refresh",
    "[1] outline · [2] leads · [3] matrix · [t] test tip · [a] test + additions",
    // the matrix is the one screen without an inspector beside it (the TUI keeps its whole width for the role columns)
    "matrix: no inspector beside it · [enter] opens the row on the outline",
    "matrix: [i] shows the inspector on the outline · [tab] does nothing",
    "[o] ops: Repeater · explain · custom · [esc] back · [?] help · [q] quit",
    "back: inspector → list · leads/matrix → outline · outline → targets",
    "markers  !!! role gap or confirmed · !! evidence-backed · ! name-based tip",
    // the cards are the analyst's choice: the list is the layout, and the footer says why the cards stand in
    "cards  [c] the open page's endpoints as cards — drawn from 80 columns",
    "ticks  ✓ every tip tested with an answer · ~ some tested, tips still open",
    "       ○ tips there, none tested yet · blank = no tip to test",
    "groups  endpoints by resource · last group: endpoints no functionality calls",
    "cells  ok · denied · ~ partial · ? = never exercised as that role, no error",
    "adds  [a] the tip's test with what you type — nothing typed, nothing sent",
    "… +N more = capped, N exact · — = nothing recorded · dim = out of scope",
  ],
};

/** One list row and what it was built from: what `open` follows, what `expand` folds, and which page a row sits under. */
type Item =
  | { kind: "target"; target: string }
  | { kind: "header" }
  | { kind: "page"; ref: string }
  /** The outline's last group — the endpoints no functionality calls, a group and not a node — and the cap row beneath it. */
  | { kind: "unmapped" }
  | { kind: "functionality"; ref: string; pageRef: string }
  /** Endpoints of one owner that share a resource: a fold, not a node. */
  | { kind: "resource"; owner: string; resource: string }
  | { kind: "endpoint"; ref: string; pageRef?: string }
  | { kind: "lead"; ref: string; lead: SurfaceLead };

/** The inspector's content for the last ref it was asked for. */
type InspectorData =
  | { ref: string; status: "loading" }
  | { ref: string; status: "error"; message: string }
  | { ref: string; status: "ready"; payload: SurfaceDetailPayload };

type InspectorLine = { text: string; ref?: string; dim?: boolean; jump?: true };

/** What the agent prompts are about: a node by ref, with its detail when loaded and its lead when the analyst picked one. */
interface Focus {
  ref: string;
  detail?: SurfaceDetailPayload;
  lead?: SurfaceLead;
}

/** What `t` finds: the prompt to inject, or the footer line that says why there is none. */
type TestPick = { prompt: string } | { notice: string };

/**
 * A load in flight, with the counters it started under. One that a newer screen or
 * inspector load has superseded can no longer land (its answer is dropped), so
 * `whenSettled()` does not wait for it — a slow `surfaceTargets` never holds back the
 * repaint of a deep-linked target whose own overview is already on screen.
 */
interface Flight {
  promise: Promise<void>;
  kind: "screen" | "page" | "detail";
  seq: number;
  detail: number;
}

/** The ref a row opens with `surfaceDetail` — absent for a target row, the matrix header, and a group of endpoints, which are no node. */
function rowRef(item: Item | undefined): string | undefined {
  return item !== undefined && "ref" in item ? item.ref : undefined;
}

/** A row's text with the scope flag said out loud: an out-of-scope row is dimmed and says so. */
function scoped(text: string, outOfScope: boolean): { text: string; dim?: boolean } {
  return outOfScope ? { text: `${text}${OUT_OF_SCOPE}`, dim: true } : { text };
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The method column of an endpoint table: the widest standard method, `DELETE`, `PATCH`. */
const METHOD_W = 6;

/** `<role> <cell>` per recorded role — the matrix screen's own cells, without the statuses the inspector's roles line has; `—` when no role was recorded. */
const endpointCells = (endpoint: SurfaceEndpointCard): string =>
  endpoint.matrix.length === 0 ? "—" : endpoint.matrix.map(({ role, cell }) => `${role} ${cell}`).join(" · ");

/** The methods of one path in the order a reader expects — read before write, the rare ones last. */
const METHOD_ORDER = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const methodRank = (method: string): number => (METHOD_ORDER.includes(method) ? METHOD_ORDER.indexOf(method) : METHOD_ORDER.length);

/** The widths of the columns a table's rows share: its path and its role cells. */
function tableWidths(cards: readonly SurfaceEndpointCard[]): { pathW: number; cellsW: number } {
  const widest = (texts: string[]): number => Math.max(0, ...texts.map((text) => text.length));
  return { pathW: widest(cards.map((card) => card.path)), cellsW: widest(cards.map(endpointCells)) };
}

/** One owner's endpoints — a functionality's, or the endpoints no functionality calls — by path, then by method. */
function endpointRows(cards: readonly SurfaceEndpointCard[]): SurfaceEndpointCard[] {
  return [...cards].sort((a, b) => byText(a.path, b.path) || methodRank(a.method) - methodRank(b.method) || byText(a.method, b.method));
}

/** An endpoint as a table row: its method, its path, its role cells — each padded to its table's column — then its params, `—` when none is recorded. */
function endpointText(endpoint: SurfaceEndpointCard, widths: { pathW: number; cellsW: number }): string {
  const params = endpoint.params.length === 0 ? "—" : endpoint.params.map((p) => p.name).join(", ");
  return `${[endpoint.method.padEnd(METHOD_W), endpoint.path.padEnd(widths.pathW), endpointCells(endpoint).padEnd(widths.cellsW)].join("  ")}  ${params}`;
}

/** ` [on <ref>]` when a tip or a verdict sits on another node than the one inspected: a functionality rolls up its endpoints', and each says which — the query tool's own convention. Nothing on the node's own. */
const onSuffix = (onRef: string, inspected: string): string => (onRef === inspected ? "" : ` [on ${onRef}]`);

/** `<marker> <technique> — <why>`, as the explain prompt shows a tip: what it is and what it rests on. */
function tipText(tip: Pick<SurfaceTipRow, "marker" | "technique" | "why">, onRef: string, inspected: string): string {
  return `${tip.marker} ${tip.technique} — ${tip.why}${onSuffix(onRef, inspected)}`;
}

/**
 * The inspector's tip line: the explain prompt's, then what to attempt and its CWE
 * (the query tool's own line), ending in the rule a verdict names — as the report's
 * lead lines do: `t` puts that id in the prompt, and the line says which it is.
 */
function inspectorTipText(tip: SurfaceTipRow, inspected: string): string {
  const cwe = tip.cwe === undefined ? "" : ` (${tip.cwe})`;
  return `${tip.marker} ${tip.technique} — ${tip.why} → ${tip.try}${cwe}${onSuffix(tip.onRef, inspected)} (${tip.ruleId})`;
}

/** `tested: <outcome> — <note>`: a stored verdict in the view's words, the note `—` when none was given. */
const testedText = (outcome: SurfaceVerdictOutcome, note: string | undefined): string => `tested: ${outcome} — ${note ?? "—"}`;

/** `wired to (N): <ref>, <ref>` — the query tool's line for a functionality's wiring, off the payload's structured list: the explain prompt's fact (the inspector lists the wires one per line instead, each a jump). */
const wiredToLine = (wiredTo: NonNullable<SurfaceDetailPayload["wiredTo"]>): string => `wired to (${wiredTo.length}): ${wiredTo.map((wire) => wire.ref).join(", ")}`;

/**
 * One lead or tip row as the prompt's input — the fields the two row kinds share; the subject is passed in, since a lead names it `ref` and a detail's tip `onRef`. What the analyst adds rides along when they added something.
 */
function tipInput(base: Pick<TestTipInput, "target" | "scope" | "roles" | "evidence">, tip: SurfaceLead | SurfaceTipRow, ref: string, additions?: string): TestTipInput {
  return {
    ...base,
    ref,
    ruleId: tip.ruleId,
    technique: tip.technique,
    why: tip.why,
    try: tip.try,
    ...(tip.cwe === undefined ? {} : { cwe: tip.cwe }),
    ...(tip.outcome === undefined ? {} : { tested: { outcome: tip.outcome, ...(tip.note === undefined ? {} : { note: tip.note }) } }),
    stateChanging: tip.stateChanging,
    needsGoAhead: tip.needsGoAhead,
    ...(additions === undefined ? {} : { additions }),
  };
}

/** A ref the page or detail rpc could not open — a bare path that matched several endpoints names them. */
function refMiss(ref: string, miss: SurfaceNotFoundPayload): string {
  return miss.ambiguous.length > 0 ? `ambiguous: ${ref} — did you mean ${miss.ambiguous.join(", ")}` : `not found: ${ref}`;
}

/** A target the overview rpc does not know — it names the targets that do exist. The route's palette bridge words its miss the same way (one sentence for one fact). */
export function targetMiss(target: string, miss: SurfaceNotFoundPayload): string {
  return miss.suggestions.length > 0 ? `unknown target: ${target} — targets: ${miss.suggestions.join(", ")}` : `unknown target: ${target}`;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Untested, or tested without an answer — the tips engine's own definition of an open tip. */
function isOpenTip(tip: Pick<SurfaceTipRow, "outcome">): boolean {
  return tip.outcome === undefined || tip.outcome === "inconclusive";
}

/** `<n> <noun>` with the noun in its singular exactly when there is one: `1 lead` · `2 leads` · `0 leads` (a known zero keeps the plural). */
const count = (n: number, singular: string, plural: string): string => `${n} ${n === 1 ? singular : plural}`;

/** The keys that act on the list — its tree, its layout and its screens. While the inspector owns the keys they change nothing: the analyst is not looking at the list. */
const LIST_KEYS: readonly SurfaceAction[] = ["left", "right", "expand", "cards", "screenOutline", "screenLeads", "screenMatrix"];

/**
 * One inspector line soft-wrapped to the panel's text width, in terminal columns: as
 * much as fits, broken at the last space that has a word before it; a word wider than
 * the line is split where the line ends — a wide character never across the edge, a
 * combining mark never off its base. A line that fits is returned as it is, indent and
 * all (the IDE inspector's rule, ide-model.ts `wrapText`).
 */
function wrapLine(text: string): string[] {
  const lines: string[] = [];
  let rest = [...text];
  while (columnWidthOf(rest.join("")) > INSPECTOR_TEXT_W) {
    // what fits: code points while the columns last
    let cut = 0;
    let used = 0;
    while (cut < rest.length) {
      const columns = columnWidthOf(rest[cut]!);
      if (used + columns > INSPECTOR_TEXT_W) break;
      used += columns;
      cut++;
    }
    let space = cut - 1;
    while (space >= 0 && rest[space] !== " ") space--;
    // the break: that space when a word precedes it, else where the line ends — always past the first character, so the loop ends
    const at = Math.max(1, space >= 0 && rest.slice(0, space).some((char) => char !== " ") ? space : cut);
    lines.push(rest.slice(0, at).join(""));
    // the next line starts at its first character, past the space the break was made at
    let next = at;
    while (next < rest.length && rest[next] === " ") next++;
    rest = rest.slice(next);
  }
  if (rest.length > 0 || lines.length === 0) lines.push(rest.join(""));
  return lines;
}

/** A title too wide for the panel's text width, cut where a character would straddle and ended with `…`; one that fits, as it is. */
function ellipsize(text: string): string {
  if (columnWidthOf(text) <= INSPECTOR_TEXT_W) return text;
  let kept = "";
  for (const char of text) {
    if (columnWidthOf(kept + char) + 1 > INSPECTOR_TEXT_W) break; // the ellipsis takes the last column
    kept += char;
  }
  return `${kept}…`;
}

export function createSurfaceModel(deps: SurfaceDeps) {
  let dims = { ...DEFAULT_DIMS };
  let screen: SurfaceScreen = "targets";
  let target: string | undefined;
  let targetsLoaded = false;
  let targetRows: SurfaceTargetRow[] = [];
  let overview: SurfaceOverviewPayload | undefined;
  /** Open pages by ref; `pages` holds the payload each one loaded (a refresh fetches them again). */
  const expandedPages = new Set<string>();
  const loadingPages = new Set<string>();
  const pages = new Map<string, SurfacePagePayload>();
  /** Functionalities whose endpoint rows are folded away while their page is open. */
  const folded = new Set<string>();
  /** Endpoint groups — a resource under one owner — whose rows are folded away under their header. */
  const foldedResources = new Set<string>();
  /** Whether the outline's last group — the endpoints no functionality calls — is open, its endpoints listed under it. */
  let unmappedOpen = false;
  let items: Item[] = [];
  let rows: SurfaceRow[] = [];
  /** Each screen keeps its own cursor — an absolute index into that screen's rows. */
  const cursor: Record<SurfaceScreen, number> = { targets: 0, outline: 0, leads: 0, matrix: 0 };
  let panel: "list" | "inspector" = "list";
  /** False until the analyst asks for the cards: until then the outline is the list at every width. */
  let cardsOn = false;
  /** False until the analyst opens the inspector: until then a moved selection loads nothing. */
  let inspectorShown = false;
  let inspector: InspectorData | undefined;
  let inspScroll = 0;
  let helpOpen = false;
  let opsOpen = false;
  let unavailable: string | undefined;
  let notice: string | undefined;
  /** Screen loads (the targets, a target's overview) bump this: a page or detail answer from a screen left behind is dropped. */
  let loadSeq = 0;
  /** Every inspector load bumps this — two quick opens land on the last one asked for. */
  let detailSeq = 0;
  const inFlight = new Set<Flight>();

  const maxRows = (): number => Math.max(1, dims.height - CHROME_ROWS);
  const selectedItem = (): Item | undefined => items[cursor[screen]];

  function add(item: Item, row: SurfaceRow): void {
    items.push(item);
    rows.push(row);
  }

  /** `<target> — <endpoints> endpoints, <functionalities> functionalities, <pages> pages, last ingest <time | never>`; a read-only target's zeros and its time are not known to this version, so it says so. */
  function targetText(t: SurfaceTargetRow): string {
    // a read-only target's last ingest belongs to a snapshot this version cannot read: unknown — `never` would claim its data is not there
    const ingest = t.readOnly === true ? "last ingest unknown (read-only)" : `last ingest ${t.lastIngest ?? "never"}`;
    return `${t.target} — ${t.endpoints} endpoints, ${t.functionalities} functionalities, ${t.pages} pages, ${ingest}`;
  }

  /**
   * The outline: each page row, then its functionalities in the overview's order, then — once
   * the page is open and the functionality unfolded — the endpoints the page payload lists
   * under it; and last, when there are any, the endpoints no functionality calls, which sit
   * under no page's rows.
   */
  function buildOutline(ov: SurfaceOverviewPayload): void {
    const byPage = new Map<string, SurfaceFunctionalityRow[]>();
    for (const fn of ov.functionalities) {
      const group = byPage.get(fn.pageRef);
      if (group === undefined) byPage.set(fn.pageRef, [fn]);
      else group.push(fn);
    }
    for (const page of ov.pages) {
      const open = expandedPages.has(page.ref) ? pages.get(page.ref) : undefined;
      // every table under the page shares one grid: the path and the role cells line up from one functionality's rows to the next's
      const widths = open === undefined ? undefined : tableWidths(open.functionalities.flatMap((f) => f.endpoints));
      add(
        { kind: "page", ref: page.ref },
        {
          ref: page.ref,
          depth: 0,
          marker: page.marker,
          ...ticked(tickOf([page])), // the overview's own tally of the tips beneath the page: there with the page closed, where the analyst lands
          expandable: true,
          expanded: expandedPages.has(page.ref), // open — its rows are there once the payload is (a refresh reloads it)
          ...scoped(`${page.name} — ${page.url} · ${page.functionalities} functionalities · ${page.endpoints} endpoints`, page.outOfScope),
        },
      );
      for (const fn of byPage.get(page.ref) ?? []) {
        const card = open?.functionalities.find((f) => f.ref === fn.ref);
        const foldable = card !== undefined && card.endpoints.length > 0;
        const unfolded = foldable && !folded.has(fn.ref);
        add(
          { kind: "functionality", ref: fn.ref, pageRef: page.ref },
          // what it does comes off the overview's own row: it reads the same with the page closed, before any card is on hand; `—` when nothing is recorded. Its tick is that row's tally too — the same set of tips its marker reads, endpoints' included
          { ref: fn.ref, depth: 1, marker: fn.marker, expandable: foldable, expanded: unfolded, ...ticked(tickOf([fn])), ...scoped(`${fn.name} — ${fn.description ?? "—"}`, fn.outOfScope) },
        );
        if (!unfolded || card === undefined) continue;
        addEndpoints({ ref: fn.ref, pageRef: page.ref }, card.endpoints, 2, widths);
      }
    }
    // the endpoints no functionality calls are on none of the rows above: they close the outline as a group of their own — a known zero prints no line
    const n = ov.counts.unmappedEndpoints;
    if (n > 0) {
      add({ kind: "unmapped" }, { depth: 0, ...groupRow(`${count(n, "endpoint", "endpoints")} no functionality calls`, ov.unmapped, unmappedOpen) });
      if (unmappedOpen) {
        addEndpoints({ ref: UNMAPPED_OWNER }, ov.unmapped, 1);
        // the rpc lists them all; a count over the cards on hand still says so — the cap's own idiom
        const hidden = n - ov.unmapped.length;
        if (hidden > 0) add({ kind: "unmapped" }, { text: `… +${hidden} more`, depth: 1, dim: true });
      }
    }
  }

  /**
   * A group's row — a resource's, or the endpoints no functionality calls: its text,
   * then how many tips its endpoints carry and how many are open (nothing when there
   * are none); the strongest marker of its members, and the tick of their testing
   * summed. A fold: `space` lists or hides what sits under it.
   */
  function groupRow(text: string, cards: readonly SurfaceEndpointCard[], expanded: boolean): Omit<SurfaceRow, "depth"> {
    const tips = cards.reduce((n, card) => n + card.tips, 0);
    return {
      text: `${text}${tips > 0 ? ` · ${count(tips, "tip", "tips")} · ${cards.reduce((n, card) => n + card.open, 0)} open` : ""}`,
      marker: strongestMarker(cards.map((card) => card.marker)),
      ...ticked(tickOf(cards)),
      expandable: true,
      expanded,
    };
  }

  /**
   * One owner's endpoints — a functionality's, or the endpoints no functionality calls —
   * as rows at `depth`: a table by path then method. Those on one resource (`resourceOf`)
   * are two or more: a header row says how many and sums their tips, and `space` folds
   * its rows away under it. A header and its rows start at the same column; a resource
   * with one endpoint is a plain row.
   */
  function addEndpoints(owner: { ref: string; pageRef?: string }, cards: readonly SurfaceEndpointCard[], depth: number, widths: { pathW: number; cellsW: number } = tableWidths(cards)): void {
    const groups = new Map<string, SurfaceEndpointCard[]>();
    for (const card of endpointRows(cards)) groups.set(resourceOf(card.path), [...(groups.get(resourceOf(card.path)) ?? []), card]);
    for (const [resource, group] of groups) {
      const key = resourceKey(owner.ref, resource);
      const open = !foldedResources.has(key);
      if (group.length > 1) add({ kind: "resource", owner: owner.ref, resource }, { depth, ...groupRow(`${resource} · ${count(group.length, "endpoint", "endpoints")}`, group, open) });
      if (!open) continue;
      for (const card of group) {
        add(
          { kind: "endpoint", ref: card.ref, ...(owner.pageRef === undefined ? {} : { pageRef: owner.pageRef }) },
          { ref: card.ref, depth, marker: card.marker, ...ticked(tickOf([card])), ...scoped(endpointText(card, widths), card.outOfScope) },
        );
      }
    }
  }

  /** The leads exactly as the payload lists them — tip order, never re-sorted, never capped here (the list windows). A row says what testing it asks of the analyst — a state-changing request, a technique that needs a go-ahead — and prints a verdict, as the inspector's verdict lines word it. The marker stays the row's own: the list draws it in its 4-wide column. */
  function buildLeads(ov: SurfaceOverviewPayload): void {
    for (const lead of ov.leads) {
      const flags = `${lead.stateChanging ? " (state-changing)" : ""}${lead.needsGoAhead ? " (needs go-ahead)" : ""}`;
      const tested = lead.outcome === undefined ? "" : ` [${testedText(lead.outcome, lead.note)}]`;
      add({ kind: "lead", ref: lead.ref, lead }, { ref: lead.ref, depth: 0, marker: lead.marker, ...ticked(verdictTick(lead.outcome)), text: `${lead.ref} — ${lead.technique} (${lead.ruleId})${flags}${tested}` });
    }
  }

  /** `Functionality` over every role, then one row per functionality with its cell per role; a role the row has no cell for reads `?` — never exercised as that role. */
  function buildMatrix(ov: SurfaceOverviewPayload): void {
    const nameWidth = Math.max(MATRIX_CORNER.length, ...ov.functionalities.map((fn) => fn.name.length)) + 2;
    const roleWidth = Math.max(MIN_ROLE_WIDTH, ...ov.roles.map((role) => role.name.length + 2));
    const cells = (fn: SurfaceFunctionalityRow): string =>
      ov.roles.map((role) => (fn.matrix.find((cell) => cell.role === role.name)?.cell ?? "?").padEnd(roleWidth)).join("");
    add({ kind: "header" }, { text: MATRIX_CORNER.padEnd(nameWidth) + ov.roles.map((role) => role.name.padEnd(roleWidth)).join(""), depth: 0 });
    for (const fn of ov.functionalities) {
      add(
        { kind: "functionality", ref: fn.ref, pageRef: fn.pageRef },
        { ref: fn.ref, depth: 0, marker: fn.marker, ...scoped(`${fn.name.padEnd(nameWidth)}${cells(fn)}`, fn.outOfScope) },
      );
    }
  }

  /** Rebuilds the current screen's rows from the payloads on hand. */
  function rebuild(): void {
    items = [];
    rows = [];
    if (screen === "targets") {
      for (const t of targetRows) add({ kind: "target", target: t.target }, { text: targetText(t), depth: 0, ...(t.readOnly === true ? { dim: true } : {}) });
    } else if (overview !== undefined) {
      if (screen === "outline") buildOutline(overview);
      else if (screen === "leads") buildLeads(overview);
      else buildMatrix(overview);
    }
    settleCursor();
  }

  /** After the rows changed: the cursor stays on the row it was on — by `ref` when given, since a refresh may re-sort — never on the matrix header while a row follows it, and always inside the list. */
  function settleCursor(ref?: string): void {
    const from = cursor[screen];
    if (ref !== undefined) {
      let at = -1;
      for (let i = from; i < rows.length && at < 0; i++) if (rowRef(items[i]) === ref) at = i;
      for (let i = from - 1; i >= 0 && at < 0; i--) if (rowRef(items[i]) === ref) at = i;
      if (at >= 0) cursor[screen] = at;
    }
    cursor[screen] = Math.max(0, Math.min(cursor[screen], rows.length - 1));
    if (cursor[screen] === 0 && items[0]?.kind === "header" && rows.length > 1) cursor[screen] = 1;
  }

  /** Clamps at both ends, no wrap; the matrix header is stepped over, never landed on. */
  function move(delta: number): void {
    for (let next = cursor[screen] + delta; next >= 0 && next < rows.length; next += delta) {
      if (items[next]?.kind === "header") continue;
      cursor[screen] = next;
      followInspector();
      return;
    }
  }

  /** Where the window starts so the cursor stays visible: it follows the cursor down and never scrolls past the last row. */
  function windowStart(total: number, at: number, max: number): number {
    return Math.max(0, Math.min(at - max + 1, total - max));
  }

  /**
   * An inspector scroll inside its content: never above the first line, never below the last.
   * ONE bound for the write (j/k) and for the read (state) — a value stored past the end
   * would make every following `k` change nothing visible until it wound back below it.
   */
  function clampScroll(value: number, lineCount: number, height: number): number {
    return Math.max(0, Math.min(value, lineCount - height));
  }

  /**
   * The open page as cards: only when the analyst asked for them (`c`), only on the
   * outline, only from 80 columns, and only while the cursor is on a row INSIDE an
   * open page — on the page's own row no card would be the selection. `cardsNotice`
   * says why the list stands in wherever they are on and this is not.
   */
  function cardsState(): SurfaceState["cards"] {
    if (!cardsOn || screen !== "outline" || dims.width < CARDS_MIN_WIDTH) return undefined;
    const item = selectedItem();
    // a row that sits in no open page — a closed page's, the endpoints no functionality calls, the page's own — has the list for its layout
    if (item === undefined || !("pageRef" in item) || item.pageRef === undefined || !expandedPages.has(item.pageRef)) return undefined;
    const page = pages.get(item.pageRef);
    return page === undefined ? undefined : { page, selectedRef: item.ref };
  }

  /** Why the outline is the list although the cards are on: the window is too narrow for them, or the selection sits in no open page. Nothing on another screen, which never asked for them. */
  function cardsNotice(): string | undefined {
    if (!cardsOn || screen !== "outline" || cardsState() !== undefined) return undefined;
    return dims.width < CARDS_MIN_WIDTH
      ? `cards on — they need ${CARDS_MIN_WIDTH} columns, this window has ${dims.width}`
      : "cards on — open a page and move onto a row inside it";
  }

  /** The inspector, in reading order: the node's facts, its wiring (a functionality's), who reached it, its access claim, its tips with the exact remainder counted, the verdicts under no tip (each with the rule it was posted under), the evidence likewise, and the scope flag. */
  function detailLines(d: SurfaceDetailPayload): InspectorLine[] {
    const lines: InspectorLine[] = d.facts.map((text) => ({ text }));
    // one line per wire, each carrying its ref — a row of the outline, so the line says `jump`: the route lands the selection on it instead of opening a node
    if (d.wiredTo !== undefined) {
      lines.push({ text: `wired to (${d.wiredTo.length})` });
      for (const wire of d.wiredTo) lines.push({ text: wire.name, ref: wire.ref, jump: true });
    }
    if (d.rolesLine !== undefined) lines.push({ text: `roles: ${d.rolesLine}` });
    // a functionality's access claim is said even when there is none — the tool's own line for it (who may use it is a fact, also when nobody has claimed)
    if (d.kind === "Functionality") lines.push({ text: intendedLine(d.intended) });
    lines.push({ text: `tips (${d.tips.total})` });
    for (const tip of d.tips.shown) lines.push({ text: inspectorTipText(tip, d.ref), ref: tip.onRef });
    const hiddenTips = d.tips.total - d.tips.shown.length;
    if (hiddenTips > 0) lines.push({ text: `  … +${hiddenTips} more`, dim: true });
    // only the verdicts under no tip reach a detail (the rpc's own cut): said as such, each under the rule it was posted with — it ticks nothing until it is posted again under a tip's rule
    if (d.verdicts.length > 0) lines.push({ text: `verdicts under no tip (${d.verdicts.length})` });
    for (const verdict of d.verdicts) {
      lines.push({ text: `${verdict.ruleId} — ${testedText(verdict.outcome, verdict.note)}${onSuffix(verdict.onRef, d.ref)}`, ref: verdict.onRef });
    }
    lines.push({ text: `evidence (${d.evidence.total})` });
    const ids = d.evidence.ids.slice(0, EVIDENCE_SHOWN);
    for (const id of ids) lines.push({ text: id });
    const hiddenIds = d.evidence.total - ids.length;
    if (hiddenIds > 0) lines.push({ text: `  … +${hiddenIds} more`, dim: true });
    if (d.outOfScope) lines.push({ text: "out of scope", dim: true });
    return lines;
  }

  /** The inspector's height in lines: the list's row budget minus the panel's two border rows. */
  const inspectorHeight = (): number => Math.max(1, dims.height - CHROME_ROWS - INSPECTOR_BORDER_ROWS);

  /** The inspector's lines right now: the node's once its detail landed, else the one line that says it is loading, or why it did not — each wrapped to the panel's text width, a continuation carrying its line's `ref`. */
  function inspectorLines(): InspectorLine[] {
    if (inspector === undefined) return [];
    const unwrapped: InspectorLine[] =
      inspector.status === "ready" ? detailLines(inspector.payload) : [{ text: inspector.status === "loading" ? "loading…" : inspector.message, dim: true }];
    return unwrapped.flatMap((line) => wrapLine(line.text).map((text) => ({ ...line, text })));
  }

  /** j/k while the inspector owns the keys: one line, clamped at the write against the content on show. */
  function scrollInspector(delta: number): void {
    inspScroll = clampScroll(inspScroll + delta, inspectorLines().length, inspectorHeight());
  }

  function inspectorState(): SurfaceState["inspector"] {
    if (!inspectorShown || inspector === undefined) return undefined;
    const lines = inspectorLines();
    const height = inspectorHeight();
    return {
      title: ellipsize(inspector.status === "ready" ? `${inspector.payload.kind} ${inspector.payload.name}` : inspector.ref),
      lines,
      scroll: clampScroll(inspScroll, lines.length, height),
      height,
    };
  }

  function titleText(): string {
    if (target === undefined) return "closegraph · targets";
    return screen === "outline" ? `closegraph · ${target}` : `closegraph · ${target} · ${screen}`;
  }

  /**
   * The header's counts line, the same on a target's three screens. Its leads are the ones
   * still open (untested, or tested without an answer): a confirmed one is a finding, not a
   * lead to test — the rpc's own `openLeads` still counts those. Tested is every tip the open
   * ones leave: each of them carries an answer.
   */
  function bannerText(): string {
    if (overview === undefined) return "";
    const c = overview.counts;
    const open = overview.leads.filter(isOpenTip).length;
    return `${count(c.roles, "role", "roles")} · ${count(c.functionalities, "functionality", "functionalities")} · ${count(c.endpoints, "endpoint", "endpoints")} · ${count(c.tips, "tip", "tips")}: ${c.tips - open} tested · ${count(open, "open", "open")}`;
  }

  /** Counts a load as in flight until it settles. The loads never reject, so this has no failure path. */
  function track(promise: Promise<void>, kind: Flight["kind"]): void {
    const flight: Flight = { promise, kind, seq: loadSeq, detail: detailSeq };
    inFlight.add(flight);
    void promise.then(() => inFlight.delete(flight));
  }

  /** Still able to land: no newer screen load, and for the inspector no newer inspector load, has started since. */
  function isLive(flight: Flight): boolean {
    return flight.seq === loadSeq && (flight.kind !== "detail" || flight.detail === detailSeq);
  }

  /** The targets list — what the picker shows. A failure empties it and lands in `unavailable`. */
  async function loadTargets(): Promise<void> {
    const seq = ++loadSeq;
    detailSeq++;
    unavailable = undefined;
    notice = undefined;
    try {
      const payload = await deps.targets();
      if (seq !== loadSeq) return;
      if ("error" in payload) {
        targetRows = [];
        showTargets();
        unavailable = payload.message;
        return;
      }
      targetsLoaded = true;
      targetRows = payload.targets;
      showTargets();
      if (targetRows.length === 0) notice = NO_TARGETS;
    } catch (err) {
      if (seq !== loadSeq) return;
      targetRows = [];
      showTargets();
      unavailable = messageOf(err);
    }
  }

  /** The target picker over what was loaded: everything of the target screen is dropped (the inspector's content with it — not the analyst's choice to show it), and the cursor returns to the target we came from while the list still has it. */
  function showTargets(): void {
    const from = target;
    loadSeq++;
    detailSeq++;
    target = undefined;
    overview = undefined;
    expandedPages.clear();
    loadingPages.clear();
    pages.clear();
    folded.clear();
    foldedResources.clear();
    unmappedOpen = false;
    inspector = undefined;
    panel = "list";
    helpOpen = false;
    opsOpen = false;
    unavailable = undefined;
    notice = undefined;
    screen = "targets";
    rebuild();
    const at = targetRows.findIndex((t) => t.target === from);
    if (at >= 0) cursor.targets = at;
  }

  /** esc from the outline: back to the picker — fetched again only when a deep link never loaded it. */
  function backToTargets(): void {
    const loaded = targetsLoaded;
    showTargets();
    if (!loaded) void track(loadTargets(), "screen");
  }

  /** A target that could not be shown: its empty outline with the reason — unavailable is the screen's whole message, a miss is a footer line naming the targets that exist. */
  function failOverview(name: string, failure: SurfaceNotFoundPayload | UnavailablePayload): void {
    overview = undefined;
    target = name;
    screen = "outline";
    expandedPages.clear();
    loadingPages.clear();
    pages.clear();
    folded.clear();
    foldedResources.clear();
    unmappedOpen = false;
    inspector = undefined;
    panel = "list";
    helpOpen = false;
    opsOpen = false;
    rebuild();
    if (failure.error === "unavailable") unavailable = failure.message;
    else notice = targetMiss(name, failure);
  }

  /** A landed overview: the three target screens read it. A refresh (`keep`) leaves the screen and the open pages as they are — the caller fetches those again. */
  function applyOverview(payload: SurfaceOverviewPayload, keep: boolean): void {
    overview = payload;
    target = payload.target;
    pages.clear();
    helpOpen = false;
    opsOpen = false;
    if (!keep) {
      expandedPages.clear();
      folded.clear();
      foldedResources.clear();
      unmappedOpen = false;
      cursor.outline = 0;
      cursor.leads = 0;
      cursor.matrix = 0;
      inspector = undefined;
      panel = "list";
      screen = "outline";
    }
    rebuild();
  }

  /** A target's overview. `keep` is a refresh: the current screen stays, and what it shows — its open pages, the inspector's node — is fetched again. Never rejects. */
  async function loadTarget(name: string, keep: boolean): Promise<void> {
    const seq = ++loadSeq;
    detailSeq++;
    unavailable = undefined;
    notice = undefined;
    try {
      const payload = await deps.overview(name);
      if (seq !== loadSeq) return;
      if ("error" in payload) {
        failOverview(name, payload);
        return;
      }
      const from = cursor[screen];
      const ref = keep ? rowRef(selectedItem()) : undefined;
      applyOverview(payload, keep);
      await Promise.all([...expandedPages].map((pageRef) => loadPage(pageRef, false)));
      if (seq !== loadSeq) return;
      // the rows shrank while the open pages reloaded: put the cursor back where it was, on the same node
      if (keep) {
        cursor[screen] = from;
        settleCursor(ref);
      }
      resyncInspector();
    } catch (err) {
      if (seq !== loadSeq) return;
      failOverview(name, { error: "unavailable", message: messageOf(err) });
    }
  }

  /**
   * One page's functionalities with their endpoint cards — the outline's depth-2 rows.
   * `open` is an expand: landing opens the page. Otherwise this is a refresh's reload,
   * and the page ends as the analyst left it meanwhile (collapsed stays collapsed).
   * A miss leaves it closed with a footer line. Never rejects.
   */
  async function loadPage(ref: string, open: boolean): Promise<void> {
    const seq = loadSeq;
    const t = target;
    if (t === undefined) return;
    loadingPages.add(ref);
    try {
      const payload = await deps.page(t, ref);
      if (seq !== loadSeq) return;
      if ("error" in payload) {
        expandedPages.delete(ref);
        notice = payload.error === "unavailable" ? payload.message : refMiss(ref, payload);
      } else {
        pages.set(ref, payload);
        if (open) expandedPages.add(ref);
      }
      rebuild();
    } catch (err) {
      if (seq !== loadSeq) return;
      expandedPages.delete(ref);
      notice = messageOf(err);
      rebuild();
    } finally {
      loadingPages.delete(ref);
    }
  }

  /** The inspector's content for one node. Loading at once replaces what the panel shows (`loading…`), so a slow earlier open can never overwrite a later one. Never rejects. */
  async function loadDetail(ref: string): Promise<void> {
    const t = target;
    if (t === undefined) return;
    const seq = ++detailSeq;
    const screenSeq = loadSeq;
    inspector = { ref, status: "loading" };
    inspScroll = 0;
    try {
      const payload = await deps.detail(t, ref);
      if (seq !== detailSeq || screenSeq !== loadSeq) return;
      inspector =
        "error" in payload
          ? { ref, status: "error", message: payload.error === "unavailable" ? payload.message : refMiss(ref, payload) }
          : { ref, status: "ready", payload };
    } catch (err) {
      if (seq !== detailSeq || screenSeq !== loadSeq) return;
      inspector = { ref, status: "error", message: messageOf(err) };
    }
  }

  /** Whether the inspector already holds `ref` — loading or ready. Only a miss is fetched again. */
  const showsNode = (ref: string): boolean => inspector?.ref === ref && inspector.status !== "error";

  /** The inspector follows the list while it is shown: the newly selected node's detail loads — the one load an arrow key ever causes. A row that is no node loads nothing. */
  function followInspector(): void {
    if (!inspectorShown) return;
    const ref = rowRef(selectedItem());
    if (ref !== undefined && !showsNode(ref)) void track(loadDetail(ref), "detail");
  }

  /**
   * After a landed overview: a shown inspector fetches again the node it shows (a
   * refresh — even one the palette picked, not the selected row), or the selected
   * node when it shows nothing yet. A hidden one keeps nothing: what it held belongs
   * to the overview before, and whatever asks next — `i`, or the ops menu for its
   * prompt — loads the node again.
   */
  function resyncInspector(): void {
    if (!inspectorShown) {
      inspector = undefined;
      return;
    }
    const ref = inspector !== undefined ? inspector.ref : rowRef(selectedItem());
    if (ref !== undefined) void track(loadDetail(ref), "detail");
  }

  /** Opens or closes a page — loading its payload the first time — or folds a functionality's endpoints. Only on the outline, only on a row that can. */
  function setExpanded(item: Item | undefined, expand: boolean): void {
    if (screen !== "outline" || item === undefined) return;
    if (item.kind === "page") {
      if (expand) {
        if (pages.has(item.ref)) {
          expandedPages.add(item.ref); // loaded earlier in this screen: nothing was refreshed since, so it is still what the overview says
          rebuild();
        } else if (!loadingPages.has(item.ref)) {
          void track(loadPage(item.ref, true), "page");
        }
      } else if (expandedPages.delete(item.ref)) {
        rebuild(); // the payload stays: nothing was refreshed since it loaded
      }
      return;
    }
    if (item.kind === "unmapped") {
      unmappedOpen = expand;
      rebuild();
      return;
    }
    if (item.kind === "resource") {
      const key = resourceKey(item.owner, item.resource);
      if (expand) foldedResources.delete(key);
      else foldedResources.add(key);
      rebuild();
      return;
    }
    if (item.kind !== "functionality" || !expandedPages.has(item.pageRef)) return;
    const hasEndpoints = pages.get(item.pageRef)?.functionalities.some((f) => f.ref === item.ref && f.endpoints.length > 0) === true;
    if (!hasEndpoints) return;
    if (expand) folded.delete(item.ref);
    else folded.add(item.ref);
    rebuild();
  }

  /** Whether `expand` (space) on this row would close it. */
  function isExpanded(item: Item | undefined): boolean {
    if (item?.kind === "page") return expandedPages.has(item.ref);
    if (item?.kind === "unmapped") return unmappedOpen;
    if (item?.kind === "resource") return !foldedResources.has(resourceKey(item.owner, item.resource));
    return item?.kind === "functionality" && expandedPages.has(item.pageRef) && !folded.has(item.ref);
  }

  /** Opens a target's outline from anywhere — the deep link (`/surface <target>`) and the picker's enter. */
  function openTarget(name: string): void {
    void track(loadTarget(name, false), "screen");
  }

  /** enter: a target row opens the target; a node row — or the `ref` the route hands in from a palette pick — opens in the inspector, which takes the keys. The selection never moves. */
  function openSelected(ref?: string): void {
    if (ref === undefined) {
      const item = selectedItem();
      if (item === undefined) return;
      if (item.kind === "target") {
        openTarget(item.target);
        return;
      }
      ref = rowRef(item);
      if (ref === undefined) return;
    }
    inspectorShown = true;
    panel = "inspector";
    if (showsNode(ref)) return; // already loading or showing it: `r` is what fetches again
    void track(loadDetail(ref), "detail");
  }

  /**
   * The outline's items, built aside. `buildOutline` writes the screen's own `items`
   * and `rows`, so they are swapped out for the build and returned untouched: a
   * lookup in the outline answers without changing what the screen shows.
   */
  function outlineItems(ov: SurfaceOverviewPayload): Item[] {
    const current = { items, rows };
    items = [];
    rows = [];
    buildOutline(ov);
    const built = items;
    items = current.items;
    rows = current.rows;
    return built;
  }

  /**
   * A palette pick's other half: the outline's first row with that ref becomes the
   * selection — from any screen, the window following it, the keys back in the list.
   * `false` when no row of the outline carries the ref (an endpoint under a closed
   * page, or no target open): nothing changes, and the caller opens the node in the
   * inspector instead. A shown inspector follows, as it follows any moved selection.
   */
  function focusRef(ref: string): boolean {
    if (overview === undefined) return false;
    const at = outlineItems(overview).findIndex((item) => rowRef(item) === ref);
    if (at < 0) return false;
    cursor.outline = at;
    if (screen === "outline") {
      panel = "list";
      followInspector();
    } else {
      showScreen("outline"); // the keys return to the list there, and the inspector follows
    }
    return true;
  }

  /** 1/2/3 — another view of the same overview. The keys return to the list; a shown inspector follows the screen's own cursor. */
  function showScreen(next: "outline" | "leads" | "matrix"): void {
    if (overview === undefined || screen === next) return;
    screen = next;
    panel = "list";
    rebuild();
    followInspector();
  }

  /** tab — between the list and the inspector, only while the inspector is shown and has a node to show (the selected row is no node: the keys stay in the list). */
  function cyclePanel(): void {
    if (!inspectorShown) return;
    if (panel === "inspector") {
      panel = "list";
      return;
    }
    followInspector();
    if (inspector === undefined) return;
    panel = "inspector";
    inspScroll = 0;
  }

  /** i — hide the inspector, or show it for the selected node. */
  function toggleInspector(): void {
    inspectorShown = !inspectorShown;
    if (inspectorShown) followInspector();
    else panel = "list";
  }

  /**
   * o — the ops menu opens over the focus node, and its detail is fetched when
   * none is on hand: the explain prompt is built from the node's facts and tips,
   * never from the focus line alone. A hidden inspector stays hidden — the load
   * fills what the panel would draw, and the panel is drawn only while shown. A
   * shown one that sits on another node (a palette pick under a closed page, then
   * esc) shows the focus node from then on: it is the node the menu is about.
   */
  function openOps(): void {
    opsOpen = true;
    const ref = focus()?.ref;
    if (ref !== undefined && !showsNode(ref)) void track(loadDetail(ref), "detail");
  }

  /** esc: the inspector gives the keys back, a screen falls back to the outline, the outline to the picker. */
  function back(): void {
    if (panel === "inspector") panel = "list";
    else if (screen === "leads" || screen === "matrix") showScreen("outline");
    else if (screen === "outline") backToTargets();
  }

  /** r — fetch again what the current screen shows. */
  function refresh(): void {
    if (screen === "targets") void track(loadTargets(), "screen");
    else if (target !== undefined) void track(loadTarget(target, true), "screen");
  }

  /**
   * One key's worth of state change. `arg` is the ref a palette pick hands `open`.
   * An overlay (help, the ops menu) owns the keys while it is open. A miss from an
   * earlier action stays in `notice` until the next key. The list's own keys
   * (`LIST_KEYS`) act only while the list owns the keys.
   */
  function dispatch(action: SurfaceAction, arg?: string): void {
    // an overlay owns the keys while it is open: nothing reaches the screen beneath it
    if (helpOpen) {
      if (action === "help" || action === "back") helpOpen = false;
      return;
    }
    if (opsOpen) {
      if (action === "ops" || action === "back") opsOpen = false;
      return;
    }
    notice = undefined;
    // the list's keys act on the list only while the list owns the keys
    if (panel !== "list" && LIST_KEYS.includes(action)) return;
    switch (action) {
      case "up":
      case "down":
        if (panel === "inspector") scrollInspector(action === "up" ? -1 : 1);
        else move(action === "up" ? -1 : 1);
        break;
      case "left":
        setExpanded(selectedItem(), false);
        break;
      case "right":
        setExpanded(selectedItem(), true);
        break;
      case "open":
        openSelected(arg);
        break;
      case "expand":
        setExpanded(selectedItem(), !isExpanded(selectedItem()));
        break;
      case "cyclePanel":
        cyclePanel();
        break;
      case "toggleInspector":
        toggleInspector();
        break;
      case "cards":
        cardsOn = !cardsOn; // what that draws — or why it cannot — is on screen the same moment: the cards, or the footer's reason
        break;
      case "screenOutline":
        showScreen("outline");
        break;
      case "screenLeads":
        showScreen("leads");
        break;
      case "screenMatrix":
        showScreen("matrix");
        break;
      case "ops":
        openOps();
        break;
      case "refresh":
        refresh();
        break;
      case "help":
        helpOpen = true;
        break;
      case "back":
        back();
        break;
      case "testTip":
      case "testTipWithAdds": {
        // the route injects testTipPrompt(); the footer says why a `t` has nothing to inject — a confirmed lead says it was tested, no pick says how to get one
        const pick = testPick();
        if (pick === undefined) notice = noTipNotice();
        else if ("notice" in pick) notice = pick.notice;
        break;
      }
      case "palette":
      case "quit":
        break; // the route acts on these itself: the palette model, quitDestination()
    }
  }

  /** What the agent prompts are about. The inspector owns it while it has the keys; otherwise the selected row does — a lead by its own tip, any other node by its detail. A lead the inspector is showing counts as the lead: the analyst's pick is the more exact. */
  function focus(): Focus | undefined {
    const item = selectedItem();
    const picked = item?.kind === "lead" ? item.lead : undefined;
    const ref = panel === "inspector" ? inspector?.ref : (picked?.ref ?? rowRef(item));
    if (ref === undefined) return undefined;
    const detail = inspector?.status === "ready" && inspector.ref === ref ? inspector.payload : undefined;
    return { ref, ...(detail !== undefined ? { detail } : {}), ...(picked !== undefined && picked.ref === ref ? { lead: picked } : {}) };
  }

  /**
   * The pick of `t`. A lead the analyst selected is the pick — tested as it stands,
   * unless it is confirmed: a finding is never tested again by a key, and `t` only
   * says it was tested. Any other node is tested by its first tip still open
   * (untested, or tested without an answer): those the inspector shows, then the
   * node's own leads its cap left out — `overview.leads` is uncapped, and they
   * follow the shown ones in tip order. `undefined` when there is nothing to test
   * (no detail on hand, or no tip still open) — and an out-of-scope node is never
   * a test, whatever its payload says. `additions` is what the analyst adds to the
   * test (`a`): it rides inside the prompt, under the tip's facts.
   */
  function testPick(additions?: string): TestPick | undefined {
    const f = focus();
    if (overview === undefined || f === undefined || f.detail?.outOfScope === true) return undefined;
    // a lead row and a detail's tip row carry no observation ids, and a tip's evidence is never padded with its node's: the prompt cites none.
    // Its scope rules are render.ts's scope lines: a rule nothing can match reaches the agent flagged, verbatim.
    const base = { target: overview.target, scope: overview.scope.map(scopeRuleLine), roles: overview.roles.map((role) => role.name), evidence: [] };
    const picked = f.lead;
    if (picked !== undefined) {
      return picked.outcome === "confirmed" ? { notice: testedText(picked.outcome, picked.note) } : { prompt: buildTestTipPrompt(tipInput(base, picked, picked.ref, additions)) };
    }
    if (f.detail === undefined) return undefined;
    // a candidate and its subject: a detail's tip names it `onRef`, a lead `ref`
    const shown: { tip: SurfaceLead | SurfaceTipRow; ref: string }[] = f.detail.tips.shown.map((tip) => ({ tip, ref: tip.onRef }));
    const shownRules = new Set(shown.filter((entry) => entry.ref === f.ref).map((entry) => entry.tip.ruleId));
    const beyond = overview.leads.filter((lead) => lead.ref === f.ref && !shownRules.has(lead.ruleId)).map((tip) => ({ tip, ref: tip.ref }));
    const pick = [...shown, ...beyond].find(({ tip }) => isOpenTip(tip));
    // the tip's own node — the endpoint, never a functionality that rolls it up
    return pick === undefined ? undefined : { prompt: buildTestTipPrompt(tipInput(base, pick.tip, pick.ref, additions)) };
  }

  /**
   * What `t` says when it found nothing to test. On the picker no target is open:
   * `no tip selected — open a target first` — no lead count (none is known there,
   * and unknown is never printed as zero) and no inspector key (it opens nothing
   * there). Inside a target, `no tip selected — i inspector · <N> leads`: how to
   * pick a tip (the inspector shows a node's), and how many leads are still open
   * to pick from, counted as the banner counts them.
   */
  function noTipNotice(): string {
    if (screen === "targets") return PICKER_TIP_NOTICE;
    return `no tip selected — i inspector · ${count(overview?.leads.filter(isOpenTip).length ?? 0, "lead", "leads")}`;
  }

  /** The prompt `t` injects — `undefined` when there is none; `dispatch("testTip")` put the reason in the footer. With `additions`, the prompt `a` injects: the same pick, carrying what the analyst added. */
  function testTipPrompt(additions?: string): string | undefined {
    const pick = testPick(additions);
    return pick !== undefined && "prompt" in pick ? pick.prompt : undefined;
  }

  /**
   * Repeater: the node's request by ref, with the observations that carry it. Explain:
   * the node as its inspector shows it — `undefined` while the node's detail is in
   * flight (the menu's own load, or the inspector's): a prompt built before it landed
   * would carry the focus line and the ask and nothing of the node. Each says
   * `… +N more` when the rpc's cap hid rows, the exact count coming from the detail's
   * totals. `undefined` with no node.
   */
  function opsPrompt(op: "repeater" | "explain"): string | undefined {
    const f = focus();
    if (overview === undefined || f === undefined) return undefined;
    const detail = f.detail;
    if (op === "repeater") {
      return buildRepeaterPrompt({
        target: overview.target,
        ref: f.ref,
        evidence: detail?.evidence.ids ?? [],
        ...(detail !== undefined ? { evidenceTotal: detail.evidence.total } : {}),
      });
    }
    if (detail === undefined && inspector?.ref === f.ref && inspector.status === "loading") return undefined;
    const tips =
      detail !== undefined
        ? detail.tips.shown.map((tip) => tipText(tip, tip.onRef, detail.ref))
        : f.lead !== undefined
          ? [tipText(f.lead, f.lead.ref, f.lead.ref)]
          : [];
    return buildSurfaceExplainPrompt({
      target: overview.target,
      ref: f.ref,
      // a functionality's wiring rides the payload structured: for the prompt it is the query tool's own line again, by ref — the form the agent drills with
      facts: [...(detail?.facts ?? []), ...(detail?.wiredTo === undefined ? [] : [wiredToLine(detail.wiredTo)])],
      tips,
      ...(detail !== undefined ? { tipsTotal: detail.tips.total } : {}),
    });
  }

  /**
   * The footer line: the last action's miss, or — while there is none — why the
   * screen shows less than was asked for, for as long as that lasts: a read-only
   * target's rows are empty only because this version cannot read the snapshot, so
   * the bare `0 roles · 0 functionalities …` banner never stands without that said;
   * and the cards the analyst turned on are not drawn, so the list says why it stands in.
   */
  function noticeText(): string | undefined {
    if (notice !== undefined) return notice;
    if (overview?.readOnly === true) return READ_ONLY_NOTICE;
    return cardsNotice();
  }

  /** The whole screen, derived on demand — nothing below is stored twice: the window, the layout and the inspector's scroll all follow the size and the cursor. */
  function state(): SurfaceState {
    const max = maxRows();
    const offset = windowStart(rows.length, cursor[screen], max);
    const cards = cardsState();
    const view = inspectorState();
    const shown = inspectorShown ? inspector : undefined; // the inspector's content while it is on screen: what `view` draws
    const footer = noticeText();
    return {
      screen,
      ...(target !== undefined ? { target } : {}),
      title: titleText(),
      banner: bannerText(),
      rows: rows.slice(offset, offset + max),
      selected: cursor[screen],
      windowOffset: offset,
      total: rows.length,
      panel,
      panelIndex: panel === "inspector" ? 1 : 0,
      ...(view !== undefined && shown !== undefined ? { inspector: view, inspectorRef: shown.ref } : {}),
      ...(helpOpen ? { help: { title: HELP.title, lines: [...HELP.lines] } } : {}),
      ...(opsOpen ? { opsOpen: true } : {}),
      layout: cards !== undefined ? "cards" : "outline",
      ...(cards !== undefined ? { cards } : {}),
      ...(unavailable !== undefined ? { unavailable } : {}),
      ...(footer !== undefined ? { notice: footer } : {}),
    };
  }

  function whenSettled(): Promise<void> {
    const waiting = [...inFlight].filter(isLive).map((flight) => flight.promise);
    return waiting.length === 0 ? Promise.resolve() : Promise.all(waiting).then(() => whenSettled());
  }

  // the targets list starts loading the moment the model exists, like the entry screens' file list
  void track(loadTargets(), "screen");

  return {
    state,

    /** A resize re-windows, may leave the cards undrawable (the list returns, and the footer says why), and brings a scroll stored for the panel's old height back inside the content; nothing is fetched again. */
    resize(next: { width: number; height: number }): void {
      dims = { ...next };
      inspScroll = clampScroll(inspScroll, inspectorLines().length, inspectorHeight());
    },

    dispatch,

    /** Opens a target's outline from anywhere — the deep link (`/surface <target>`) and the picker's enter. */
    openTarget,

    /** A palette pick lands on the outline's row with that ref, from any screen; `false` when it is not on the outline — the caller then opens it with `dispatch("open", ref)`. */
    focusRef,

    testTipPrompt,
    opsPrompt,
    markerColor,

    /** Resolves once no load that can still land is in flight — the route's repaint hook. A load that starts while waiting (an overview landing starts its pages) is waited for too; one superseded since is not. */
    whenSettled,
  };
}
