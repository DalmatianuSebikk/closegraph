/**
 * closegraph_surface_report: overview of the black-box attack surface.
 * With a target: scope, freshness, kind counts (method-split endpoints),
 * auth-gated count, the roles, the open leads in tip order, the verdicts
 * posted so far, the endpoints no role ever exercised, out-of-scope count,
 * and the unmapped-endpoint to-do list — every number derived from the
 * store, zeros printed as zeros.
 * Without: the target listing. Honesty rules match the code-graph report.
 * See docs/superpowers/specs/2026-11-18-closegraph-blackbox-surface-design.md.
 */
import type { Info } from "@opencode/plugin/promise/tool";
import { readOnlyNote, type SurfaceService } from "../surface/surface-service.js";
import type { SurfaceStore } from "../surface/store.js";
import { normalizeTarget } from "../surface/normalize.js";
import { capabilityOf, tipsOf } from "../surface/derived.js";
import type { RoleInfo } from "../surface/capability.js";
import { leadRef, markerColumn, neverExercised, scopeRuleLine } from "../surface/render.js";
import { leadsOf } from "../surface/tips.js";
import type { VerdictOutcome, VerdictRecord, SurfaceNode } from "../surface/types.js";

const TARGETS_CAP = 20;
const UNMAPPED_CAP = 10;
/** Open leads listed in one report. */
const LEADS_CAP = 20;

interface SurfaceCounts {
  pages: number;
  functionalities: number;
  endpoints: number;
  params: number;
  cookies: number;
  auth: number;
  outOfScope: number;
  unmappedEndpoints: number;
  methods: Record<string, number>;
}

/** The endpoints no functionality calls: observed surface attached to nothing — no `calls` edge leads to them. The report's to-do list and the overview's `unmapped` cards are this list; `counts` says its length. */
export function unmappedEndpoints(store: SurfaceStore): SurfaceNode[] {
  return store.nodesOf("Endpoint").filter((e) => !store.edgesOf(e.id).some((ed) => ed.kind === "calls" && ed.to === e.id));
}

/** A target's kind counts and what follows from them. Shared with the surface RPC (src/surface-rpc-methods.ts): the targets listing and the overview count the same way. */
export function counts(store: SurfaceStore): SurfaceCounts {
  const endpoints = store.nodesOf("Endpoint");
  const methods: Record<string, number> = {};
  for (const e of endpoints) {
    const method = e.attrs.method as string;
    methods[method] = (methods[method] ?? 0) + 1;
  }
  const unmapped = unmappedEndpoints(store);
  return {
    pages: store.nodesOf("Page").length,
    functionalities: store.nodesOf("Functionality").length,
    endpoints: endpoints.length,
    params: store.nodesOf("Param").length,
    cookies: store.nodesOf("Cookie").length,
    auth: endpoints.filter((e) => e.attrs.requiresAuth).length,
    outOfScope: store.observations().filter((o) => o.outOfScope).length,
    unmappedEndpoints: unmapped.length,
    methods,
  };
}

/** Every verdict stored on the target, by outcome. A verdict attaches to an Endpoint or a Functionality node alone (derive.ts). */
export function testedCounts(store: SurfaceStore): Record<VerdictOutcome, number> {
  const counts: Record<VerdictOutcome, number> = { confirmed: 0, "not-exploitable": 0, inconclusive: 0 };
  for (const kind of ["Endpoint", "Functionality"] as const) {
    for (const node of store.nodesOf(kind)) {
      const verdicts = node.attrs.verdicts;
      if (!Array.isArray(verdicts)) continue;
      for (const verdict of verdicts as VerdictRecord[]) counts[verdict.outcome]++;
    }
  }
  return counts;
}

/** `admin (given, rank 3), viewer (agent-created)` — every role in matrix order; no role: `none recorded`. */
function rolesSummary(roles: RoleInfo[]): string {
  if (roles.length === 0) return "none recorded";
  return roles.map((role) => `${role.name} (${[role.origin, ...(role.rank === undefined ? [] : [`rank ${role.rank}`])].join(", ")})`).join(", ");
}

/**
 * `leads (N):` and one line per open lead in tip order — the confirmed, the
 * role gaps, the rest — each `  <marker> <ref> — <technique> (<rule>)`. Every
 * tip sits on exactly one node, so the tips of the store ARE the leads, each
 * once. Capped at LEADS_CAP, the exact remainder disclosed.
 */
function leadsLines(store: SurfaceStore): string[] {
  const leads = leadsOf([...tipsOf(store).values()].flat());
  const lines = leads.slice(0, LEADS_CAP).map((tip) => `  ${markerColumn(tip)} ${leadRef(store, tip)} — ${tip.technique} (${tip.ruleId})`);
  const hidden = leads.length - LEADS_CAP;
  return [`leads (${leads.length}):`, ...lines, ...(hidden > 0 ? [`  … +${hidden} more`] : [])];
}

/** `note` is readOnlyNote(handle): empty unless the target's snapshot is read-only. */
function renderTarget(store: SurfaceStore, note: string): { content: string; metadata: SurfaceCounts } {
  const c = counts(store);
  const meta = store.meta();
  const scope = store.scope();
  const capability = capabilityOf(store);
  const tested = testedCounts(store);
  const methodsPart =
    c.endpoints > 0
      ? ` (${Object.entries(c.methods)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([m, n]) => `${m} ${n}`)
          .join(", ")})`
      : "";
  const unmappedRefs = unmappedEndpoints(store).map((e) => `  - ${e.name}`);
  const lines = [
    `closegraph surface report — target: ${store.target}${note}`,
    `scope: ${scope.length > 0 ? scope.map(scopeRuleLine).join(", ") : "(unset — everything recorded is in scope)"}`,
    `last ingest: ${meta.lastIngest || "never"} — sources: ${meta.sources.length > 0 ? [...meta.sources].sort().join(", ") : "none"}`,
    `pages: ${c.pages} · functionalities: ${c.functionalities} · endpoints: ${c.endpoints}${methodsPart} · params: ${c.params} · cookies: ${c.cookies}`,
    `auth: ${c.auth} endpoint(s) require auth`,
    `roles: ${rolesSummary(capability.roles)}`,
    ...leadsLines(store),
    `tested: ${tested.confirmed} confirmed · ${tested["not-exploitable"]} not exploitable · ${tested.inconclusive} inconclusive`,
    `never exercised as any role: ${neverExercised(store, capability)} endpoints`,
    `out of scope: ${c.outOfScope} discovered (flagged, not merged)`,
    `unmapped endpoints (no functionality attached): ${c.unmappedEndpoints}`,
    ...unmappedRefs.slice(0, UNMAPPED_CAP),
  ];
  const hidden = unmappedRefs.length - UNMAPPED_CAP;
  if (hidden > 0) lines.push(`  … +${hidden} more`);
  return { content: lines.join("\n"), metadata: c };
}

export function createSurfaceReportTool(surface: SurfaceService): Info {
  return {
    name: "closegraph_surface_report",
    description:
      "Overview of the black-box attack surface. With no target: every ingested target with counts. With a target: scope, freshness, pages/functionalities/endpoints (method-split)/params/cookies, auth-gated endpoints, the roles, the open leads in priority order (`!!!` an open role gap or a confirmed tip, `!!` evidence-backed, `!` name-based — closegraph_surface_query shows a lead's tip and the observations it rests on), the verdicts posted so far, the endpoints no role ever exercised, out-of-scope discoveries, and the unmapped endpoints — unmapped means observed but attached to no functionality: unexplored surface worth visiting. " +
      "Call after closegraph_surface_ingest and before closegraph_surface_query.",
    input: {
      type: "object",
      properties: {
        target: { type: "string", description: "Hostname (+port when non-default) — omit to list all targets" },
      },
      additionalProperties: false,
    },
    async execute(input: { target?: string }, _ctx) {
      try {
        if (input.target === undefined) {
          const targets = await surface.list();
          if (targets.length === 0) {
            return {
              content:
                "closegraph surface: no targets ingested yet — collect observations (puppeteer/burp) and call closegraph_surface_ingest",
            };
          }
          const lines = [`closegraph surface targets (${targets.length}):`];
          for (const t of targets.slice(0, TARGETS_CAP)) {
            const handle = await surface.get(t);
            const store = handle.store;
            const c = counts(store);
            // a read-only target is never listed as a bare "0 endpoints" one
            lines.push(
              `  - ${t} — ${c.endpoints} endpoints, ${c.functionalities} functionalities, ${c.pages} pages, last ingest ${store.meta().lastIngest || "never"}${readOnlyNote(handle)}`,
            );
          }
          const hidden = targets.length - TARGETS_CAP;
          if (hidden > 0) lines.push(`  … +${hidden} more`);
          return { content: lines.join("\n"), metadata: { targets } };
        }

        const target = normalizeTarget(input.target); // throws on invalid target
        if (!(await surface.list()).includes(target)) {
          return {
            content: `surface report: unknown target ${target} — closegraph_surface_report with no target lists them`,
          };
        }
        const handle = await surface.get(target);
        const { content, metadata } = renderTarget(handle.store, readOnlyNote(handle));
        return { content, metadata };
      } catch (error) {
        return { content: `surface report: ${error instanceof Error ? error.message : String(error)}` };
      }
    },
  };
}
