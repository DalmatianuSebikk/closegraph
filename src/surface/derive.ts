/**
 * Deterministic ingest derivation: raw observations + agent claims → surface
 * graph. The ONLY write path into the store. Observations are ground truth;
 * claims are validated wholesale (unknown evidence → the whole claim is
 * rejected, never partially applied).
 */
import { inScope, type SurfaceStore } from "./store";
import {
  authRequired,
  mimeOf,
  normalizeEndpointPath,
  normalizePageUrl,
  normalizeRoleName,
  normalizeTarget,
  observationSignature,
  stripToOriginPath,
  urlPathname,
} from "./normalize";
import { assertHeadersAllowed, endpointFactsAttrs, responseSeenOf, sanitizeResponse, type SanitizedResponse } from "./facts";
import { resolveSurfaceRef } from "./resolve";
import { tipsOf } from "./derived";
import { leadRef } from "./render";
import {
  makeSurfaceNodeId,
  type IngestInput,
  type Observation,
  type Provenance,
  type StoredObservation,
  type SurfaceNode,
  type SurfaceNodeKind,
  type VerdictRecord,
} from "./types";

/** Why one claim was rejected — the summary reads the same for every claim kind. */
type RejectedClaim = { kind: "functionality" | "wiring" | "access" | "verdict"; name: string; reason: string };

export interface IngestResult {
  target: string;
  scopeChanged: boolean;
  scope: string[];
  created: Partial<Record<SurfaceNodeKind, number>>;
  updated: Partial<Record<SurfaceNodeKind, number>>;
  edgesCreated: number;
  edgesMerged: number;
  observations: { total: number; new: number; merged: number; outOfScope: number };
  /** Normalized names of the Role nodes this call created (declared or auto-created), sorted. */
  rolesCreated: string[];
  /** The same names by who stated them — the summary names the agent's own inventions. */
  rolesCreatedBy: { "agent-created": string[]; given: string[] };
  /** Role nodes of the target after the call — the summary's honest total. */
  rolesTotal: number;
  rejectedClaims: RejectedClaim[];
  /**
   * Verdicts this call stored under a rule no tip has on their subject. Stored
   * all the same — the analyst's record — and named here with the tips there,
   * because such a verdict ticks none of them.
   */
  unmatchedVerdicts: UnmatchedVerdict[];
}

/** A verdict stored under a rule no tip has on its subject. */
export interface UnmatchedVerdict {
  /** The subject as the query tool resolves it: `METHOD /path`, or a functionality's ref. */
  ref: string;
  ruleId: string;
  /** Rules of the tips on that subject, sorted — the ids a verdict there must name to tick. Empty when it has no tip. */
  tipRules: string[];
}

/** Code-unit order — what `.sort()` gives a string array — for one key of two fields. */
function order(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const COOKIE_SEEN_CAP = 50;
/** Roles per target — past it the whole call is rejected before anything is stored (design §7.2). */
export const ROLES_CAP = 20;
/** Verdict records per node, one per rule. */
const VERDICTS_CAP = 20;

/**
 * The whole-call gate, run before the store is touched in any way: duplicate
 * observation ids · a scope rule carrying credentials, a query string or a
 * fragment · a response header value outside the allowlist · a blank `as.role`
 * or role name · a `rank` on a role not declared as given, or one that is not
 * a finite number · an access claim without roles · a verdict claim without
 * ref or ruleId.
 */
export function validateIngest(input: IngestInput): void {
  const seenIds = new Set<string>();
  for (const obs of input.observations) {
    if (seenIds.has(obs.id)) throw new Error(`duplicate observation id: ${obs.id}`);
    seenIds.add(obs.id);
  }
  for (const rule of input.scope ?? []) {
    // credentials in a rule's authority (`scheme://user:pw@host…`) would be stored and echoed
    // with every scope line. Checked before the query/fragment rule, whose message echoes the
    // rule in full; this one names the rule with the userinfo removed. The rule is tested
    // trimmed — a leading space must not hide it — and a protocol-relative `//user:pw@host`
    // is an authority too, with no scheme for the anchor to find
    const trimmed = rule.trim();
    const authority = /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\/([^/?#]*)/.exec(trimmed);
    const at = authority === null ? -1 : authority[1].lastIndexOf("@");
    if (authority !== null && at !== -1) {
      const scheme = trimmed.slice(0, trimmed.indexOf("//")); // "https:" — "" when the rule is protocol-relative
      throw new Error(`scope rule must not carry credentials: ${scheme}//${authority[1].slice(at + 1)}…`);
    }
    if (rule.includes("?") || rule.includes("#")) {
      throw new Error(`scope rule must not contain a query string or fragment: ${rule}`);
    }
  }
  assertHeadersAllowed(input.observations);
  for (const obs of input.observations) {
    if (obs.as !== undefined) normalizeRoleName(obs.as.role);
  }
  // ranks are the analyst's alone — the agent must not invent them — and a rank is a
  // finite number: NaN and ±Infinity are numbers to typeof and would reach the matrix order
  for (const role of input.roles ?? []) {
    const name = normalizeRoleName(role.name);
    if (role.rank !== undefined && role.origin !== "given") {
      throw new Error(`rank is analyst-declared only (role ${name})`);
    }
    if (role.rank !== undefined && !Number.isFinite(role.rank)) {
      throw new Error(`rank must be a finite number (role ${name})`);
    }
  }
  for (const claim of input.claims?.access ?? []) {
    if (claim.roles.length === 0) throw new Error(`access claim ${claim.name}: roles must list at least one role`);
    for (const role of claim.roles) normalizeRoleName(role);
  }
  for (const claim of input.claims?.verdicts ?? []) {
    if (claim.ref.length === 0 || claim.ruleId.length === 0) throw new Error("verdict claim needs a ref and a ruleId");
  }
}

/**
 * The roles cap (design §7.2): existing roles ∪ declared ∪ named by `as` must
 * fit ROLES_CAP. Past it the whole call is rejected BEFORE anything is stored
 * — an observation is never stored under a role that has no node, and never
 * silently untagged. Returns the names that do not exist yet (normalized, sorted).
 */
function gateRolesCap(store: SurfaceStore, input: IngestInput, target: string): string[] {
  const existing = store.nodesOf("Role").map((n) => n.qualifiedName.slice(`${target}|role:`.length));
  const existingSet = new Set(existing);
  const wouldAdd = new Set<string>();
  for (const role of input.roles ?? []) {
    const name = normalizeRoleName(role.name);
    if (!existingSet.has(name)) wouldAdd.add(name);
  }
  for (const obs of input.observations) {
    if (obs.as === undefined) continue;
    const name = normalizeRoleName(obs.as.role);
    if (!existingSet.has(name)) wouldAdd.add(name);
  }
  const additions = [...wouldAdd].sort();
  if (existing.length + additions.length > ROLES_CAP) {
    // `existing none` when the target has no roles yet — never a dangling `existing ;`
    throw new Error(`roles cap exceeded (${ROLES_CAP}): existing ${existing.length > 0 ? existing.join(", ") : "none"}; would add ${additions.join(", ")}`);
  }
  return additions;
}

export function deriveIngest(store: SurfaceStore, input: IngestInput, nowIso: string): IngestResult {
  validateIngest(input);
  const target = normalizeTarget(input.target);
  if (target !== store.target) throw new Error(`target mismatch: ${input.target} (store: ${store.target})`);
  // nothing is stored yet: the roles cap rejects the whole call here, scope and batch included
  const newRoles = gateRolesCap(store, input, target);

  const created: Partial<Record<SurfaceNodeKind, number>> = {};
  const updated: Partial<Record<SurfaceNodeKind, number>> = {};
  const bump = (map: Partial<Record<SurfaceNodeKind, number>>, kind: SurfaceNodeKind) => {
    map[kind] = (map[kind] ?? 0) + 1;
  };
  const rejectedClaims: IngestResult["rejectedClaims"] = [];
  let edgesCreated = 0;
  let edgesMerged = 0;

  let scopeChanged = false;
  if (input.scope !== undefined) {
    store.setScope(input.scope);
    scopeChanged = true;
  }
  const scope = store.scope();

  const batch = store.nextBatch();
  const rawToStored = new Map<string, string>();
  // Signature merge: an incoming observation whose signature was seen before
  // (this batch or any earlier one) merges into that stored observation, so
  // stored ids stay citable across sessions.
  const signatureIndex = new Map<string, string>(store.observations().map((o) => [o.signature, o.storedId]));

  interface Derived {
    obs: Observation;
    /** The storable view of `obs.response`; undefined when there was no response. */
    sanitized: SanitizedResponse | undefined;
    stored: StoredObservation;
    method: string;
    path: string;
  }
  const derived: Derived[] = [];

  for (const obs of input.observations) {
    const method = obs.request.method.trim().toUpperCase();
    const url = stripToOriginPath(obs.request.url);
    const path = normalizeEndpointPath(urlPathname(obs.request.url));
    const requestMime = mimeOf(obs.request.contentType);
    // the request as it is stored: the reduced url and the MIME alone. The signature is
    // computed from it — `http://x/a` and `https://x/a`, or a JSON and an XML body on one
    // route, are two observations, each its own evidence for a tip to cite
    const request: StoredObservation["request"] = { method, url, ...(requestMime === undefined ? {} : { contentType: requestMime }) };
    const sanitized = obs.response === undefined ? undefined : sanitizeResponse(obs.response);
    const signature = observationSignature(method, path, { ...obs, request });
    const existingStoredId = signatureIndex.get(signature);
    const storedId = existingStoredId ?? `batch:${batch}/${obs.id}`;
    signatureIndex.set(signature, storedId);
    rawToStored.set(obs.id, storedId);
    // An explicit field list, never a spread of the raw observation: urls are
    // reduced to origin + path, the request content type to its MIME (design
    // §7.1), and the response contributes only its status — every other
    // response fact goes through responseSeen (allowlisted). params and
    // cookies are copied field by field too: a param is a name and a
    // location, a cookie is a name — an undocumented `value` never reaches
    // storage, whatever the tool host did or did not strip.
    const stored: StoredObservation = {
      id: obs.id,
      source: obs.source,
      ...(obs.pageUrl === undefined ? {} : { pageUrl: stripToOriginPath(obs.pageUrl) }),
      request,
      ...(obs.as === undefined ? {} : { as: { role: normalizeRoleName(obs.as.role) } }),
      ...(obs.params === undefined ? {} : { params: obs.params.map((p) => ({ name: p.name, in: p.in })) }),
      ...(obs.response === undefined ? {} : { response: { status: obs.response.status } }),
      ...(obs.note === undefined ? {} : { note: obs.note }),
      ...(obs.cookies === undefined ? {} : { cookies: obs.cookies.filter((cookie) => typeof cookie === "string") }),
      responseSeen: responseSeenOf(sanitized),
      signature,
      sources: [obs.source],
      count: 1,
      firstSeen: nowIso,
      lastSeen: nowIso,
      batch,
      storedId,
      outOfScope: scope.length > 0 && !inScope(scope, url),
      endpointQn: `${target}|${path}|${method}`,
      pageQn: obs.pageUrl ? `${target}|page:${normalizePageUrl(obs.pageUrl)}` : undefined,
    };
    derived.push({ obs, sanitized, method, path, stored });
  }

  const obsCounts = { total: input.observations.length, new: 0, merged: 0, outOfScope: 0 };
  for (const d of derived) {
    const res = store.upsertObservation(d.stored);
    if (res === "created") obsCounts.new++;
    else obsCounts.merged++;
    if (d.stored.outOfScope) obsCounts.outOfScope++;
  }

  /** Node provenance: observation-derived nodes are "observed" (or "openapi"),
   *  and never change after creation — the first sighting sticks. */
  const obsProvenance = (obs: Observation): Provenance => (obs.source === "openapi" ? "openapi" : "observed");

  for (const d of derived) {
    const { obs, sanitized, stored, method, path } = d;
    const evidence = [stored.storedId];
    const endpointQn = stored.endpointQn!;
    const endpointId = makeSurfaceNodeId("Endpoint", endpointQn);
    const existing = store.findByQualifiedName("Endpoint", endpointQn);
    const endpoint: SurfaceNode = {
      id: endpointId,
      kind: "Endpoint",
      name: `${method} ${path}`,
      qualifiedName: endpointQn,
      provenance: existing?.provenance ?? obsProvenance(obs),
      outOfScope: false,
      attrs: {
        method,
        path,
        statusSeen: obs.response?.status !== undefined ? [obs.response.status] : [],
        requiresAuth: existing?.attrs.requiresAuth === true || authRequired(obs),
        ...endpointFactsAttrs(existing?.attrs ?? {}, sanitized, obs.request.contentType),
        sources: [obs.source],
        firstSeen: nowIso,
        lastSeen: nowIso,
      },
    };
    bump(store.upsertNode(endpoint) === "created" ? created : updated, "Endpoint");

    // Param and Cookie nodes derive from the stored (explicit) lists, never the raw input
    const paramSeen = new Set<string>();
    for (const p of stored.params ?? []) {
      const key = `${p.in}:${p.name}`;
      if (paramSeen.has(key)) continue;
      paramSeen.add(key);
      const pqn = `${endpointQn}|param:${key}`;
      const paramNode: SurfaceNode = {
        id: makeSurfaceNodeId("Param", pqn),
        kind: "Param",
        name: p.name,
        qualifiedName: pqn,
        provenance: existing?.provenance ?? obsProvenance(obs),
        outOfScope: false,
        attrs: { location: p.in, sources: [obs.source], firstSeen: nowIso, lastSeen: nowIso },
      };
      bump(store.upsertNode(paramNode) === "created" ? created : updated, "Param");
      store.addEdge({
        kind: "takes",
        from: endpointId,
        to: paramNode.id,
        provenance: obsProvenance(obs),
        evidence,
      }) === "created" ? edgesCreated++ : edgesMerged++;
    }

    for (const cookie of stored.cookies ?? []) {
      const cqn = `${target}|cookie:${cookie}`;
      const cookieId = makeSurfaceNodeId("Cookie", cqn);
      const cookieNode: SurfaceNode = {
        id: cookieId,
        kind: "Cookie",
        name: cookie,
        qualifiedName: cqn,
        provenance: existing?.provenance ?? obsProvenance(obs),
        outOfScope: false,
        attrs: { seenOn: [endpointQn], sources: [obs.source], firstSeen: nowIso, lastSeen: nowIso },
      };
      bump(store.upsertNode(cookieNode) === "created" ? created : updated, "Cookie");
      // seenOn is documented as capped 50 — trim after the union
      const node = store.node(cookieId)!;
      const priorSeenOn = node.attrs.seenOn as string[];
      const seenOn = [...new Set(priorSeenOn)].sort();
      if (seenOn.length !== priorSeenOn.length || seenOn.length > COOKIE_SEEN_CAP) {
        node.attrs.seenOn = seenOn.slice(0, COOKIE_SEEN_CAP);
      }
      store.addEdge({
        kind: "receives",
        from: endpointId,
        to: cookieId,
        provenance: obsProvenance(obs),
        evidence,
      }) === "created" ? edgesCreated++ : edgesMerged++;
    }

    if (obs.pageUrl) {
      const pageQn = stored.pageQn!;
      const existingPage = store.findByQualifiedName("Page", pageQn);
      const page: SurfaceNode = {
        id: makeSurfaceNodeId("Page", pageQn),
        kind: "Page",
        name: normalizePageUrl(obs.pageUrl),
        qualifiedName: pageQn,
        provenance: existingPage?.provenance ?? obsProvenance(obs),
        outOfScope: false,
        attrs: { url: stripToOriginPath(obs.pageUrl), sources: [obs.source], firstSeen: nowIso, lastSeen: nowIso },
      };
      bump(store.upsertNode(page) === "created" ? created : updated, "Page");
    }
  }

  // Role nodes. Declared roles (`roles[]`) upsert first so a role the analyst
  // stated is never created as agent-created by an observation naming it;
  // the cap has already admitted every name below.
  const rolesCreatedBy: IngestResult["rolesCreatedBy"] = { "agent-created": [], given: [] };
  for (const role of input.roles ?? []) {
    const name = normalizeRoleName(role.name);
    const qn = `${target}|role:${name}`;
    const existing = store.findByQualifiedName("Role", qn);
    // never the reverse: an agent-created declaration does not downgrade a given role
    if (existing?.provenance === "declared" && role.origin !== "given") continue;
    // a rank is only ever read from `roles[]`; a later declaration without one keeps the analyst's
    const rank = role.rank ?? (role.origin === "given" && typeof existing?.attrs.rank === "number" ? existing.attrs.rank : undefined);
    const attrs: Record<string, unknown> = {
      origin: role.origin,
      ...(rank !== undefined ? { rank } : {}),
      ...(role.note !== undefined ? { note: role.note } : {}),
      sources: ["agent"],
      firstSeen: nowIso,
      lastSeen: nowIso,
    };
    if (store.upsertNode({ id: makeSurfaceNodeId("Role", qn), kind: "Role", name: qn, qualifiedName: qn, provenance: role.origin === "given" ? "declared" : "agent-inferred", outOfScope: false, attrs }) === "created") {
      bump(created, "Role");
      rolesCreatedBy[role.origin].push(name);
    } else {
      bump(updated, "Role");
    }
  }
  // Observations are ground truth: traffic is never dropped for a missing
  // declaration — an `as` naming a role without a node creates it as
  // agent-created, sourced from the observations tagged as it. An existing
  // role is left exactly as it is.
  const asSources = new Map<string, string[]>();
  for (const obs of input.observations) {
    if (obs.as === undefined) continue;
    const name = normalizeRoleName(obs.as.role);
    const sources = asSources.get(name) ?? [];
    if (!sources.includes(obs.source)) sources.push(obs.source);
    asSources.set(name, sources);
  }
  for (const name of newRoles) {
    const qn = `${target}|role:${name}`;
    if (store.findByQualifiedName("Role", qn) !== undefined) continue;
    bump(
      store.upsertNode({
        id: makeSurfaceNodeId("Role", qn),
        kind: "Role",
        name: qn,
        qualifiedName: qn,
        provenance: "agent-inferred",
        outOfScope: false,
        attrs: { origin: "agent-created", sources: (asSources.get(name) ?? []).sort(), firstSeen: nowIso, lastSeen: nowIso },
      }) === "created"
        ? created
        : updated,
      "Role",
    );
    rolesCreatedBy["agent-created"].push(name);
  }

  /** Resolve a claim evidence id: raw id of this batch, or an already-stored id. */
  const resolveEvidence = (ids: readonly string[]): { storedIds: string[]; bad?: string } => {
    const storedIds: string[] = [];
    for (const id of ids) {
      const storedId = rawToStored.get(id) ?? (store.observation(id) ? id : undefined);
      if (storedId === undefined) return { storedIds: [], bad: id };
      if (!storedIds.includes(storedId)) storedIds.push(storedId);
    }
    return { storedIds };
  };

  /** The evidence gate every claim kind shares: the cited ids must resolve, all
   *  of them, or the whole claim is rejected (nothing partial). Returns the
   *  stored ids, or undefined after pushing the rejection. */
  const admitEvidence = (kind: RejectedClaim["kind"], name: string, ids: readonly string[] | undefined): string[] | undefined => {
    const evidenceIds = ids ?? [];
    if (evidenceIds.length === 0) {
      rejectedClaims.push({ kind, name, reason: "no evidence cited" });
      return undefined;
    }
    const { storedIds, bad } = resolveEvidence(evidenceIds);
    if (bad !== undefined) {
      rejectedClaims.push({ kind, name, reason: `unknown evidence id: ${bad}` });
      return undefined;
    }
    return storedIds;
  };

  for (const claim of input.claims?.functionalities ?? []) {
    const storedIds = admitEvidence("functionality", claim.name, claim.evidence);
    if (storedIds === undefined) continue;
    const pageRef = normalizePageUrl(claim.pageUrl);
    const pageQn = `${target}|page:${pageRef}`;
    const existingPage = store.findByQualifiedName("Page", pageQn);
    bump(
      store.upsertNode({
        id: makeSurfaceNodeId("Page", pageQn),
        kind: "Page",
        name: pageRef,
        qualifiedName: pageQn,
        provenance: existingPage?.provenance ?? "agent-inferred",
        outOfScope: false,
        attrs: { url: stripToOriginPath(claim.pageUrl), sources: ["agent"], firstSeen: nowIso, lastSeen: nowIso },
      }) === "created"
        ? created
        : updated,
      "Page",
    );
    const fnQn = `${target}|fn:${pageRef}::${claim.name}`;
    const fnId = makeSurfaceNodeId("Functionality", fnQn);
    const fnAttrs: Record<string, unknown> = {
      pageRef,
      evidence: storedIds,
      sources: ["agent"],
      firstSeen: nowIso,
      lastSeen: nowIso,
    };
    if (claim.description !== undefined) fnAttrs.description = claim.description;
    bump(
      store.upsertNode({
        id: fnId,
        kind: "Functionality",
        name: claim.name,
        qualifiedName: fnQn,
        provenance: "agent-inferred",
        outOfScope: false,
        attrs: fnAttrs,
      }) === "created"
        ? created
        : updated,
      "Functionality",
    );
    store.addEdge({
      kind: "contains",
      from: makeSurfaceNodeId("Page", pageQn),
      to: fnId,
      provenance: "agent-inferred",
      evidence: storedIds,
    }) === "created" ? edgesCreated++ : edgesMerged++;
    // calls edges: group the evidence observations by the endpoint they hit
    const byEndpoint = new Map<string, string[]>();
    for (const storedId of storedIds) {
      const eqn = store.observation(storedId)!.endpointQn;
      const list = byEndpoint.get(eqn) ?? [];
      if (!list.includes(storedId)) list.push(storedId);
      byEndpoint.set(eqn, list);
    }
    for (const [eqn, ids] of byEndpoint) {
      store.addEdge({
        kind: "calls",
        from: fnId,
        to: makeSurfaceNodeId("Endpoint", eqn),
        provenance: "agent-inferred",
        evidence: ids,
      }) === "created" ? edgesCreated++ : edgesMerged++;
    }
  }

  // Wiring claims run after functionality claims so same-call names resolve.
  for (const claim of input.claims?.wiring ?? []) {
    const label = `${claim.from} -> ${claim.to}`;
    const storedIds = admitEvidence("wiring", label, claim.evidence);
    if (storedIds === undefined) continue;
    const fns = store.nodesOf("Functionality");
    const from = fns.filter((f) => f.name === claim.from);
    const to = fns.filter((f) => f.name === claim.to);
    const reject = (reason: string) => rejectedClaims.push({ kind: "wiring", name: label, reason });
    if (from.length === 0) reject(`unknown functionality: ${claim.from}`);
    else if (from.length > 1) reject(`ambiguous functionality: ${claim.from} (${from.length} matches)`);
    else if (to.length === 0) reject(`unknown functionality: ${claim.to}`);
    else if (to.length > 1) reject(`ambiguous functionality: ${claim.to} (${to.length} matches)`);
    else {
      const edge = {
        kind: "wires" as const,
        from: from[0].id,
        to: to[0].id,
        provenance: "agent-inferred" as const,
        evidence: storedIds,
        ...(claim.description !== undefined ? { note: claim.description } : {}),
      };
      store.addEdge(edge) === "created" ? edgesCreated++ : edgesMerged++;
    }
  }

  for (const claim of input.claims?.access ?? []) {
    const storedIds = admitEvidence("access", claim.name, claim.evidence);
    if (storedIds === undefined) continue;
    // the name resolves within the claim's page when it names one — the same name on
    // two pages is two functionalities; without a page the name must be unique
    const pageRef = claim.pageUrl === undefined ? undefined : normalizePageUrl(claim.pageUrl);
    const named = store.nodesOf("Functionality").filter((f) => f.name === claim.name);
    const fns = pageRef === undefined ? named : named.filter((f) => f.attrs.pageRef === pageRef);
    if (fns.length === 0) {
      rejectedClaims.push({ kind: "access", name: claim.name, reason: `unknown functionality: ${claim.name}` });
      continue;
    }
    if (fns.length > 1) {
      rejectedClaims.push({ kind: "access", name: claim.name, reason: `ambiguous functionality: ${claim.name} (${fns.length} matches)` });
      continue;
    }
    const fn = fns[0]!;
    // a declared intent is the analyst's word — an agent guess never overwrites it
    if (fn.attrs.intendedProvenance === "declared" && claim.provenance !== "declared") {
      rejectedClaims.push({ kind: "access", name: claim.name, reason: "a declared access claim already exists — agent guess ignored" });
      continue;
    }
    // direct mutation, never upsertNode: a later claim REPLACES the intent
    // (the store's array union would pile guesses on top of each other)
    fn.attrs.intendedRoles = [...new Set(claim.roles.map(normalizeRoleName))].sort();
    fn.attrs.intendedBecause = claim.because;
    fn.attrs.intendedProvenance = claim.provenance;
    fn.attrs.intendedEvidence = storedIds;
    fn.attrs.lastSeen = nowIso;
  }

  // Verdict claims: one record per rule on the lead's subject. `ruleId` is not
  // validated against a pack — a verdict for an unknown rule is stored and
  // rendered as such later; the result names the ones no tip has (below).
  const storedVerdicts: { subjectId: string; ruleId: string }[] = [];
  for (const claim of input.claims?.verdicts ?? []) {
    const storedIds = admitEvidence("verdict", claim.ref, claim.evidence);
    if (storedIds === undefined) continue;
    const resolved = resolveSurfaceRef(store, target, claim.ref);
    if (resolved === undefined) {
      rejectedClaims.push({ kind: "verdict", name: claim.ref, reason: `unknown ref: ${claim.ref}` });
      continue;
    }
    if ("ambiguous" in resolved) {
      rejectedClaims.push({ kind: "verdict", name: claim.ref, reason: `ambiguous ref: ${claim.ref} (${resolved.ambiguous.length} matches)` });
      continue;
    }
    // the subject: the endpoint or functionality itself; a param's verdict lands on
    // its endpoint (qualifiedName before `|param:`) — anything else is not a lead's subject
    let subject = resolved.node;
    if (subject.kind === "Param") {
      subject = store.findByQualifiedName("Endpoint", subject.qualifiedName.slice(0, subject.qualifiedName.indexOf("|param:"))) ?? subject;
    }
    if (subject.kind !== "Endpoint" && subject.kind !== "Functionality") {
      rejectedClaims.push({ kind: "verdict", name: claim.ref, reason: "verdicts attach to an endpoint or functionality" });
      continue;
    }
    // direct mutation, never upsertNode: records are objects and the store
    // unions array attrs by String(el) — a union would duplicate every record
    const verdicts = (subject.attrs.verdicts as VerdictRecord[] | undefined) ?? [];
    const prior = verdicts.find((v) => v.ruleId === claim.ruleId);
    if (prior === undefined && verdicts.length >= VERDICTS_CAP) {
      rejectedClaims.push({ kind: "verdict", name: claim.ref, reason: `verdict cap (${VERDICTS_CAP} rules) reached on this node` });
      continue;
    }
    const record: VerdictRecord = {
      ruleId: claim.ruleId,
      outcome: claim.outcome,
      ...(claim.note !== undefined ? { note: claim.note } : {}),
      evidence: storedIds,
      firstSeen: prior?.firstSeen ?? nowIso,
      lastSeen: nowIso,
    };
    if (prior === undefined) verdicts.push(record);
    else verdicts[verdicts.indexOf(prior)] = record; // latest wins, firstSeen kept
    subject.attrs.verdicts = verdicts;
    subject.attrs.lastSeen = nowIso;
    storedVerdicts.push({ subjectId: subject.id, ruleId: claim.ruleId });
  }

  store.recomputeScope(); // ALWAYS — scope flags reflect the final rules
  store.touch(
    [...new Set(input.observations.map((obs) => obs.source))],
    nowIso,
  );

  // tips are derived, and a tip reads the verdict with ITS rule id on ITS
  // subject — so a record under a rule no tip has there ticks nothing. It is
  // the analyst's record and stays; the result names it with the tips there
  const tips = tipsOf(store);
  const unmatchedVerdicts: UnmatchedVerdict[] = [];
  for (const { subjectId, ruleId } of storedVerdicts) {
    const own = tips.get(subjectId) ?? [];
    if (own.some((tip) => tip.ruleId === ruleId)) continue;
    const ref = leadRef(store, { onRef: subjectId });
    if (unmatchedVerdicts.some((v) => v.ref === ref && v.ruleId === ruleId)) continue;
    unmatchedVerdicts.push({ ref, ruleId, tipRules: [...new Set(own.map((tip) => tip.ruleId))].sort() });
  }
  unmatchedVerdicts.sort((a, b) => order(a.ref, b.ref) || order(a.ruleId, b.ruleId));

  return {
    target,
    scopeChanged,
    scope: store.scope(),
    created,
    updated,
    edgesCreated,
    edgesMerged,
    observations: obsCounts,
    rolesCreated: [...rolesCreatedBy["agent-created"], ...rolesCreatedBy.given].sort(),
    rolesCreatedBy: { "agent-created": rolesCreatedBy["agent-created"].sort(), given: rolesCreatedBy.given.sort() },
    rolesTotal: store.nodesOf("Role").length,
    rejectedClaims,
    unmatchedVerdicts,
  };
}
