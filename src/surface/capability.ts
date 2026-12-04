/**
 * Derived capability: who reached which endpoint as which role (design §7.4)
 * and the role gaps that follow from the intents (design §7.5). A pure read
 * over the snapshot — nothing here is stored and nothing here writes; the
 * per-store cache lives in src/surface/derived.ts.
 *
 * Classification of one stored observation as a role (it adds its `count`):
 * `denied` — authRequired (401/403, or a 3xx to a login path, read from the
 * first `location` value it kept or from its `redirect:` note); `ok` — any
 * other 2xx/3xx; `other` — everything else, a request with no response at
 * all included. Observations without `as` belong to no column: they are
 * counted as untagged and nothing else.
 *
 * Unknown is not "no": a role that never reached an endpoint has no counts,
 * so its cell is `?` — never `ok`, never `denied`. A functionality's cell is
 * rolled up from its endpoints' own cells, so a role that reached one of them
 * but never tried another is partial (`~`) there — never `ok`.
 */
import { authRequired } from "./normalize";
import type { SurfaceStore } from "./store";
import { makeSurfaceNodeId, type SurfaceNode } from "./types";

export type Cell = "ok" | "denied" | "~" | "?";

export interface EndpointRoleStat {
  role: string;
  /** 2xx, or a 3xx that does not redirect to a login path. */
  ok: number;
  /** 401/403, or a 3xx to a login path (authRequired). */
  denied: number;
  /** Every other status; a request with no response counts here and has no status to list. */
  other: number;
  /** Raw statuses seen as this role; sorted by status. */
  statuses: { status: number; count: number }[];
}

/** One Role node. `name` is the bare role — the part after `|role:`. */
export interface RoleInfo {
  name: string;
  /** Analyst-declared; higher means more privileged. Absent = no order. */
  rank?: number;
  origin: "given" | "agent-created";
}

/** A functionality's access claim, as its node stores it (design §7.5). */
export interface FunctionalityIntent {
  /** Normalized, sorted unique. */
  roles: string[];
  provenance: "declared" | "agent-inferred";
  because: string;
}

/** A role that reached an endpoint that is not meant for it (design §7.5). */
export interface RoleGap {
  endpointId: string;
  role: string;
  /** The union over every functionality calling the endpoint. */
  intendedRoles: string[];
  /** `declared` when any of those functionalities' intents is. */
  provenance: "declared" | "agent-inferred";
  /** Their reasons — the analyst's first, each once — joined with "; ". */
  because: string;
  /** The endpoint's observations as the role: the first 10 stored ids, storedId order. */
  evidence: string[];
  /** The exact number of stored observations the gap rests on — the total `evidence` is capped from. */
  evidenceTotal: number;
}

export interface Capability {
  /** Every Role node: rank descending, unranked last, then name. */
  roles: RoleInfo[];
  /** endpointId → role → stat; only pairs with tagged traffic. Endpoint order = qualifiedName, role order = `roles`. */
  byEndpoint: Map<string, Map<string, EndpointRoleStat>>;
  /** endpointId → observations without `as` (by `count`). */
  untagged: Map<string, number>;
  /**
   * functionalityId → role → cell; every known role has a cell. Rolled up from the
   * endpoints the functionality calls (rollUp): all ok → ok · all denied → denied ·
   * none exercised as the role → ? · anything partial → ~ · calls nothing → ?.
   */
  byFunctionality: Map<string, Map<string, Cell>>;
  /** functionalityId → its access claim. */
  intent: Map<string, FunctionalityIntent>;
  /** Sorted by endpointId, then role name. */
  gaps: RoleGap[];
}

/** Stored ids one gap cites. */
const GAP_EVIDENCE_CAP = 10;

/** No counts at all — cellOf reads it as `?`: the role never reached that endpoint. */
const NO_TRAFFIC = { ok: 0, denied: 0, other: 0 };

/** none → "?" · only ok → "ok" · only denied → "denied" · else "~" */
export function cellOf(stat: { ok: number; denied: number; other: number }): Cell {
  if (stat.ok === 0 && stat.denied === 0 && stat.other === 0) return "?";
  if (stat.denied === 0 && stat.other === 0) return "ok";
  if (stat.ok === 0 && stat.other === 0) return "denied";
  return "~";
}

/**
 * A functionality's cell for one role, rolled up from the cells of the
 * endpoints it calls (design §7.4): all `ok` → `ok` · all `denied` →
 * `denied` · none exercised → `?` · anything partial → `~`. A role that
 * reached one endpoint but never tried another is partial — never `ok` — so
 * a never-tried state-changing endpoint stays visible.
 */
function rollUp(cells: readonly Cell[]): Cell {
  if (cells.length === 0 || cells.every((c) => c === "?")) return "?"; // calls nothing, or never exercised as the role
  if (cells.every((c) => c === "ok")) return "ok";
  if (cells.every((c) => c === "denied")) return "denied";
  return "~";
}

/** One (endpoint, role) pair while counting. */
interface PairTally {
  role: string;
  ok: number;
  denied: number;
  other: number;
  byStatus: Map<number, number>;
  storedIds: string[];
}

export function deriveCapability(store: SurfaceStore): Capability {
  const roles = rolesOf(store);
  const roleOrder = new Map(roles.map((r, i) => [r.name, i] as const));
  // a role without a node cannot happen through ingest; it would sort after the known ones
  const inRoleOrder = (a: string, b: string) =>
    (roleOrder.get(a) ?? roles.length) - (roleOrder.get(b) ?? roles.length) || byString(a, b);

  // (endpoint, role) counts — one pass over the stored observations
  const pairs = new Map<string, Map<string, PairTally>>(); // endpoint qualifiedName → role → tally
  const untaggedOf = new Map<string, number>(); // endpoint qualifiedName → count
  for (const obs of store.observations()) {
    if (obs.as === undefined) {
      untaggedOf.set(obs.endpointQn, (untaggedOf.get(obs.endpointQn) ?? 0) + obs.count);
      continue;
    }
    const role = obs.as.role;
    let byRole = pairs.get(obs.endpointQn);
    if (byRole === undefined) pairs.set(obs.endpointQn, (byRole = new Map()));
    let tally = byRole.get(role);
    if (tally === undefined) {
      byRole.set(role, (tally = { role, ok: 0, denied: 0, other: 0, byStatus: new Map(), storedIds: [] }));
    }
    const status = obs.response?.status;
    const location = obs.responseSeen.headerValues.location?.[0];
    const denied = authRequired({
      response: status === undefined ? undefined : { status, ...(location === undefined ? {} : { headers: { location } }) },
      note: obs.note,
    });
    tally[denied ? "denied" : status !== undefined && status >= 200 && status < 400 ? "ok" : "other"] += obs.count;
    if (status !== undefined) tally.byStatus.set(status, (tally.byStatus.get(status) ?? 0) + obs.count);
    tally.storedIds.push(obs.storedId);
  }

  const endpointQns = [...pairs.keys()].sort();
  const byEndpoint = new Map<string, Map<string, EndpointRoleStat>>();
  for (const qn of endpointQns) {
    const tallies = [...pairs.get(qn)!.values()].sort((a, b) => inRoleOrder(a.role, b.role));
    byEndpoint.set(makeSurfaceNodeId("Endpoint", qn), new Map(tallies.map(statOf)));
  }
  const untagged = new Map<string, number>();
  for (const qn of [...untaggedOf.keys()].sort()) {
    untagged.set(makeSurfaceNodeId("Endpoint", qn), untaggedOf.get(qn)!);
  }

  // intents, and the `calls` edges: what each functionality calls, who calls each endpoint
  const functionalities = store.nodesOf("Functionality");
  const intent = new Map<string, FunctionalityIntent>();
  const calledBy = new Map<string, string[]>(); // functionalityId → endpoint ids
  const callersOf = new Map<string, string[]>(); // endpointId → functionality ids
  for (const fn of functionalities) {
    const claim = intentOf(fn);
    if (claim !== undefined) intent.set(fn.id, claim);
    for (const edge of store.edgesOf(fn.id)) {
      if (edge.kind !== "calls" || edge.from !== fn.id) continue;
      pushTo(calledBy, fn.id, edge.to);
      pushTo(callersOf, edge.to, fn.id);
    }
  }

  // functionality × role: rolled up from each called endpoint's OWN cell
  const byFunctionality = new Map<string, Map<string, Cell>>();
  for (const fn of functionalities) {
    const cells = new Map<string, Cell>();
    for (const { name } of roles) {
      const endpointCells = (calledBy.get(fn.id) ?? []).map((endpointId) => cellOf(byEndpoint.get(endpointId)?.get(name) ?? NO_TRAFFIC));
      cells.set(name, rollUp(endpointCells));
    }
    byFunctionality.set(fn.id, cells);
  }

  // role gaps. An endpoint nobody stated intent for is never a gap — a gap
  // needs an intent to violate.
  const rankOf = new Map(roles.flatMap((r) => (r.rank === undefined ? [] : [[r.name, r.rank] as const])));
  const gaps: RoleGap[] = [];
  for (const qn of endpointQns) {
    const endpointId = makeSurfaceNodeId("Endpoint", qn);
    const intents = (callersOf.get(endpointId) ?? []).flatMap((id) => intent.get(id) ?? []);
    if (intents.length === 0) continue;
    gaps.push(...gapsOn(endpointId, pairs.get(qn)!.values(), intents, rankOf));
  }

  return { roles, byEndpoint, untagged, byFunctionality, intent, gaps };
}

/**
 * The role gaps on one endpoint (design §7.5): every role that reached it
 * (`ok` or `~`) while it is intended for other roles — unless a rank excuses
 * it: a role ranked at or above the lowest ranked intended role is allowed.
 * `intents` are the access claims of the functionalities calling it.
 */
function gapsOn(endpointId: string, tallies: Iterable<PairTally>, intents: FunctionalityIntent[], rankOf: Map<string, number>): RoleGap[] {
  const intendedRoles = [...new Set(intents.flatMap((i) => i.roles))].sort();
  // Infinity when no intended role is ranked: then a rank excuses nothing, only a listing does
  const lowestIntendedRank = Math.min(...intendedRoles.flatMap((name) => rankOf.get(name) ?? []));
  // the analyst's reason leads; each reason is cited once
  const analystFirst = [...intents].sort((a, b) => (a.provenance === b.provenance ? 0 : a.provenance === "declared" ? -1 : 1));
  const provenance = intents.some((i) => i.provenance === "declared") ? "declared" : "agent-inferred";
  const because = [...new Set(analystFirst.map((i) => i.because))].join("; ");
  const gaps: RoleGap[] = [];
  for (const tally of tallies) {
    const cell = cellOf(tally);
    if (cell !== "ok" && cell !== "~") continue;
    if (intendedRoles.includes(tally.role)) continue;
    const rank = rankOf.get(tally.role);
    if (rank !== undefined && rank >= lowestIntendedRank) continue;
    gaps.push({
      endpointId,
      role: tally.role,
      intendedRoles,
      provenance,
      because,
      evidence: tally.storedIds.slice(0, GAP_EVIDENCE_CAP),
      evidenceTotal: tally.storedIds.length,
    });
  }
  return gaps.sort((a, b) => byString(a.role, b.role));
}

function byString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function pushTo(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

function statOf(t: PairTally): [string, EndpointRoleStat] {
  const statuses = [...t.byStatus].sort(([a], [b]) => a - b).map(([status, count]) => ({ status, count }));
  return [t.role, { role: t.role, ok: t.ok, denied: t.denied, other: t.other, statuses }];
}

/** Every Role node in matrix order: rank descending, unranked last, then name. A stored rank
 *  that is not a finite number (NaN, ±Infinity) reads as no rank — it would otherwise print as
 *  one and poison the comparator. */
function rolesOf(store: SurfaceStore): RoleInfo[] {
  const prefix = `${store.target}|role:`;
  return store
    .nodesOf("Role")
    .map((node): RoleInfo => {
      const rank = node.attrs.rank;
      return {
        name: node.qualifiedName.slice(prefix.length),
        ...(typeof rank === "number" && Number.isFinite(rank) ? { rank } : {}),
        origin: node.attrs.origin === "given" ? "given" : "agent-created",
      };
    })
    .sort((a, b) => {
      if (a.rank !== undefined && b.rank !== undefined) return a.rank === b.rank ? byString(a.name, b.name) : b.rank - a.rank;
      if (a.rank === undefined && b.rank === undefined) return byString(a.name, b.name);
      return a.rank === undefined ? 1 : -1;
    });
}

/** The access claim stored on a functionality (attrs written by derive.ts); undefined when it has none. */
function intentOf(fn: SurfaceNode): FunctionalityIntent | undefined {
  const roles = fn.attrs.intendedRoles;
  const because = fn.attrs.intendedBecause;
  if (!Array.isArray(roles) || roles.length === 0 || typeof because !== "string") return undefined;
  return {
    roles: [...roles] as string[],
    provenance: fn.attrs.intendedProvenance === "declared" ? "declared" : "agent-inferred",
    because,
  };
}
