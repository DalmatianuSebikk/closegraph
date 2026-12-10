/**
 * Typed RPC contract between the TUI part and the server part (plan 3 Task 2).
 * Plain JSON Schemas keep this runtime-dependency-free (type-only imports);
 * payload types below are the compile-time contract the TUI codes against.
 */
import { Rpc } from "@opencode/plugin";
import type { GraphNode } from "../src/graph/types.js";
import type { RiskBucket } from "../src/view/risk.js";
import type { Cell } from "../src/surface/capability.js";
import type { TipMarker } from "../src/surface/tips.js";
import type { VerdictOutcome } from "../src/surface/types.js";
import type { SurfaceSnapshot } from "../src/surface/types.js";
import type { Tip } from "../src/surface/tips.js";

/** Lossless, read-only presentation input; no new persisted schema. */
export interface SurfaceWorkspacePayload {
  revision: string;
  snapshot: SurfaceSnapshot;
  tips: Tip[];
  endpoints: (SurfaceEndpointCard & { id: string })[];
  functionalities: (SurfaceFunctionalityRow & { id: string })[];
  roles: { name: string; rank?: number; origin: "given" | "agent-created" }[];
  readOnly?: true;
}
export type SurfaceWorkspaceResult = SurfaceWorkspacePayload | { revision: string; unchanged: true } | SurfaceNotFoundPayload | UnavailablePayload;

export type GraphSource = "built" | "snapshot";
export type GraphStaleness = "fresh" | "unknown";

/** Carried by every success payload (Ruling 13: provenance on everything that leaves the service). */
export interface Provenance {
  source: GraphSource;
  staleness: GraphStaleness;
}

export interface FileSummary {
  ref: string;               // repo-relative file path
  language: string;          // "typescript" | "javascript" | pack ids — the file-map column (Task 10)
  symbols: number;
  unresolvedCalls: number;
  riskBucket: RiskBucket;
}

export interface SymbolSummary {
  ref: string;               // qualifiedName, e.g. "src/lib/util.ts#formatName"
  kind: "Function" | "Class";
  callers: number;
  callees: number;
  riskBucket: RiskBucket;
}

export interface NodeDetail {
  node: GraphNode;
  signature?: string;
  callers: string[];         // qualifiedNames, sorted
  callees: string[];         // qualifiedNames, sorted
  unresolvedCount: number;
  /** dangerous calls found in this symbol (pack sink tables, Task 9); sorted by
   *  name; Function nodes plus bash File nodes for file-level bodies. */
  dangerousCalls?: { name: string; count: number }[];
  risk: { bucket: RiskBucket; because: string[] };
}

export interface NotFoundPayload extends Provenance {
  error: "not-found";
  /** true = the ref matched several nodes (suffix/file ambiguity); false = zero or one look-alike. */
  ambiguous: boolean;
  suggestions: string[];     // qualifiedNames worth retrying
}

export interface UnavailablePayload {
  error: "unavailable";
  message: string;
}

export interface PaletteMatch {
  ref: string;
  kind: string;
}

/** One node of the ego graph: the center or a direct neighbor. `callers`/`callees`
 *  ARE the fan-in/fan-out counts — context for the re-center choice. The enrichment
 *  fields (box-enrichment iteration) answer the reviewer's five questions per box,
 *  every one bounded: one-line reason, clipped signature, ≤4 sink badges — never a
 *  raw body (egoSource is the pointer). */
export interface EgoNeighbor {
  ref: string;              // qualifiedName, e.g. "src/service/user.ts#UserService.greet"
  kind: "Function" | "Class" | "File";
  riskBucket: RiskBucket;
  callers: number;          // fan-in: direct resolved callers
  callees: number;          // fan-out: direct resolved callees
  signature?: string;       // node signature clipped to ~48 chars (functions only)
  file: string;             // repo-relative file path
  startLine: number;        // node span start — the file:line answer
  riskReason: string;       // the riskExplain line — WHY it was flagged
  sinks: { name: string; count: number }[]; // dangerous calls, ≤4 (names + per-sink count)
  sinksTotal: number;       // full dangerousCalls count when the badge list is capped
  exported: boolean;
  language: string;         // "typescript" | pack ids — the file-map column source
  unresolvedCount: number;  // the node's own unresolved outgoing calls (honesty meter)
}

export interface EgoGraphData extends Provenance {
  center: EgoNeighbor;
  callers: EgoNeighbor[];   // code-unit sorted (byQualifiedName), center EXCLUDED, capped at 15
  callees: EgoNeighbor[];   // same rules; a mutual-cycle neighbor may appear in BOTH — honest
  totalCallers: number;     // exact distinct-other totals — caps disclosed, never silent
  totalCallees: number;
  unresolvedOut: number;    // center's unresolved+external outgoing calls (summary line)
}

/** Lazy source preview (the `i` overlay): signature + the first ~10 lines of the
 *  node's source, read from disk under the caller's root. Never rides egoGraph. */
export interface EgoSourceData extends Provenance {
  ref: string;
  signature?: string;
  file: string;
  startLine: number;
  lines: string[];
}

export type FilesPayload = (Provenance & { files: FileSummary[] }) | UnavailablePayload;

/** One resolved caller→callee pair, both endpoints inside the same file. */
export interface WirePair {
  from: string;
  to: string;
}

export type FileSymbolsPayload =
  | (Provenance & {
      symbols: SymbolSummary[];
      /** distinct intra-file call pairs, sorted (from, to), capped at 120 */
      wires: WirePair[];
      /** exact pair count before capping */
      wiresTotal: number;
      /** present only when capping dropped pairs */
      wiresTruncated?: true;
    })
  | UnavailablePayload;
export type NodeDetailPayload = (Provenance & NodeDetail) | NotFoundPayload | UnavailablePayload;
export type PaletteSearchPayload = (Provenance & { matches: PaletteMatch[] }) | UnavailablePayload;
export type EgoGraphPayload = EgoGraphData | NotFoundPayload | UnavailablePayload;
export type EgoSourcePayload = EgoSourceData | NotFoundPayload | UnavailablePayload;

/** 1-based inclusive line range of the anchor symbol inside a source window. */
export interface SourceSpan {
  startLine: number;
  endLine: number;
}

/** Whole-file source window: `lines` is the rendered window (firstLine-anchored,
 *  capped), `totalLines` the true file length — so the footer always discloses
 *  what is hidden. `span` marks the requested symbol when the ref resolves in
 *  this file; an unknown ref omits the span but still returns the file. */
export type FileSourcePayload =
  | (Provenance & {
      file: string;
      lines: string[];
      firstLine: number;
      totalLines: number;
      /** present only when the cap dropped lines */
      truncated?: true;
      span?: SourceSpan;
      signature?: string;
      ref?: string;
    })
  | NotFoundPayload
  | UnavailablePayload;

// ---------------------------------------------------------------------------
// Surface (the black-box attack surface): the five methods the TUI's /surface
// route reads. Every success payload of one target carries the envelope below —
// the surface's equivalent of the graph's Provenance. Absent optional fields
// are OMITTED, never undefined-valued: the host's output validation rejects
// those. Every cap is paired with its exact total.
// ---------------------------------------------------------------------------

/** A row marker, the IDE's vocabulary: `!!!` an open role gap or a confirmed tip · `!!` an open evidence-backed tip · `!` open name-based tips only · `` nothing open. */
export type SurfaceMarker = TipMarker;
/** A role's cell on an endpoint or a functionality: `ok` · `denied` · `~` partial · `?` never exercised as that role (a deliberate cell, never an error). */
export type SurfaceCell = Cell;
export type SurfaceVerdictOutcome = VerdictOutcome;

/**
 * The ref of a surface row is whatever `surfaceDetail` accepts for it: a page's
 * url, a functionality's `<pageRef> :: <name>`, an endpoint's `METHOD /path`.
 */
export interface SurfaceEnvelope {
  /** normalizeTarget(input): the hostname, with its port when non-default. */
  target: string;
  /** The last ingest's time; null when the target was never ingested, or opens read-only. */
  lastIngest: string | null;
  /** The target's scope rules (url prefixes); empty = everything recorded is in scope. */
  scope: string[];
  /** The snapshot was written by a newer closegraph: it opens empty and is never replaced. */
  readOnly?: true;
}

export interface SurfaceTargetRow {
  target: string;
  pages: number;
  functionalities: number;
  endpoints: number;
  lastIngest: string | null;
  /** Present when the counts read zero only because this version cannot open the snapshot. */
  readOnly?: true;
}

export interface SurfaceTargetsPayload {
  /** Every ingested target, sorted. */
  targets: SurfaceTargetRow[];
}

export interface SurfaceOverviewCounts {
  pages: number;
  functionalities: number;
  endpoints: number;
  params: number;
  cookies: number;
  roles: number;
  /** Every tip of the target, tested or not. */
  tips: number;
  /** The tips still worth a look (not-exploitable ones excluded). */
  openLeads: number;
  /** Verdicts stored on the target, by outcome. */
  confirmed: number;
  notExploitable: number;
  inconclusive: number;
  /** The endpoints no functionality calls — observed surface attached to nothing. Exactly the length of `unmapped`. */
  unmappedEndpoints: number;
}

export interface SurfaceRole {
  /** The bare role name. */
  name: string;
  /** Analyst-declared; higher means more privileged. Absent = no order. */
  rank?: number;
  origin: "given" | "agent-created";
}

export interface SurfacePageRow {
  ref: string;
  /** Host + path of the url: `shop.example.com/app`. */
  name: string;
  url: string;
  functionalities: number;
  /** Every endpoint the page's functionalities call, each once. */
  endpoints: number;
  /** The strongest marker beneath the page. */
  marker: SurfaceMarker;
  /** The tips beneath the page — the set its marker reads: how many, how many tested with a stored verdict, how many still open. */
  tips: number;
  tested: number;
  open: number;
  outOfScope: boolean;
}

export interface SurfaceMatrixCell {
  role: string;
  cell: SurfaceCell;
}

export interface SurfaceFunctionalityRow {
  ref: string;
  name: string;
  /** What the functionality does, as its claim declared it; absent when none is recorded. */
  description?: string;
  /** The ref of the page it sits on. */
  pageRef: string;
  /** The strongest marker beneath the functionality, its endpoints' included. */
  marker: SurfaceMarker;
  /** The tips beneath the functionality — the set its marker reads: how many, how many tested with a stored verdict, how many still open. */
  tips: number;
  tested: number;
  open: number;
  outOfScope: boolean;
  /** The access claim; both absent when the functionality has none. */
  intendedRoles?: string[];
  intendedProvenance?: "declared" | "agent-inferred";
  /** One cell per known role, in matrix order (rank descending, unranked last, then name). */
  matrix: SurfaceMatrixCell[];
}

export interface SurfaceLead {
  /** The lead's subject — the node a verdict goes to, and what `surfaceDetail` opens. */
  ref: string;
  marker: SurfaceMarker;
  ruleId: string;
  technique: string;
  /** What the tip rests on. */
  why: string;
  /** The technique to attempt. */
  try: string;
  cwe?: string;
  /** The verdict posted for it; absent while untested. */
  outcome?: SurfaceVerdictOutcome;
  /** The analyst's note on that verdict: present with `outcome` when one was given. */
  note?: string;
  /** The technique needs the analyst's explicit go-ahead before anything is sent. */
  needsGoAhead: boolean;
  stateChanging: boolean;
}

export interface SurfaceOverviewPayload extends SurfaceEnvelope {
  counts: SurfaceOverviewCounts;
  /** Every role in matrix order. */
  roles: SurfaceRole[];
  /** By url. */
  pages: SurfacePageRow[];
  /** Every functionality in the order of `pages` — a page's rows contiguous (its `pageRef` is that page's `ref`), by name within a page. The outline, the leads and the matrix screens read them. */
  functionalities: SurfaceFunctionalityRow[];
  /** Every OPEN lead in tip order; NOT capped — the view windows. */
  leads: SurfaceLead[];
  /** Every endpoint no functionality calls, as a card: `counts.unmappedEndpoints` of them, by path then method. The outline lists them in a group of their own. */
  unmapped: SurfaceEndpointCard[];
}

export interface SurfaceParamChip {
  name: string;
  /** query · body · header · path · cookie (the endpoint's cookies are chips too). */
  location: string;
}

export interface SurfaceEndpointCard {
  ref: string;
  method: string;
  path: string;
  marker: SurfaceMarker;
  params: SurfaceParamChip[];
  requiresAuth: boolean;
  /** Who reached it as which role: `admin ok (200 ×2) · viewer ?`. */
  roles: string;
  /** The same cells without the statuses — one per known role, in matrix order: the outline's row reads these. */
  matrix: SurfaceMatrixCell[];
  outOfScope: boolean;
  stateChanging: boolean;
  /** The tips on the endpoint. */
  tips: number;
  /** The tips a verdict was posted for — answered or not. */
  tested: number;
  /** The tips still worth a look: untested, or tested without an answer (inconclusive). */
  open: number;
}

export interface SurfacePageFunctionality {
  ref: string;
  name: string;
  description?: string;
  marker: SurfaceMarker;
  outOfScope: boolean;
  /** The access claim; the three fields are absent when the functionality has none. */
  intendedRoles?: string[];
  intendedProvenance?: "declared" | "agent-inferred";
  intendedBecause?: string;
  /** One cell per known role, in matrix order. */
  matrix: SurfaceMatrixCell[];
  /** The functionalities wired to it (`wires` edges), by ref. */
  wiredTo: { ref: string; name: string }[];
  /** The endpoints it calls (`calls` edges), by name. */
  endpoints: SurfaceEndpointCard[];
}

export interface SurfacePagePayload extends SurfaceEnvelope {
  page: { ref: string; name: string; url: string };
  functionalities: SurfacePageFunctionality[];
}

export interface SurfaceTipRow {
  marker: SurfaceMarker;
  ruleId: string;
  technique: string;
  why: string;
  try: string;
  cwe?: string;
  /** The lead's subject: the endpoint, also when the detail is a functionality. */
  onRef: string;
  /** The verdict posted for it; both absent while untested. */
  outcome?: SurfaceVerdictOutcome;
  note?: string;
  needsGoAhead: boolean;
  stateChanging: boolean;
}

/** A stored verdict, and the node it is stored on — a functionality's detail lists its endpoints' too. */
export interface SurfaceVerdict {
  ruleId: string;
  outcome: SurfaceVerdictOutcome;
  note?: string;
  /** The stored observation ids the verdict cites. */
  evidence: string[];
  firstSeen: string;
  lastSeen: string;
  onRef: string;
}

export interface SurfaceDetailPayload extends SurfaceEnvelope {
  /** The ref that opens this node again (the same form the palette and the rows carry). */
  ref: string;
  kind: "Page" | "Functionality" | "Endpoint" | "Param" | "Cookie" | "Role";
  /** `METHOD /path` for an endpoint, a functionality's name, a page's url, a role's bare name. */
  name: string;
  /** The node's target-scoped identity (its node id without the `Kind:` prefix). */
  qualifiedName: string;
  /** `observed` · `openapi` · `agent-inferred` · `declared`. */
  provenance: string;
  /** Flagged by the scope rules; recorded, never dropped — and never a lead to test. */
  outOfScope: boolean;
  /** The query tool's own fact lines for this kind. */
  facts: string[];
  /** Endpoints only: the tool's roles line (`admin ok (200 ×2) · viewer ?`; `— (no roles recorded)` when no role was ever tagged). A functionality's roles view is its matrix line, one of its facts. */
  rolesLine?: string;
  /** A functionality's access claim. */
  intended?: { roles: string[]; provenance: "declared" | "agent-inferred"; because: string };
  /**
   * A functionality's wiring: the functionalities wired to it (`wires` edges,
   * both directions), by ref — the form the outline's rows and `surfaceDetail`
   * use, so a line that carries one is a jump to it. What the query tool prints
   * as `wired to (N): …` is this list, so that line is not among `facts`.
   * Absent on every other kind.
   */
  wiredTo?: { ref: string; name: string }[];
  /** At most 10 shown; `total` is the exact count. */
  tips: { total: number; shown: SurfaceTipRow[] };
  /** Every verdict the node's tips can show, each naming the node it is stored on. */
  verdicts: SurfaceVerdict[];
  /** The stored observations the node rests on: at most 10 ids, `total` the exact count. */
  evidence: { total: number; ids: string[] };
}

export interface SurfacePaletteMatch {
  ref: string;
  kind: "Page" | "Functionality" | "Endpoint";
}

/** `matches` is capped (20 unless the input sends a `limit`); `total` is the exact count before the cap. */
export interface SurfacePalettePayload extends SurfaceEnvelope {
  matches: SurfacePaletteMatch[];
  total: number;
}

/**
 * A surface miss. An unknown target: `ambiguous` is empty and `suggestions`
 * names the targets that exist. An unknown or ambiguous ref on a known target:
 * `suggestions` is empty, and `ambiguous` names every endpoint a bare path
 * matched. (The graph's NotFoundPayload carries a boolean here.)
 */
export interface SurfaceNotFoundPayload {
  error: "not-found";
  ambiguous: string[];
  suggestions: string[];
}

const object = { type: "object" } as const;

/** Optional per-call graph root (shared services): the TUI sends its own
 *  directory; the server resolves one GraphService per root. Optional so
 *  legacy callers without a root keep the setup-default service. */
const rootProperty = { root: { type: "string" } } as const;
/** The surface methods' inputs: a target on every one, a ref or a query where a node is asked for. */
const targetProperty = { target: { type: "string" } } as const;
const refProperty = { ref: { type: "string" } } as const;
const surfaceTargetInput = { type: "object", properties: { ...targetProperty }, required: ["target"], additionalProperties: false } as const;
const surfaceRefInput = { type: "object", properties: { ...targetProperty, ...refProperty }, required: ["target", "ref"], additionalProperties: false } as const;

export const closegraphRpc = {
  id: "closegraph",
  methods: {
    files: { input: { type: "object", properties: { ...rootProperty }, additionalProperties: false }, output: object },
    fileSymbols: {
      input: {
        type: "object",
        properties: { file: { type: "string" }, ...rootProperty },
        required: ["file"],
        additionalProperties: false,
      },
      output: object,
    },
    fileSource: {
      input: {
        type: "object",
        properties: { file: { type: "string" }, ref: { type: "string" }, ...rootProperty },
        required: ["file"],
        additionalProperties: false,
      },
      output: object,
    },
    nodeDetail: {
      input: {
        type: "object",
        properties: { ref: { type: "string" }, ...rootProperty },
        required: ["ref"],
        additionalProperties: false,
      },
      output: object,
    },
    paletteSearch: {
      input: {
        type: "object",
        properties: { prefix: { type: "string" }, limit: { type: "number" }, ...rootProperty },
        required: ["prefix"],
        additionalProperties: false,
      },
      output: object,
    },
    egoGraph: {
      input: {
        type: "object",
        properties: { ref: { type: "string" }, ...rootProperty },
        required: ["ref"],
        additionalProperties: false,
      },
      output: object,
    },
    egoSource: {
      input: {
        type: "object",
        properties: { ref: { type: "string" }, ...rootProperty },
        required: ["ref"],
        additionalProperties: false,
      },
      output: object,
    },
    // ---- the surface: every input a closed object; the payload types above are the contract ----
    surfaceTargets: { input: { type: "object", properties: {}, additionalProperties: false }, output: object },
    surfaceOverview: { input: surfaceTargetInput, output: object },
    surfaceWorkspace: {
      input: {
        type: "object",
        properties: { ...targetProperty, revision: { type: "string" } },
        required: ["target"],
        additionalProperties: false,
      },
      output: object,
    },
    surfacePage: { input: surfaceRefInput, output: object },
    surfaceDetail: { input: surfaceRefInput, output: object },
    surfacePalette: {
      input: {
        type: "object",
        properties: { ...targetProperty, query: { type: "string" }, limit: { type: "number" } },
        required: ["target"],
        additionalProperties: false,
      },
      output: object,
    },
  },
  events: {},
} satisfies Rpc.PortableDefinition;
