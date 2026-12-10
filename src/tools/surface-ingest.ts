/**
 * closegraph_surface_ingest: the ONLY write path of the black-box surface
 * family. Raw observations go in exactly as observed (never summarized),
 * deriveIngest builds the graph deterministically, and the summary echoes
 * scope + counts honestly — nothing applied is always said, never implied.
 * See docs/superpowers/specs/2026-11-18-closegraph-blackbox-surface-design.md.
 */
import type { Info } from "@opencode/plugin/promise/tool";
import { NEWER_SNAPSHOT_MESSAGE, type SurfaceService } from "../surface/surface-service.js";
import { deriveIngest, ROLES_CAP, validateIngest, type IngestResult } from "../surface/derive.js";
import { normalizeTarget } from "../surface/normalize.js";
import { scopeRuleLine } from "../surface/render.js";
import type { IngestInput, SurfaceNodeKind } from "../surface/types.js";

/** Hard input caps (Review Focus 5: an agent pasting a proxy log must be
 * rejected whole, not half-applied) — mirrored in the JSON schema below. */
const OBSERVATIONS_CAP = 500;
const CLAIMS_CAP = 100;
/** Rejected-claim echo cap: the full list is in metadata, content is an overview. */
const REJECTED_ECHO_CAP = 10;

/** Fixed kind order for the counts line — same order everywhere the family
 * names kinds, so output never depends on iteration order. */
const KIND_ORDER: SurfaceNodeKind[] = ["endpoint", "page", "functionality", "param", "cookie", "role"] as never[];

function overCap(kind: string, count: number, cap: number): string {
  return `surface ingest rejected: ${count} ${kind} exceed the ${cap} cap — split the batch (nothing applied)`;
}

function renderSummary(result: IngestResult): string {
  const lines: string[] = [`closegraph surface ingest — target: ${result.target}`];
  // the scope lines print the stored rules through scopeRuleLine: a rule nothing can match
  // (only a v1 snapshot holds one) is flagged, never rewritten
  if (result.scopeChanged) lines.push(`scope set (replaced): ${result.scope.map(scopeRuleLine).join(", ")}`);
  lines.push(`scope: ${result.scope.length > 0 ? result.scope.map(scopeRuleLine).join(", ") : "(unset — everything recorded is in scope)"}`);

  const createdKinds = KIND_ORDER.filter((k) => (result.created[`${k[0].toUpperCase()}${k.slice(1)}` as SurfaceNodeKind] ?? 0) > 0);
  const created = createdKinds.map((k) => `${k} ${result.created[`${k[0].toUpperCase()}${k.slice(1)}` as SurfaceNodeKind]}`).join(", ");
  const totalNew = Object.values(result.created).reduce((a, b) => a + (b ?? 0), 0);
  const totalUpdated = Object.values(result.updated).reduce((a, b) => a + (b ?? 0), 0);
  // kinds with nothing created are not listed; no empty parentheses when nothing was
  lines.push(`nodes: +${totalNew} new${createdKinds.length > 0 ? ` (${created})` : ""} · updated ${totalUpdated} · edges +${result.edgesCreated}`);

  // the roles line names the roles the AGENT created — the analyst confirms or ranks them;
  // a role the analyst stated is listed as given, never as agent-created
  if (result.rolesTotal > 0) {
    const groups: string[] = [];
    if (result.rolesCreatedBy["agent-created"].length > 0) groups.push(`agent-created: ${result.rolesCreatedBy["agent-created"].join(", ")}`);
    if (result.rolesCreatedBy.given.length > 0) groups.push(`given: ${result.rolesCreatedBy.given.join(", ")}`);
    lines.push(`roles: ${result.rolesTotal} total${groups.length > 0 ? ` (+${result.rolesCreated.length} new, ${groups.join(", ")})` : ""}`);
  }

  const o = result.observations;
  lines.push(`observations: ${o.total} total — new ${o.new}, merged ${o.merged}, out-of-scope ${o.outOfScope}`);

  // stored all the same, but a verdict under a rule no tip has on its subject
  // ticks nothing — said here, with the tips there, in the terms the query prints
  if (result.unmatchedVerdicts.length > 0) {
    lines.push(
      `verdicts stored under a rule no tip has on their subject: ${result.unmatchedVerdicts.length} — they tick nothing; a verdict's ruleId is the tip's [rule: …] as closegraph_surface_query prints it`,
    );
    for (const v of result.unmatchedVerdicts.slice(0, REJECTED_ECHO_CAP)) {
      lines.push(`  - ${v.ref}: ${v.ruleId} (tips there: ${v.tipRules.length > 0 ? v.tipRules.join(", ") : "none"})`);
    }
    const hidden = result.unmatchedVerdicts.length - REJECTED_ECHO_CAP;
    if (hidden > 0) lines.push(`  … +${hidden} more`);
  }

  if (result.rejectedClaims.length > 0) {
    lines.push(`rejected claims: ${result.rejectedClaims.length} (nothing applied for them)`);
    for (const claim of result.rejectedClaims.slice(0, REJECTED_ECHO_CAP)) {
      lines.push(`  - ${claim.kind} ${claim.name}: ${claim.reason}`);
    }
    const hidden = result.rejectedClaims.length - REJECTED_ECHO_CAP;
    if (hidden > 0) lines.push(`  … +${hidden} more`);
  }
  return lines.join("\n");
}

export function createSurfaceIngestTool(surface: SurfaceService): Info {
  return {
    name: "closegraph_surface_ingest",
    description:
      "Ingest RAW black-box observations for one target — exactly as observed (method, url, params, response status, cookies), never summarized or invented; source tells where each was seen (puppeteer, burp-proxy, burp-request, openapi, manual). " +
      "Claims name functionalities and MUST cite observation ids of this call or stored ids (batch:<n>/<id>) from earlier ingests. " +
      "Tag each observation with as: { role } — the role the request was sent as (unauthenticated traffic is \"anonymous\"); a role no declaration names is created as agent-created and the summary says so. roles states the analyst's roles (rank is the analyst's alone). " +
      "claims.access states which roles a functionality is intended for; claims.verdicts records an analyst verdict on a lead — ruleId is the tip's rule id exactly as closegraph_surface_query prints it ([rule: …]), latest per rule wins; one under any other id is stored but ticks nothing, and the summary names it. " +
      "scope REPLACES the target's scope rules and is echoed back; observations outside scope are still recorded but flagged. " +
      "Call closegraph_surface_report after ingest to see the discovered surface.",
    input: {
      type: "object",
      properties: {
        target: { type: "string", description: "Hostname (+port when non-default) — scheme ignored" },
        scope: { type: "array", items: { type: "string", pattern: "^[^?#]*$" }, description: "url-prefix rules (scheme://host/path — no credentials, no query string or fragment); REPLACES the target's scope" },
        observations: {
          type: "array",
          minItems: 1,
          maxItems: OBSERVATIONS_CAP,
          description: "raw observations, ids unique within this call",
          // strict: the contract is the secrets boundary. Whether the host enforces
          // `additionalProperties: false` is the host's call — closegraph never relies
          // on it. It stores only the fields listed here: a value on a param, a cookie
          // value or a non-contract field is DROPPED at ingest (derive.ts builds the
          // stored observation from an explicit field list), never stored
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              source: { type: "string", enum: ["puppeteer", "burp-proxy", "burp-request", "openapi", "manual"] },
              pageUrl: { type: "string", description: "page the browser showed when this request fired" },
              request: {
                type: "object",
                properties: {
                  method: { type: "string" },
                  url: { type: "string", description: "full url as observed; stored reduced to origin + path" },
                  contentType: { type: "string", description: "request Content-Type (MIME only is kept)" },
                },
                required: ["method", "url"],
                additionalProperties: false,
              },
              params: {
                type: "array",
                items: { type: "object", properties: { name: { type: "string" }, in: { type: "string", enum: ["query", "body", "header", "path", "cookie"] } }, required: ["name", "in"], additionalProperties: false },
                description: "param NAMES and locations — never values",
              },
              cookies: { type: "array", items: { type: "string" }, description: "cookie NAMES only — never values" },
              as: {
                type: "object",
                properties: { role: { type: "string", description: "the role the request was sent as (trimmed, lowercased); an unknown role is created as agent-created" } },
                required: ["role"],
                additionalProperties: false,
              },
              response: {
                type: "object",
                properties: {
                  status: { type: "number" },
                  contentType: { type: "string" },
                  headerNames: { type: "array", items: { type: "string" }, description: "every response header name seen, lowercased" },
                  headers: {
                    type: "object",
                    description: "values, ONLY for allowlisted non-secret headers (content-type, location, server, csp, hsts, cors, cache …) — any other key rejects the whole call; send its name in headerNames instead",
                    additionalProperties: { type: "string" },
                  },
                  setCookies: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        name: { type: "string" },
                        httponly: { type: "boolean" },
                        secure: { type: "boolean" },
                        samesite: { type: "string" },
                        domain: { type: "string" },
                        path: { type: "string" },
                      },
                      required: ["name"],
                      additionalProperties: false,
                    },
                    description: "attributes only — never the value",
                  },
                  reflected: {
                    type: "object",
                    properties: { body: { type: "array", items: { type: "string" } }, location: { type: "array", items: { type: "string" } } },
                    additionalProperties: false,
                    description: "param NAMES whose value reappeared",
                  },
                },
                required: ["status"],
                additionalProperties: false,
              },
              note: { type: "string" },
            },
            required: ["id", "source", "request"],
            additionalProperties: false,
          },
        },
        roles: {
          type: "array",
          maxItems: ROLES_CAP,
          description: "roles of the target (cap 20 per target); rank is analyst-declared only — allowed on origin given alone",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              rank: { type: "number", description: "higher = more privileges; the analyst's call, never the agent's" },
              origin: { type: "string", enum: ["given", "agent-created"] },
              note: { type: "string" },
            },
            required: ["name", "origin"],
            additionalProperties: false,
          },
        },
        claims: {
          type: "object",
          properties: {
            functionalities: {
              type: "array",
              maxItems: CLAIMS_CAP,
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  pageUrl: { type: "string" },
                  description: { type: "string" },
                  evidence: { type: "array", items: { type: "string" }, minItems: 1 },
                },
                required: ["name", "pageUrl", "evidence"],
                additionalProperties: false,
              },
            },
            wiring: {
              type: "array",
              maxItems: CLAIMS_CAP,
              items: {
                type: "object",
                properties: {
                  from: { type: "string" },
                  to: { type: "string" },
                  description: { type: "string" },
                  evidence: { type: "array", items: { type: "string" }, minItems: 1 },
                },
                required: ["from", "to", "evidence"],
                additionalProperties: false,
              },
            },
            access: {
              type: "array",
              maxItems: CLAIMS_CAP,
              description: "intended roles of a functionality; a declared claim is never overwritten by an agent-inferred one",
              items: {
                type: "object",
                properties: {
                  name: { type: "string", description: "functionality name" },
                  pageUrl: { type: "string", description: "the functionality's page url — names which one when two pages use the same name" },
                  roles: { type: "array", items: { type: "string" }, minItems: 1 },
                  because: { type: "string" },
                  provenance: { type: "string", enum: ["declared", "agent-inferred"] },
                  evidence: { type: "array", items: { type: "string" }, minItems: 1 },
                },
                required: ["name", "roles", "because", "provenance", "evidence"],
                additionalProperties: false,
              },
            },
            verdicts: {
              type: "array",
              maxItems: CLAIMS_CAP,
              description: "analyst verdicts on leads; ref as the query tool resolves it (endpoint, functionality, or a param — lands on its endpoint); ruleId is the tip's rule id exactly as the query tool prints it ([rule: …]); latest per rule wins",
              items: {
                type: "object",
                properties: {
                  ref: { type: "string" },
                  ruleId: { type: "string", description: "the tip's rule id exactly as closegraph_surface_query prints it: [rule: …]" },
                  outcome: { type: "string", enum: ["confirmed", "not-exploitable", "inconclusive"] },
                  note: { type: "string" },
                  evidence: { type: "array", items: { type: "string" }, minItems: 1 },
                },
                required: ["ref", "ruleId", "outcome", "evidence"],
                additionalProperties: false,
              },
            },
          },
          additionalProperties: false,
        },
      },
      required: ["target", "observations"],
      additionalProperties: false,
    },
    async execute(input: IngestInput, _ctx) {
      // size gates FIRST — an oversized batch is rejected before any handle
      // exists, so nothing is cached or persisted for that target
      if (input.observations.length > OBSERVATIONS_CAP) {
        return {
          content: overCap("observations", input.observations.length, OBSERVATIONS_CAP),
          metadata: { rejected: true, count: input.observations.length },
        };
      }
      const fnClaims = input.claims?.functionalities?.length ?? 0;
      if (fnClaims > CLAIMS_CAP) {
        return { content: overCap("functionalities", fnClaims, CLAIMS_CAP), metadata: { rejected: true, count: fnClaims } };
      }
      const wiringClaims = input.claims?.wiring?.length ?? 0;
      if (wiringClaims > CLAIMS_CAP) {
        return { content: overCap("wiring", wiringClaims, CLAIMS_CAP), metadata: { rejected: true, count: wiringClaims } };
      }
      for (const kind of ["access", "verdicts"] as const) {
        const count = input.claims?.[kind]?.length ?? 0;
        if (count > CLAIMS_CAP) {
          return { content: overCap(kind, count, CLAIMS_CAP), metadata: { rejected: true, count } };
        }
      }
      // roles over the per-target cap are rejected by deriveIngest once the target's
      // existing roles are known — with the message that names them (design §7.2)

      let target: string | undefined; // set once the target normalizes — an invalid one has no cache entry to drop
      let reachedDerive = false; // set just before deriveIngest: from there the store may be touched
      try {
        target = normalizeTarget(input.target); // throws on invalid target
        // the input-shaped gate (duplicate ids, scope rule, header allowlist,
        // role names, ranks, claim shape) runs before any handle exists
        validateIngest(input);
        // A target not ingested yet gets an empty handle here, cached by get(); a
        // batch deriveIngest then rejects (target mismatch, roles cap), the catch
        // below drops it again, so it cannot ghost into list().
        // No index is read: the ingest needs none to apply.
        const handle = await surface.get(target);
        // a snapshot written by a newer closegraph is never replaced: refuse
        // before anything is derived, so nothing is applied and nothing saved
        if (handle.readOnly) return { content: NEWER_SNAPSHOT_MESSAGE };
        reachedDerive = true;
        const result = deriveIngest(handle.store, input, new Date().toISOString());
        await handle.save(); // best-effort; in-memory stays the truth
        return { content: renderSummary(result), metadata: { result } };
      } catch (error) {
        // What lands here: the gates before any handle (invalid target, duplicate ids …),
        // deriveIngest's own (target mismatch, roles cap), or a throw after setScope /
        // nextBatch already ran — nothing is applied, and nothing is trusted to be. A throw
        // comes before the save, so storage still holds the last good snapshot. Only a call
        // that reached deriveIngest drops the cached handle: its store may be mutated, and a
        // new target's empty handle must not ghost into list() — the next read reloads that
        // snapshot. A call rejected before it never touched the store: dropping the entry
        // then would drop another caller's handle or in-flight load (the next get() builds
        // a second store), and in a storage outage the in-memory-only truth
        if (target !== undefined && reachedDerive) surface.invalidate(target);
        return { content: `surface ingest: ${error instanceof Error ? error.message : String(error)}` };
      }
    },
  };
}
