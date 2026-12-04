/**
 * closegraph_surface_query: read side of the black-box surface family.
 * Resolves one ref through resolveSurfaceRef (exact node id > functionality
 * `url :: name` > page url > `METHOD /path` > bare path with disambiguation)
 * and renders the node's facts with the same honesty rules as the code-graph
 * tools — caps disclosed, exact totals, provenance and scope flags always explicit.
 * An endpoint also shows who reached it as which role and its tips; a
 * functionality its role matrix, its intended roles, and its endpoints' tips
 * beside its own (src/surface/render.ts) — a rolled-up line names the
 * endpoint it sits on, which is where its verdict goes. A kind this tool
 * does not render (Param, Cookie, Role) is said so — it matched, it is not
 * "no match".
 *
 * The node views the surface RPC shares (src/surface-rpc-methods.ts) live here
 * and are exported: evidenceOf, the endpoint / functionality / page sections
 * (the fact lines below, by group and without the header), functionalityTips —
 * so the TUI's inspector carries the same lines this tool prints. The renderers
 * below only lay those sections out in one block.
 * See docs/superpowers/specs/2026-11-18-closegraph-blackbox-surface-design.md.
 */
import type { Info } from "@opencode/plugin/promise/tool";
import { readOnlyNote, type SurfaceService } from "../surface/surface-service.js";
import type { SurfaceStore } from "../surface/store.js";
import { normalizeEndpointPath, normalizeTarget } from "../surface/normalize.js";
import { resolveSurfaceRef } from "../surface/resolve.js";
import { capabilityOf, tipsOf } from "../surface/derived.js";
import { intendedLine, matrixLine, orphanVerdicts, rolesLine, tipsBlock, untaggedLine } from "../surface/render.js";
import { rollupOf, sortTips, type Tip } from "../surface/tips.js";
import type { SurfaceEdge, SurfaceNode, StoredObservation } from "../surface/types.js";

/** Every rendered list caps at 10 with the hidden count disclosed. */
const LIST_CAP = 10;

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function noMatch(ref: string): string {
  return `surface query: no match for ${ref} — closegraph_surface_report lists pages, functionalities, and endpoints`;
}

/** `note` is readOnlyNote(handle): empty unless the target's snapshot is read-only. */
function headerLine(store: SurfaceStore, note: string): string {
  const meta = store.meta();
  return `closegraph surface — target: ${store.target} (last ingest ${meta.lastIngest}, sources: ${[...meta.sources].sort().join(", ")})${note}`;
}

function joinCapped(refs: string[]): string {
  const shown = refs.slice(0, LIST_CAP).join(", ");
  const hidden = refs.length - LIST_CAP;
  return hidden > 0 ? `${shown}, … +${hidden} more` : shown;
}

function fnRef(node: SurfaceNode): string {
  return `${node.attrs.pageRef} :: ${node.name}`;
}

/**
 * The stored observations a node rests on, in storedId order: an endpoint's are
 * the observations of its route; a functionality's are those its claim cites;
 * a page's are the requests the browser fired on it; a param's, a cookie's and
 * a role's are the observations that name it.
 */
export function evidenceOf(store: SurfaceStore, node: SurfaceNode): StoredObservation[] {
  switch (node.kind) {
    case "Endpoint":
      return store.observations().filter((o) => o.endpointQn === node.qualifiedName);
    case "Functionality": {
      const cited = Array.isArray(node.attrs.evidence) ? (node.attrs.evidence as string[]) : [];
      return cited
        .map((id) => store.observation(id))
        .filter((o): o is StoredObservation => o !== undefined)
        .sort((a, b) => byString(a.storedId, b.storedId));
    }
    case "Page":
      return store.observations().filter((o) => o.pageQn === node.qualifiedName);
    case "Param": {
      // `<endpoint qualifiedName>|param:<location>:<name>`
      const endpointQn = node.qualifiedName.slice(0, node.qualifiedName.indexOf("|param:"));
      return store
        .observations()
        .filter((o) => o.endpointQn === endpointQn && (o.params ?? []).some((p) => p.name === node.name && p.in === node.attrs.location));
    }
    case "Cookie":
      return store.observations().filter((o) => (o.cookies ?? []).includes(node.name));
    case "Role":
      return store.observations().filter((o) => o.as?.role === bareRoleName(store, node));
  }
}

/** A Role node's bare name: its `name` and qualifiedName are both `<target>|role:<name>` (derive.ts), and observations are tagged with the bare one. */
export function bareRoleName(store: SurfaceStore, node: SurfaceNode): string {
  const prefix = `${store.target}|role:`;
  return node.qualifiedName.startsWith(prefix) ? node.qualifiedName.slice(prefix.length) : node.qualifiedName;
}

function evidenceLine(observations: StoredObservation[]): string {
  const sources = [...new Set(observations.flatMap((o) => o.sources))].sort().join(", ");
  const first = observations.map((o) => o.firstSeen).sort()[0];
  const last = observations.map((o) => o.lastSeen).sort().at(-1);
  return `evidence: ${observations.length} observation(s) — sources ${sources} — first ${first}, last ${last}`;
}

function requiresAuthLine(node: SurfaceNode): string {
  if (!node.attrs.requiresAuth) return "requires auth: no (never challenged — absence is not proof)";
  const statusSeen = node.attrs.statusSeen as number[];
  if (statusSeen.includes(401)) return "requires auth: yes (401 observed)";
  if (statusSeen.includes(403)) return "requires auth: yes (403 observed)";
  return "requires auth: yes (redirect to login observed)";
}

/** One entry of an endpoint's `params (N):` line: a param with its location, a cookie as `cookie`. */
export interface EndpointChip {
  name: string;
  location: string;
}

/** An endpoint's params and cookies through its `takes` / `receives` edges, by name. */
function endpointParams(store: SurfaceStore, node: SurfaceNode): { params: SurfaceNode[]; cookies: SurfaceNode[] } {
  const edges = store.edgesOf(node.id);
  const byName = (a: SurfaceNode, b: SurfaceNode) => a.name.localeCompare(b.name);
  return {
    params: edges.filter((e) => e.kind === "takes" && e.to !== node.id).map((e) => store.node(e.to)!).sort(byName),
    cookies: edges.filter((e) => e.kind === "receives" && e.to !== node.id).map((e) => store.node(e.to)!).sort(byName),
  };
}

const chipsOf = ({ params, cookies }: { params: SurfaceNode[]; cookies: SurfaceNode[] }): EndpointChip[] => [
  ...params.map((p) => ({ name: p.name, location: String(p.attrs.location) })),
  ...cookies.map((c) => ({ name: c.name, location: "cookie" })),
];

/** An endpoint's param chips — the entries of its `params (N):` line, in that order. */
export function endpointChips(store: SurfaceStore, node: SurfaceNode): EndpointChip[] {
  return chipsOf(endpointParams(store, node));
}

/**
 * An endpoint's answer in sections: the query tool prints them as one block,
 * the surfaceDetail rpc carries each by its field. What the payload carries
 * structured (the roles line, the tips, the scope flag) is a section of its own
 * or left out here; the fact lines are the tool's, verbatim.
 */
export interface EndpointSections {
  /** `endpoint:` → `provenance:` → `params (N):` → `cookies:` → `requires auth:` */
  readonly head: readonly string[];
  /** `untagged: N`, when traffic of the endpoint belongs to no role. */
  readonly untagged?: string;
  /** Who reached it as which role: render.ts's rolesLine, without a label. */
  readonly rolesLine: string;
  /** `called by functionalities:` → `evidence:` */
  readonly tail: readonly string[];
}

export function endpointSections(store: SurfaceStore, node: SurfaceNode): EndpointSections {
  const { params, cookies } = endpointParams(store, node);
  const entries = chipsOf({ params, cookies }).map((chip) => `${chip.name} (${chip.location})`);
  const calledBy = store
    .edgesOf(node.id)
    .filter((e) => e.kind === "calls" && e.to === node.id)
    .map((e) => store.node(e.from)!)
    .map(fnRef)
    .sort();
  // who reached it, as which role — derived, never stored
  const capability = capabilityOf(store);
  const untagged = untaggedLine(capability.untagged.get(node.id) ?? 0);
  return {
    head: [
      `endpoint: ${node.name}`,
      `provenance: ${node.provenance} (${(node.attrs.sources as string[]).join(", ")})`,
      entries.length > 0 ? `params (${entries.length}): ${entries.join(", ")}` : "params: —",
      cookies.length > 0 ? `cookies: ${cookies.map((c) => c.name).join(", ")}` : "cookies: —",
      requiresAuthLine(node),
    ],
    ...(untagged === undefined ? {} : { untagged }),
    rolesLine: rolesLine(capability.byEndpoint.get(node.id), capability.roles),
    tail: [
      calledBy.length > 0 ? `called by functionalities: ${joinCapped(calledBy)}` : "called by functionalities: —",
      evidenceLine(evidenceOf(store, node)),
    ],
  };
}

/** One block: identity and auth, who reached it, what is worth trying, then its place in the graph. */
function renderEndpoint(store: SurfaceStore, node: SurfaceNode, note: string): string {
  const s = endpointSections(store, node);
  const tips = tipsOf(store);
  return [
    headerLine(store, note),
    ...s.head,
    `roles: ${s.rolesLine}`,
    ...(s.untagged === undefined ? [] : [s.untagged]),
    ...tipsBlock("tips", tips.get(node.id) ?? [], LIST_CAP, orphanVerdicts(store, tips, node.id)),
    ...s.tail,
    `out of scope: ${node.outOfScope ? "yes" : "no"}`,
  ].join("\n");
}

/** The tips a functionality's block lists: its endpoints' roll-up beside its own, in tip order — never a second copy that would need its own verdict. */
export function functionalityTips(store: SurfaceStore, tips: Map<string, Tip[]>, functionalityId: string): Tip[] {
  return sortTips([...rollupOf(tips, store, functionalityId), ...(tips.get(functionalityId) ?? [])]);
}

/** A functionality's flow neighbours, as the query tool lists them: the endpoints it calls by name, the functionalities wired to it by ref. */
export function functionalityLinks(store: SurfaceStore, node: SurfaceNode): { endpoints: SurfaceNode[]; wiredTo: SurfaceNode[] } {
  const edges = store.edgesOf(node.id);
  return {
    endpoints: edges
      .filter((e) => e.kind === "calls" && e.from === node.id)
      .map((e) => store.node(e.to)!)
      .sort((a, b) => byString(a.name, b.name)),
    wiredTo: edges
      .filter((e) => e.kind === "wires")
      .map((e) => store.node(e.from === node.id ? e.to : e.from)!)
      .sort((a, b) => byString(fnRef(a), fnRef(b))),
  };
}

/**
 * A functionality's answer in sections (the endpoint's twin, see
 * EndpointSections): the fact lines the query tool prints, and the role-aware
 * lines render.ts makes — the matrix and the intent — without their labels.
 */
export interface FunctionalitySections {
  /** `functionality:` → `page:` → `description:` */
  readonly head: readonly string[];
  /** `calls (N):` → `wired to (N):` */
  readonly flow: readonly string[];
  /** render.ts's matrixLine. */
  readonly matrix: string;
  /** render.ts's intendedLine: `intended for …`. */
  readonly intended: string;
  /** `evidence: N observation(s) — …` */
  readonly evidence: string;
}

export function functionalitySections(store: SurfaceStore, node: SurfaceNode): FunctionalitySections {
  const { endpoints, wiredTo } = functionalityLinks(store, node);
  const calls = endpoints.map((endpoint) => endpoint.name);
  const wires = wiredTo.map(fnRef);
  const capability = capabilityOf(store);
  return {
    head: [
      `functionality: ${fnRef(node)}`,
      `page: ${node.attrs.pageRef}`,
      ...(node.attrs.description ? [`description: ${node.attrs.description}`] : []),
    ],
    flow: [`calls (${calls.length}): ${joinCapped(calls)}`, `wired to (${wires.length}): ${joinCapped(wires)}`],
    matrix: matrixLine(capability.byFunctionality.get(node.id), capability.roles),
    intended: intendedLine(capability.intent.get(node.id)),
    evidence: evidenceLine(evidenceOf(store, node)),
  };
}

/** One block: identity, flow, the role matrix and the intent, the leads, then the evidence. */
function renderFunctionality(store: SurfaceStore, node: SurfaceNode, note: string): string {
  const s = functionalitySections(store, node);
  const tips = tipsOf(store);
  // the rolled-up lines sit on the endpoints, so each names its subject: a verdict goes to the node a line names
  return [
    headerLine(store, note),
    ...s.head,
    ...s.flow,
    `matrix: ${s.matrix}`,
    s.intended,
    ...tipsBlock("tips", functionalityTips(store, tips, node.id), LIST_CAP, orphanVerdicts(store, tips, node.id), { store, nodeId: node.id }),
    s.evidence,
  ].join("\n");
}

/** The functionalities a page contains, through its `contains` edges. */
export function pageFunctionalities(store: SurfaceStore, page: SurfaceNode): SurfaceNode[] {
  return store
    .edgesOf(page.id)
    .filter((e) => e.kind === "contains" && e.from === page.id)
    .map((e) => store.node(e.to)!);
}

/** A page's fact lines: its url, then the functionalities it contains. */
export function pageLines(store: SurfaceStore, node: SurfaceNode): string[] {
  const functionalities = pageFunctionalities(store, node)
    .map(fnRef)
    .sort();
  return [`page: ${node.attrs.url}`, `functionalities (${functionalities.length}): ${joinCapped(functionalities)}`];
}

function renderPage(store: SurfaceStore, node: SurfaceNode, note: string): string {
  return [headerLine(store, note), ...pageLines(store, node)].join("\n");
}

/** What is said about a kind this tool does not render (Param, Cookie, Role — reachable by exact node id): it matched; it is not "no match". */
export function unrenderedLine(node: SurfaceNode): string {
  return `matched a ${node.kind} node — not rendered here: ${node.qualifiedName}`;
}

/** JSON-safe copies for metadata: no undefined-valued keys cross the boundary. */
function jsonSafeEdges(edges: SurfaceEdge[]): SurfaceEdge[] {
  return edges.map(({ note, ...rest }) => (note === undefined ? rest : { ...rest, note }));
}

export function createSurfaceQueryTool(surface: SurfaceService): Info {
  return {
    name: "closegraph_surface_query",
    description:
      "Query the black-box surface graph of one target by ref: functionality `<page-url> :: <name>`, page url, endpoint `METHOD /path`, or a bare path (lists every method when ambiguous). " +
      "Every fact is observed-raw and carries provenance, evidence, and an out-of-scope flag. " +
      "An endpoint shows who reached it as which role, and its tips — what is worth testing, each with the stored observations it rests on and the verdict posted for it; a functionality shows its role matrix, its intended roles, and its endpoints' tips beside its own, a rolled-up line ending with the endpoint it sits on (`[on METHOD /path]`). " +
      "A tip is a nudge, never a finding: test it, then ingest the raw observations and post a verdict on the lead's subject — the ref printed on its line (`[on …]`; the functionality itself when the line prints none) — not on a functionality that merely shows the lead in its roll-up. " +
      "closegraph_surface_report lists what exists to query and the open leads.",
    input: {
      type: "object",
      properties: {
        target: { type: "string", description: "Hostname (+port when non-default) — scheme ignored" },
        ref: { type: "string", description: "functionality `url :: name`, page url, `METHOD /path`, or bare path" },
      },
      required: ["target", "ref"],
      additionalProperties: false,
    },
    async execute(input: { target: string; ref: string }, _ctx) {
      try {
        const target = normalizeTarget(input.target); // throws on invalid target
        // never-ingested target: honest no-match, and no empty handle is cached
        if (!(await surface.list()).includes(target)) {
          return { content: noMatch(input.ref) };
        }
        // a read-only target (newer snapshot) opens as an empty store: nothing
        // matches, so every line printed about it — the no-match line included — says so
        const handle = await surface.get(target);
        const store = handle.store;
        const note = readOnlyNote(handle);
        const ref = input.ref.trim();

        const resolved = resolveSurfaceRef(store, target, ref);
        if (resolved === undefined) return { content: noMatch(input.ref) + note };

        // bare path with several methods: disambiguation payload lists all
        if ("ambiguous" in resolved) {
          const matches = resolved.ambiguous;
          const content = [
            headerLine(store, note),
            `ambiguous path ${normalizeEndpointPath(ref)} — ${matches.length} endpoints match:`,
            ...matches.map((m) => `  ${m.name}`),
          ].join("\n");
          return { content, metadata: { matches } };
        }

        const { node } = resolved;
        const metadata = { node, edges: jsonSafeEdges(store.edgesOf(node.id)) };
        if (node.kind === "Endpoint") return { content: renderEndpoint(store, node, note), metadata };
        if (node.kind === "Functionality") return { content: renderFunctionality(store, node, note), metadata };
        if (node.kind === "Page") return { content: renderPage(store, node, note), metadata };
        // a kind this tool does not render (Param, Cookie, Role — reachable by exact node id) DID
        // match: say so and hand back the node — it is not "no match"
        return {
          content: `surface query: ${ref} ${unrenderedLine(node)}${note}`,
          metadata,
        };
      } catch (error) {
        return { content: `surface query: ${error instanceof Error ? error.message : String(error)}` };
      }
    },
  };
}
