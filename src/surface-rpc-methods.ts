/**
 * Surface RPC method handlers (design §7.8): five read-only methods the TUI's
 * /surface route codes against, each a thin read over the shared SurfaceService
 * — the same store, derived data and line renderers the surface tools answer
 * from. A fact line is the query tool's own (its node views are exported from
 * src/tools/surface-query.ts); what the tool prints behind a label — the roles
 * line, a functionality's intended roles — rides its own field here.
 *
 * Honesty rules, as everywhere in the family: every cap is paired with its
 * exact total; a miss is a typed payload — an unknown target names the targets
 * that exist, an unknown or ambiguous ref names what matched — and anything the
 * service throws becomes the typed unavailable, never a 500 across the
 * boundary. Absent optional fields are OMITTED, never undefined-valued: the
 * host's output validation rejects those.
 */
import type {
  SurfaceDetailPayload,
  SurfaceEndpointCard,
  SurfaceEnvelope,
  SurfaceFunctionalityRow,
  SurfaceLead,
  SurfaceMatrixCell,
  SurfaceNotFoundPayload,
  SurfaceOverviewPayload,
  SurfacePageFunctionality,
  SurfacePagePayload,
  SurfacePageRow,
  SurfacePalettePayload,
  SurfaceTargetRow,
  SurfaceTargetsPayload,
  SurfaceTipRow,
  SurfaceVerdict,
  UnavailablePayload,
  SurfaceWorkspacePayload,
  SurfaceWorkspaceResult,
} from "../rpc/index.js";
import { optionalNumberField, optionalStringField, stringField, type Handler } from "./rpc-methods.js";
import { capabilityOf, tipsOf } from "./surface/derived.js";
import { cellOf, type Cell, type EndpointRoleStat, type FunctionalityIntent, type RoleInfo } from "./surface/capability.js";
import { normalizeTarget, urlPathname } from "./surface/normalize.js";
import { leadRef, orphanVerdicts, rolesLine, type OrphanVerdict } from "./surface/render.js";
import { resolveSurfaceRef } from "./surface/resolve.js";
import type { SurfaceHandle, SurfaceService } from "./surface/surface-service.js";
import type { SurfaceStore } from "./surface/store.js";
import { isStateChanging, leadsOf, markerFor, tipCounts, type Tip } from "./surface/tips.js";
import type { SurfaceNode, VerdictRecord } from "./surface/types.js";
import { counts, testedCounts, unmappedEndpoints } from "./tools/surface-report.js";
import {
  bareRoleName,
  endpointChips,
  endpointSections,
  evidenceOf,
  functionalityLinks,
  functionalitySections,
  functionalityTips,
  pageFunctionalities,
  pageLines,
  unrenderedLine,
} from "./tools/surface-query.js";

/** Tips listed in one detail payload; the exact total rides beside them. */
const TIPS_CAP = 10;
/** Evidence ids listed in one detail payload; the exact total rides beside them. */
const EVIDENCE_CAP = 10;
/** Palette matches when the caller sends no limit — the graph palette's default. */
const PALETTE_LIMIT = 20;
/** Palette search order: pages, then functionalities, then endpoints — the outline's order. */
const PALETTE_KINDS = ["Page", "Functionality", "Endpoint"] as const;

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function unavailable(err: unknown): UnavailablePayload {
  return { error: "unavailable", message: err instanceof Error ? err.message : String(err) };
}

/** The miss of a ref on a known target: nothing matched, so there is nothing to suggest. */
function miss(): SurfaceNotFoundPayload {
  return { error: "not-found", ambiguous: [], suggestions: [] };
}

/** The last ingest's time; null when the target was never ingested, or opens read-only. */
const lastIngestOf = (handle: SurfaceHandle): string | null => handle.store.meta().lastIngest || null;

/** The envelope of one known target's handle: target, freshness, scope — and the read-only flag when this version cannot open the snapshot. */
function envelopeOf(handle: SurfaceHandle): SurfaceEnvelope {
  return {
    target: handle.target,
    lastIngest: lastIngestOf(handle),
    scope: handle.store.scope(),
    ...(handle.readOnly ? { readOnly: true as const } : {}),
  };
}

/**
 * The ref that opens a node again — a row's, a lead's and a palette match's:
 * a page's url, a lead's subject form (`METHOD /path`, `<pageRef> :: <name>`),
 * and, for the kinds only an exact node id reaches, that id.
 */
function refOf(store: SurfaceStore, node: SurfaceNode): string {
  if (node.kind === "Page") return node.name;
  if (node.kind === "Endpoint" || node.kind === "Functionality") return leadRef(store, { onRef: node.id });
  return node.id;
}

/** One ref on a known target: the node, or the miss — which names every endpoint a bare path matched. */
function resolveNode(handle: SurfaceHandle, ref: string): { node: SurfaceNode } | SurfaceNotFoundPayload {
  const resolved = resolveSurfaceRef(handle.store, handle.target, ref.trim());
  if (resolved === undefined) return miss();
  if ("ambiguous" in resolved) return { error: "not-found", ambiguous: resolved.ambiguous.map((node) => node.name), suggestions: [] };
  return resolved;
}

/** A page's display name — host + path of its url (`shop.example.com/app/cart`); the url itself when it does not parse. */
function pageName(url: string): string {
  try {
    return `${normalizeTarget(url)}${urlPathname(url)}`;
  } catch {
    return url;
  }
}

/** One cell per known role, in matrix order: render.ts's matrixLine in structured form. */
function matrixOf(cells: Map<string, Cell> | undefined, roles: readonly RoleInfo[]): SurfaceMatrixCell[] {
  return roles.map(({ name }) => ({ role: name, cell: cells?.get(name) ?? "?" }));
}

/** An endpoint's stat per role as the matrix's cells: its roles line without the statuses. */
function endpointCells(stats: Map<string, EndpointRoleStat> | undefined): Map<string, Cell> {
  return new Map([...(stats ?? [])].map(([name, stat]) => [name, cellOf(stat)]));
}

type IntendedFields = Pick<SurfacePageFunctionality, "intendedRoles" | "intendedProvenance" | "intendedBecause">;

/** A functionality's access claim in the payload's field names; `{}` when it has none, so the fields stay absent. */
function intendedFields(intent: FunctionalityIntent | undefined, withBecause = false): IntendedFields {
  if (intent === undefined) return {};
  return {
    intendedRoles: intent.roles,
    intendedProvenance: intent.provenance,
    ...(withBecause ? { intendedBecause: intent.because } : {}),
  };
}

/** One lead, as the overview lists it: its subject first, then what it is, what to try — and the verdict posted for it, with the analyst's note when there is one. */
function leadRow(store: SurfaceStore, tip: Tip): SurfaceLead {
  return {
    ref: leadRef(store, tip),
    marker: markerFor([tip]),
    ruleId: tip.ruleId,
    technique: tip.technique,
    why: tip.why,
    try: tip.try,
    ...(tip.cwe === undefined ? {} : { cwe: tip.cwe }),
    ...(tip.verdict === undefined ? {} : { outcome: tip.verdict.outcome }),
    ...(tip.verdict?.note === undefined ? {} : { note: tip.verdict.note }),
    needsGoAhead: tip.needsGoAhead,
    stateChanging: tip.stateChanging,
  };
}

/** The same lead inside a detail: `onRef` is its subject. */
function tipRow(store: SurfaceStore, tip: Tip): SurfaceTipRow {
  const { ref, ...lead } = leadRow(store, tip);
  return { ...lead, onRef: ref };
}

/**
 * Every verdict a detail can show, each naming the node it is stored on: those
 * on its tips, in tip order, then those whose rule fired no tip on their node
 * (render.ts's orphanVerdicts — a functionality's include its in-scope
 * endpoints'). A stored verdict is never dropped, and one shown on a
 * functionality always says which endpoint it belongs to.
 */
function verdictRows(store: SurfaceStore, tips: readonly Tip[], orphans: readonly OrphanVerdict[]): SurfaceVerdict[] {
  const row = (verdict: VerdictRecord, onRef: string): SurfaceVerdict => ({
    ruleId: verdict.ruleId,
    outcome: verdict.outcome,
    ...(verdict.note === undefined ? {} : { note: verdict.note }),
    evidence: [...verdict.evidence],
    firstSeen: verdict.firstSeen,
    lastSeen: verdict.lastSeen,
    onRef,
  });
  return [
    ...tips.flatMap((tip) => (tip.verdict === undefined ? [] : [row(tip.verdict, leadRef(store, tip))])),
    ...orphans.map((orphan) => row(orphan, leadRef(store, orphan))),
  ];
}

/** The exact total and the first ids — a cap is always paired with what it cut from. */
function cappedIds(ids: readonly string[]): { total: number; ids: string[] } {
  return { total: ids.length, ids: ids.slice(0, EVIDENCE_CAP) };
}

/** An endpoint as a functionality's card lists it — and as the overview's `unmapped` group does. */
function endpointCard(store: SurfaceStore, tips: Map<string, Tip[]>, node: SurfaceNode): SurfaceEndpointCard {
  const capability = capabilityOf(store);
  const own = tips.get(node.id) ?? [];
  return {
    ref: refOf(store, node),
    method: node.attrs.method as string,
    path: node.attrs.path as string,
    marker: markerFor(own),
    params: endpointChips(store, node),
    requiresAuth: node.attrs.requiresAuth === true,
    roles: rolesLine(capability.byEndpoint.get(node.id), capability.roles),
    matrix: matrixOf(endpointCells(capability.byEndpoint.get(node.id)), capability.roles),
    outOfScope: node.outOfScope,
    stateChanging: isStateChanging(node.attrs.method),
    ...tipCounts(own),
  };
}

/** A functionality's description as its claim declared it; absent when none is recorded — the overview's row and the page's card read the same one. */
const descriptionOf = (node: SurfaceNode): { description?: string } =>
  typeof node.attrs.description === "string" ? { description: node.attrs.description } : {};

/** A functionality's wiring — the `wires` edges at either end of it — as a payload lists it: by ref (`<pageRef> :: <name>`), the form the outline's rows and `surfaceDetail` accept. */
function wiredOf(store: SurfaceStore, node: SurfaceNode): { ref: string; name: string }[] {
  return functionalityLinks(store, node).wiredTo.map((other) => ({ ref: refOf(store, other), name: other.name }));
}

/** A functionality as a page lists it: its claim, its matrix, its wiring and its endpoint cards. */
function pageFunctionality(store: SurfaceStore, tips: Map<string, Tip[]>, node: SurfaceNode): SurfacePageFunctionality {
  const capability = capabilityOf(store);
  const { endpoints } = functionalityLinks(store, node);
  return {
    ref: refOf(store, node),
    name: node.name,
    ...descriptionOf(node),
    marker: markerFor(functionalityTips(store, tips, node.id)),
    outOfScope: node.outOfScope,
    ...intendedFields(capability.intent.get(node.id), true),
    matrix: matrixOf(capability.byFunctionality.get(node.id), capability.roles),
    wiredTo: wiredOf(store, node),
    endpoints: endpoints.map((endpoint) => endpointCard(store, tips, endpoint)),
  };
}

/** A functionality as the overview lists it — one row, no cards: enough for the outline to say what it is while its page is closed. */
function functionalityRow(store: SurfaceStore, tips: Map<string, Tip[]>, node: SurfaceNode): SurfaceFunctionalityRow {
  const capability = capabilityOf(store);
  const beneath = functionalityTips(store, tips, node.id);
  return {
    ref: refOf(store, node),
    name: node.name,
    ...descriptionOf(node),
    pageRef: String(node.attrs.pageRef),
    marker: markerFor(beneath),
    ...tipCounts(beneath),
    outOfScope: node.outOfScope,
    ...intendedFields(capability.intent.get(node.id)),
    matrix: matrixOf(capability.byFunctionality.get(node.id), capability.roles),
  };
}

/**
 * The inspector's sections: the query tool's own fact lines for the kind, and
 * — behind their own field, where the payload has one — the roles line, the
 * intended roles and the wiring. What the tool prints as a tips block is the
 * payload's `tips` and `verdicts`; its `out of scope:` line is the `outOfScope`
 * flag.
 */
function inspect(store: SurfaceStore, node: SurfaceNode): Pick<SurfaceDetailPayload, "facts" | "rolesLine" | "intended" | "wiredTo"> {
  switch (node.kind) {
    case "Endpoint": {
      const s = endpointSections(store, node);
      return {
        facts: [...s.head, ...(s.untagged === undefined ? [] : [s.untagged]), ...s.tail],
        // the tool's `roles:` line behind its label — `— (no roles recorded)` when no role was ever tagged
        rolesLine: s.rolesLine,
      };
    }
    case "Functionality": {
      const s = functionalitySections(store, node);
      const intent = capabilityOf(store).intent.get(node.id);
      // the tool's `calls (N): …` line is a fact; the one after it, `wired to (N): …`, is the payload's `wiredTo` — one entry per wire — and is left out here, as the `intended for` line is
      const [calls] = s.flow;
      return {
        facts: [...s.head, calls, `matrix: ${s.matrix}`, s.evidence],
        ...(intent === undefined ? {} : { intended: { roles: intent.roles, provenance: intent.provenance, because: intent.because } }),
        wiredTo: wiredOf(store, node),
      };
    }
    case "Page":
      return { facts: pageLines(store, node) };
    default:
      // Param, Cookie, Role: the tool's one line — it matched, and it is not rendered there
      return { facts: [unrenderedLine(node)] };
  }
}

/** What a palette query is matched against, lowercased: the name, the qualified name, and a page's url. */
function searchNames(node: SurfaceNode): string {
  const url = typeof node.attrs.url === "string" ? node.attrs.url : "";
  return `${node.name}\n${node.qualifiedName}\n${url}`.toLowerCase();
}

/**
 * The five surface methods over one SurfaceService — the same instance the
 * surface tools bind to (src/index.ts creates it once and hands it to both).
 */
export function createSurfaceRpcHandlers(surface: SurfaceService): {
  surfaceWorkspace: Handler<SurfaceWorkspaceResult>;
  surfaceTargets: Handler<SurfaceTargetsPayload | UnavailablePayload>;
  surfaceOverview: Handler<SurfaceOverviewPayload | SurfaceNotFoundPayload | UnavailablePayload>;
  surfacePage: Handler<SurfacePagePayload | SurfaceNotFoundPayload | UnavailablePayload>;
  surfaceDetail: Handler<SurfaceDetailPayload | SurfaceNotFoundPayload | UnavailablePayload>;
  surfacePalette: Handler<SurfacePalettePayload | SurfaceNotFoundPayload | UnavailablePayload>;
} {
  // Store identity distinguishes a reloaded snapshot even if its ingest counter matches.
  const workspaceCache = new WeakMap<SurfaceStore, { calls: number; payload: SurfaceWorkspacePayload }>();
  const epoch = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let generation = 0;
  /**
   * One known target's handle for `fn`, or the typed answer instead of a
   * throw. A target that was never ingested is a miss naming the targets that
   * exist — and it never gets further: get() would cache an empty handle for
   * it and list it from then on (the tools' rule).
   */
  async function guard<T>(
    input: unknown,
    fn: (handle: SurfaceHandle) => T | SurfaceNotFoundPayload | Promise<T | SurfaceNotFoundPayload>,
  ): Promise<T | SurfaceNotFoundPayload | UnavailablePayload> {
    try {
      const target = normalizeTarget(stringField(input, "target"));
      const targets = await surface.list();
      if (!targets.includes(target)) return { error: "not-found", ambiguous: [], suggestions: targets };
      return await fn(await surface.get(target));
    } catch (err) {
      return unavailable(err);
    }
  }

  return {
    async surfaceWorkspace(input, _ctx): Promise<SurfaceWorkspaceResult> {
      return guard(input, (handle) => {
        const { store } = handle;
        const calls = store.meta().ingestCalls;
        let cached = workspaceCache.get(store);
        if (cached === undefined || cached.calls !== calls) {
          const tips = tipsOf(store);
          const capability = capabilityOf(store);
          const payload: SurfaceWorkspacePayload = {
            revision: `${epoch}:${++generation}`,
            snapshot: structuredClone(store.toSnapshot()),
            tips: structuredClone([...tips.values()].flat()),
            endpoints: store.nodesOf("Endpoint").map((node) => ({ id: node.id, ...endpointCard(store, tips, node) })),
            functionalities: store.nodesOf("Functionality").map((node) => ({ id: node.id, ...functionalityRow(store, tips, node) })),
            roles: capability.roles.map(({ name, rank, origin }) => ({ name, ...(rank === undefined ? {} : { rank }), origin })),
            ...(handle.readOnly ? { readOnly: true as const } : {}),
          };
          cached = { calls, payload };
          workspaceCache.set(store, cached);
        }
        if (optionalStringField(input, "revision") === cached.payload.revision) {
          return { revision: cached.payload.revision, unchanged: true as const };
        }
        return structuredClone(cached.payload);
      });
    },
    async surfaceTargets(_input, _ctx): Promise<SurfaceTargetsPayload | UnavailablePayload> {
      try {
        const targets: SurfaceTargetRow[] = [];
        for (const target of await surface.list()) {
          const handle = await surface.get(target);
          const c = counts(handle.store);
          targets.push({
            target,
            pages: c.pages,
            functionalities: c.functionalities,
            endpoints: c.endpoints,
            lastIngest: lastIngestOf(handle),
            // a read-only target is never listed as a bare "0 endpoints" one
            ...(handle.readOnly ? { readOnly: true as const } : {}),
          });
        }
        return { targets };
      } catch (err) {
        return unavailable(err);
      }
    },

    /** Header facts (counts, roles, tips and verdict counts), one light row per page, every functionality, and every open lead. */
    async surfaceOverview(input, _ctx): Promise<SurfaceOverviewPayload | SurfaceNotFoundPayload | UnavailablePayload> {
      return guard<SurfaceOverviewPayload>(input, (handle) => {
        const { store } = handle;
        const capability = capabilityOf(store);
        const tips = tipsOf(store);
        const every = [...tips.values()].flat(); // every tip sits on exactly one node: these ARE the leads, each once
        const leads = leadsOf(every);
        const c = counts(store);
        const tested = testedCounts(store);
        const pages: SurfacePageRow[] = store.nodesOf("Page").map((page) => {
          const functionalities = pageFunctionalities(store, page);
          const endpoints = new Set(functionalities.flatMap((fn) => functionalityLinks(store, fn).endpoints.map((endpoint) => endpoint.id)));
          const beneath = functionalities.flatMap((fn) => functionalityTips(store, tips, fn.id));
          return {
            ref: refOf(store, page),
            name: pageName(String(page.attrs.url)),
            url: String(page.attrs.url),
            functionalities: functionalities.length,
            endpoints: endpoints.size,
            marker: markerFor(beneath),
            ...tipCounts(beneath),
            outOfScope: page.outOfScope,
          };
        });
        return {
          ...envelopeOf(handle),
          counts: {
            pages: c.pages,
            functionalities: c.functionalities,
            endpoints: c.endpoints,
            params: c.params,
            cookies: c.cookies,
            roles: capability.roles.length,
            tips: every.length,
            openLeads: leads.length,
            confirmed: tested.confirmed,
            notExploitable: tested["not-exploitable"],
            inconclusive: tested.inconclusive,
            // exactly the report tool's number (the shared counts): an endpoint two pages' functionalities call is mapped once
            unmappedEndpoints: c.unmappedEndpoints,
          },
          roles: capability.roles.map(({ name, rank, origin }) => ({ name, ...(rank === undefined ? {} : { rank }), origin })),
          pages,
          // by page, then by name: the order of `pages` above — a page's sort key is its url, which
          // is its functionalities' pageRef — with a page's rows contiguous. NOT the store's order:
          // its qualified names sort `/app/cart` before `/app` (`/` sorts before `:`).
          functionalities: store
            .nodesOf("Functionality")
            .map((fn) => functionalityRow(store, tips, fn))
            .sort((a, b) => byString(a.pageRef, b.pageRef) || byString(a.name, b.name)),
          // NOT capped — the view windows
          leads: leads.map((tip) => leadRow(store, tip)),
          // as many as `unmappedEndpoints` above, from the report tool's own list: the outline's last group
          unmapped: unmappedEndpoints(store)
            .map((endpoint) => endpointCard(store, tips, endpoint))
            .sort((a, b) => byString(a.path, b.path) || byString(a.method, b.method)),
        };
      });
    },

    /** One page: its functionalities with their endpoint cards. A ref that is not a page is a miss. */
    async surfacePage(input, _ctx): Promise<SurfacePagePayload | SurfaceNotFoundPayload | UnavailablePayload> {
      return guard<SurfacePagePayload>(input, (handle) => {
        const resolved = resolveNode(handle, stringField(input, "ref"));
        if (!("node" in resolved)) return resolved;
        const { node } = resolved;
        if (node.kind !== "Page") return miss();
        const { store } = handle;
        const tips = tipsOf(store);
        return {
          ...envelopeOf(handle),
          page: { ref: refOf(store, node), name: pageName(String(node.attrs.url)), url: String(node.attrs.url) },
          // the tool's order for a page: `functionalities (N):` lists its functionalities by ref
          functionalities: pageFunctionalities(store, node)
            .sort((a, b) => byString(refOf(store, a), refOf(store, b)))
            .map((fn) => pageFunctionality(store, tips, fn)),
        };
      });
    },

    /** The inspector for any node a ref resolves to. */
    async surfaceDetail(input, _ctx): Promise<SurfaceDetailPayload | SurfaceNotFoundPayload | UnavailablePayload> {
      return guard<SurfaceDetailPayload>(input, (handle) => {
        const resolved = resolveNode(handle, stringField(input, "ref"));
        if (!("node" in resolved)) return resolved;
        const { node } = resolved;
        const { store } = handle;
        const every = tipsOf(store);
        // a functionality's leads are its endpoints' roll-up beside its own; any other kind has only its own
        const tips = node.kind === "Functionality" ? functionalityTips(store, every, node.id) : (every.get(node.id) ?? []);
        return {
          ...envelopeOf(handle),
          ref: refOf(store, node),
          kind: node.kind,
          // a Role node's `name` is its qualified name; the inspector shows the role
          name: node.kind === "Role" ? bareRoleName(store, node) : node.name,
          qualifiedName: node.qualifiedName,
          provenance: node.provenance,
          outOfScope: node.outOfScope,
          ...inspect(store, node),
          tips: { total: tips.length, shown: tips.slice(0, TIPS_CAP).map((tip) => tipRow(store, tip)) },
          verdicts: verdictRows(store, tips, orphanVerdicts(store, every, node.id)),
          evidence: cappedIds(evidenceOf(store, node).map((observation) => observation.storedId)),
        };
      });
    },

    /** Refs over pages, functionalities and endpoints: a case-insensitive substring of the name, the qualified name or a page's url; by kind, then by name. */
    async surfacePalette(input, _ctx): Promise<SurfacePalettePayload | SurfaceNotFoundPayload | UnavailablePayload> {
      return guard<SurfacePalettePayload>(input, (handle) => {
        const { store } = handle;
        const query = (optionalStringField(input, "query") ?? "").toLowerCase();
        const limit = Math.max(0, optionalNumberField(input, "limit") ?? PALETTE_LIMIT);
        const matches = PALETTE_KINDS.flatMap((kind) =>
          store
            .nodesOf(kind)
            .filter((node) => searchNames(node).includes(query))
            .sort((a, b) => byString(a.name, b.name))
            .map((node) => ({ ref: refOf(store, node), kind })),
        );
        return { ...envelopeOf(handle), matches: matches.slice(0, limit), total: matches.length };
      });
    },
  };
}
