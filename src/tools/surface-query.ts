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
 * See docs/superpowers/specs/2026-11-18-closegraph-blackbox-surface-design.md.
 */
import type { Info } from "@opencode/plugin/promise/tool";
import { readOnlyNote, type SurfaceService } from "../surface/surface-service.js";
import type { SurfaceStore } from "../surface/store.js";
import { normalizeEndpointPath, normalizeTarget } from "../surface/normalize.js";
import { resolveSurfaceRef } from "../surface/resolve.js";
import { capabilityOf, tipsOf } from "../surface/derived.js";
import { intendedLine, matrixLine, orphanVerdicts, rolesLine, tipsBlock, untaggedLine } from "../surface/render.js";
import { rollupOf, sortTips } from "../surface/tips.js";
import type { SurfaceEdge, SurfaceNode, StoredObservation } from "../surface/types.js";

/** Every rendered list caps at 10 with the hidden count disclosed. */
const LIST_CAP = 10;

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

function renderEndpoint(store: SurfaceStore, node: SurfaceNode, note: string): string {
  const edges = store.edgesOf(node.id);
  const params = edges
    .filter((e) => e.kind === "takes" && e.to !== node.id)
    .map((e) => store.node(e.to)!)
    .sort((a, b) => a.name.localeCompare(b.name));
  const cookies = edges
    .filter((e) => e.kind === "receives" && e.to !== node.id)
    .map((e) => store.node(e.to)!)
    .sort((a, b) => a.name.localeCompare(b.name));
  const calledBy = edges
    .filter((e) => e.kind === "calls" && e.to === node.id)
    .map((e) => store.node(e.from)!)
    .map(fnRef)
    .sort();
  const evidence = store.observations().filter((o) => o.endpointQn === node.qualifiedName);
  // who reached it, as which role, and what is worth trying — derived, never stored
  const capability = capabilityOf(store);
  const tips = tipsOf(store);
  const untagged = untaggedLine(capability.untagged.get(node.id) ?? 0);

  const paramEntries = [
    ...params.map((p) => `${p.name} (${p.attrs.location})`),
    ...cookies.map((c) => `${c.name} (cookie)`),
  ];
  const lines = [
    headerLine(store, note),
    `endpoint: ${node.name}`,
    `provenance: ${node.provenance} (${(node.attrs.sources as string[]).join(", ")})`,
    paramEntries.length > 0 ? `params (${paramEntries.length}): ${paramEntries.join(", ")}` : "params: —",
    cookies.length > 0 ? `cookies: ${cookies.map((c) => c.name).join(", ")}` : "cookies: —",
    requiresAuthLine(node),
    `roles: ${rolesLine(capability.byEndpoint.get(node.id), capability.roles)}`,
    ...(untagged === undefined ? [] : [untagged]),
    ...tipsBlock("tips", tips.get(node.id) ?? [], LIST_CAP, orphanVerdicts(store, tips, node.id)),
    calledBy.length > 0 ? `called by functionalities: ${joinCapped(calledBy)}` : "called by functionalities: —",
    evidenceLine(evidence),
    `out of scope: ${node.outOfScope ? "yes" : "no"}`,
  ];
  return lines.join("\n");
}

function renderFunctionality(store: SurfaceStore, node: SurfaceNode, note: string): string {
  const edges = store.edgesOf(node.id);
  const calls = edges
    .filter((e) => e.kind === "calls" && e.from === node.id)
    .map((e) => store.node(e.to)!.name)
    .sort();
  const wiredTo = edges
    .filter((e) => e.kind === "wires")
    .map((e) => store.node(e.from === node.id ? e.to : e.from)!)
    .map(fnRef)
    .sort();
  const evidence = (node.attrs.evidence as string[])
    .map((id) => store.observation(id))
    .filter((o): o is StoredObservation => o !== undefined);
  // the matrix, the intent, and the leads: its endpoints' roll-up beside its own tips — never a second copy that would need its own verdict.
  // The rolled-up lines sit on the endpoints, so each names its subject: a verdict goes to the node a line names.
  const capability = capabilityOf(store);
  const tips = tipsOf(store);
  const shown = sortTips([...rollupOf(tips, store, node.id), ...(tips.get(node.id) ?? [])]);

  const lines = [
    headerLine(store, note),
    `functionality: ${fnRef(node)}`,
    `page: ${node.attrs.pageRef}`,
    ...(node.attrs.description ? [`description: ${node.attrs.description}`] : []),
    `calls (${calls.length}): ${joinCapped(calls)}`,
    `wired to (${wiredTo.length}): ${joinCapped(wiredTo)}`,
    `matrix: ${matrixLine(capability.byFunctionality.get(node.id), capability.roles)}`,
    intendedLine(capability.intent.get(node.id)),
    ...tipsBlock("tips", shown, LIST_CAP, orphanVerdicts(store, tips, node.id), { store, nodeId: node.id }),
    evidenceLine(evidence),
  ];
  return lines.join("\n");
}

function renderPage(store: SurfaceStore, node: SurfaceNode, note: string): string {
  const functionalities = store
    .edgesOf(node.id)
    .filter((e) => e.kind === "contains" && e.from === node.id)
    .map((e) => store.node(e.to)!)
    .map(fnRef)
    .sort();
  return [
    headerLine(store, note),
    `page: ${node.attrs.url}`,
    `functionalities (${functionalities.length}): ${joinCapped(functionalities)}`,
  ].join("\n");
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
          content: `surface query: ${ref} matched a ${node.kind} node — not rendered here: ${node.qualifiedName}${note}`,
          metadata,
        };
      } catch (error) {
        return { content: `surface query: ${error instanceof Error ? error.message : String(error)}` };
      }
    },
  };
}
