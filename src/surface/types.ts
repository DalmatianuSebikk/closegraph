/**
 * Black-box attack-surface graph types.
 *
 * The surface family is parallel to src/graph (white-box code graph): it models
 * what was OBSERVED about a running target (pages, functionalities, endpoints,
 * params, cookies) from raw observations — never inferred network facts.
 * See docs/superpowers/specs/2026-11-18-closegraph-blackbox-surface-design.md.
 */

export type SurfaceNodeKind = "Page" | "Functionality" | "Endpoint" | "Param" | "Cookie" | "Role";
export type Provenance = "observed" | "openapi" | "agent-inferred" | "declared";
export type ParamLocation = "query" | "body" | "header" | "path" | "cookie";

export interface SurfaceNode {
  /** `${kind}:${qualifiedName}` — see makeSurfaceNodeId. */
  readonly id: string;
  readonly kind: SurfaceNodeKind;
  readonly name: string;
  /** Target-scoped identity, format per kind (documented below). */
  readonly qualifiedName: string;
  readonly provenance: Provenance;
  outOfScope: boolean;
  /** JSON-safe, kind-specific attrs (documented below). */
  attrs: Record<string, unknown>;
}

/**
 * Endpoint attrs: { method, path, statusSeen: number[], requiresAuth: boolean,
 *   contentTypeSeen: string[], requestContentTypeSeen: string[], headerNamesSeen: string[],
 *   headerReportingCount: number, headerPresence: Record<string, number>,
 *   headerValuesSeen: Record<string, string[]>,
 *   setCookieFlags: Record<string, { httponly: boolean; secure: boolean; samesite?: string }>,
 *   reflectedBody: string[], reflectedLocation: string[], serverErrorCount: number,
 *   sources: string[], firstSeen, lastSeen }
 *   (response aggregates — see src/surface/facts.ts; absent on nodes stored before
 *   they existed, which read as "never reported")
 *   name = `${method} ${path}`; qualifiedName = `${target}|${path}|${method}`
 * Page attrs: { url (origin + path of the page url first seen), sources: string[], firstSeen, lastSeen }
 *   qualifiedName = `${target}|page:${normalizedUrl}`
 * Functionality attrs: { pageRef (normalizedPageUrl), description?, evidence: string[],
 *   sources: string[], firstSeen, lastSeen }; qualifiedName = `${target}|fn:${pageRef}::${name}`
 *   written by an access claim (the latest accepted claim replaces them):
 *   { intendedRoles: string[] (normalized, sorted unique), intendedBecause: string,
 *     intendedProvenance: "declared" | "agent-inferred", intendedEvidence: string[] }
 * Param attrs: { location: ParamLocation }
 *   qualifiedName = `${endpointQn}|param:${location}:${name}`
 * Cookie attrs: { seenOn: string[] (endpoint qns, sorted, capped 50) }
 *   qualifiedName = `${target}|cookie:${name}`
 * Role attrs: { origin: "given" | "agent-created", rank?: number, note?: string,
 *   sources: string[], firstSeen, lastSeen }
 *   qualifiedName = `${target}|role:${normalizedRoleName}`
 * Endpoint/Functionality attrs written by verdict claims: { verdicts: VerdictRecord[]
 *   (at most 20, one per rule — by direct mutation, never through upsertNode) }
 */

export type SurfaceEdgeKind = "contains" | "calls" | "takes" | "receives" | "wires";
/** Page->Page "loads" edges are deferred by design ruling (v1 omits them). */

export interface SurfaceEdge {
  readonly kind: SurfaceEdgeKind;
  /** Node id of the source (e.g. Page for `contains`, Functionality for `calls`). */
  readonly from: string;
  /** Node id of the target (e.g. Functionality for `contains`, Endpoint for `calls`). */
  readonly to: string;
  readonly provenance: Provenance;
  /** Observation ids (stored, namespaced `batch:<n>/<id>`). Sorted, unique, capped 100. */
  evidence: string[];
  /** Optional human note (e.g. wiring claim description). */
  note?: string;
}

export type ObservationSource = "puppeteer" | "burp-proxy" | "burp-request" | "openapi" | "manual";

/** Set-Cookie attributes — never the value. */
export interface SetCookieFacts {
  readonly name: string;
  readonly httponly?: boolean;
  readonly secure?: boolean;
  readonly samesite?: string;
  readonly domain?: string;
  readonly path?: string;
}

export interface Observation {
  /** Unique within the ingest call; stored namespaced as `batch:<n>/<id>`. */
  readonly id: string;
  readonly source: ObservationSource;
  /** Page the browser showed when this request fired (pages only; absent for pure-API scans). */
  readonly pageUrl?: string;
  readonly request: { method: string; url: string; contentType?: string };
  readonly params?: { name: string; in: ParamLocation }[];
  readonly cookies?: string[];
  /** The role the request was sent as; absent = untagged (belongs to no role). */
  readonly as?: { role: string };
  readonly response?: {
    status: number;
    /** MIME only. */
    contentType?: string;
    /** Every response header name seen, lowercased. */
    headerNames?: string[];
    /** Values, ONLY for the allowlisted non-secret headers (design §7.1). */
    headers?: Record<string, string>;
    /** Attributes only — never the value. */
    setCookies?: SetCookieFacts[];
    /** Param NAMES whose value reappeared. */
    reflected?: { body?: string[]; location?: string[] };
  };
  readonly note?: string;
}

/** A role stated by the analyst (`origin: "given"`, ranks allowed) or created by the agent. */
export interface RoleInput {
  readonly name: string;
  readonly rank?: number;
  readonly origin: "given" | "agent-created";
  readonly note?: string;
}

/** Intended roles of a functionality — declared by the analyst or inferred by the agent. */
export interface AccessClaim {
  readonly name: string;
  readonly pageUrl?: string;
  readonly roles: string[];
  readonly because: string;
  readonly provenance: "declared" | "agent-inferred";
  readonly evidence: string[];
}

export type VerdictOutcome = "confirmed" | "not-exploitable" | "inconclusive";

/** An analyst verdict on one lead; `ref` resolves with the query tool's resolution order. */
export interface VerdictClaim {
  readonly ref: string;
  readonly ruleId: string;
  readonly outcome: VerdictOutcome;
  readonly note?: string;
  readonly evidence: string[];
}

/** One stored verdict, by rule, on the lead's subject (an Endpoint or Functionality). */
export interface VerdictRecord {
  readonly ruleId: string;
  readonly outcome: VerdictOutcome;
  readonly note?: string;
  /** Observation ids (stored). */
  readonly evidence: string[];
  readonly firstSeen: string;
  readonly lastSeen: string;
}

export interface FunctionalityClaim {
  readonly name: string;
  readonly pageUrl: string;
  readonly description?: string;
  /** Observation ids — of this ingest call (raw ids) or stored ids (`batch:<n>/<id>`). */
  readonly evidence: string[];
}

export interface WiringClaim {
  /** Functionality NAMES (resolved against all functionalities of the target). */
  readonly from: string;
  readonly to: string;
  readonly description?: string;
  readonly evidence: string[];
}

export interface IngestInput {
  readonly target: string;
  readonly scope?: string[];
  readonly observations: Observation[];
  /** Upserted as Role nodes (cap 20 per target). */
  readonly roles?: RoleInput[];
  readonly claims?: {
    functionalities?: FunctionalityClaim[];
    wiring?: WiringClaim[];
    access?: AccessClaim[];
    verdicts?: VerdictClaim[];
  };
}

/** Response facts a stored observation keeps — the only response detail stored
 *  beyond `status` (header VALUES only for the allowlisted names, see facts.ts). */
export interface ResponseSeen {
  readonly contentTypes: string[];
  /** Header names reported across the merged observations; lowercased, sorted unique. */
  readonly headerNames: string[];
  /** Values seen per allowlisted header, at most 3 each (first-seen order). */
  readonly headerValues: Record<string, string[]>;
  /** By cookie name; the latest observation's flags win. */
  readonly setCookies: SetCookieFacts[];
  /** Param NAMES whose value reappeared in the body / in a redirect location. */
  readonly reflectedBody: string[];
  readonly reflectedLocation: string[];
  /** Merged observations that reported `headerNames` — an observation that did not
   *  report them is "unknown", never "none" (design §7.1). */
  readonly headerReportingCount: number;
}

/** `request.url` and `pageUrl` are stored reduced to origin + path (stripToOriginPath);
 *  `request.contentType` is stored as its MIME alone (mimeOf — parameters never reach storage);
 *  `response` carries only `status` — every other response fact lives in `responseSeen`. */
export interface StoredObservation extends Observation {
  /** `${method}|${normalizedPath}|${sorted "${location}:${name}" params}|${status ?? ""}|${normalizedRole ?? ""}|${scheme ?? ""}|${requestMime ?? ""}`
   *  — computed from the stored fields at ingest and recomputed from them when a v1 snapshot is
   *  restored (store.ts), so the same request always finds the observation it belongs to. */
  readonly signature: string;
  /** ALL sources that ever saw this signature (sorted, unique). */
  readonly sources: string[];
  readonly count: number;
  readonly firstSeen: string;
  readonly lastSeen: string;
  readonly batch: number;
  /** The citable id: `batch:<batch>/${id}`. */
  readonly storedId: string;
  /** Mutable scope flag, recomputed in place on scope change (SurfaceNode parity). */
  outOfScope: boolean;
  readonly endpointQn: string;
  readonly pageQn?: string;
  readonly responseSeen: ResponseSeen;
}

export interface SurfaceMeta {
  lastIngest: string;
  sources: string[];
  observationCount: number;
  ingestCalls: number;
  batchSeq: number;
}

export interface SurfaceSnapshot {
  /** SNAPSHOT_VERSION (src/surface/store.ts). */
  readonly v: 2;
  readonly target: string;
  scope: string[];
  meta: SurfaceMeta;
  nodes: SurfaceNode[];
  edges: SurfaceEdge[];
  observations: StoredObservation[];
}

/** A stored observation as snapshot v1 kept it: the stored fields without the
 *  role tag and the response facts, `request.url` raw (query and fragment
 *  included, no contentType), `response` the status alone, and a 4-component
 *  signature (`method|path|params|status`). */
export type StoredObservationV1 = Omit<StoredObservation, "request" | "response" | "as" | "responseSeen"> & {
  readonly request: { method: string; url: string };
  readonly response?: { status: number };
};

/** The snapshot as the closegraph before roles and response facts wrote it.
 *  restoreSurfaceStore converts it to v2 in memory; a read never rewrites it. */
export type SurfaceSnapshotV1 = Omit<SurfaceSnapshot, "v" | "observations"> & {
  readonly v: 1;
  observations: StoredObservationV1[];
};

export function makeSurfaceNodeId(kind: SurfaceNodeKind, qualifiedName: string): string {
  return `${kind}:${qualifiedName}`;
}

/** `${METHOD} ${path}` — method upper-cased and trimmed. */
export function endpointRef(method: string, path: string): string {
  return `${method.trim().toUpperCase()} ${path}`;
}

/** `METHOD /path` -> { method, path }; undefined when the ref has no leading method token. */
export function parseEndpointRef(ref: string): { method: string; path: string } | undefined {
  const space = ref.indexOf(" ");
  if (space <= 0) return undefined;
  const method = ref.slice(0, space).toUpperCase();
  const path = ref.slice(space + 1);
  if (!/^[A-Z]+$/.test(method) || path.length === 0) return undefined;
  return { method, path };
}

/** `${pageUrl} :: ${name}` — pageUrl is the normalized page url (caller normalizes). */
export function functionalityRef(pageUrl: string, name: string): string {
  return `${pageUrl} :: ${name}`;
}
