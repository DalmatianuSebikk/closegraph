/**
 * Shared ref resolution for the black-box surface family: one ref → one node,
 * or the honest "several match" answer. Pure reads — no normalisation beyond
 * the identity forms the node kinds already use. The query tool, verdict claims
 * and the TUI all resolve through here, so they agree on what a ref means.
 */
import { normalizeEndpointPath, normalizePageUrl } from "./normalize";
import type { SurfaceStore } from "./store";
import { parseEndpointRef, type SurfaceNode } from "./types";

export type ResolvedRef = { node: SurfaceNode } | { ambiguous: SurfaceNode[] } | undefined;

const FN_SEPARATOR = " :: ";

/**
 * Resolution order, first hit wins:
 *  0. exact node id (`${kind}:${qualifiedName}`)
 *  1. functionality `<page-url> :: <name>`
 *  2. page url
 *  3. endpoint `METHOD /path`
 *  4. bare path — the one endpoint on that route, else every method (ambiguous)
 * undefined when nothing matches.
 */
export function resolveSurfaceRef(store: SurfaceStore, target: string, ref: string): ResolvedRef {
  const exact = store.node(ref);
  if (exact) return { node: exact };

  const sep = ref.indexOf(FN_SEPARATOR);
  if (sep !== -1) {
    const pagePart = ref.slice(0, sep).trim();
    const namePart = ref.slice(sep + FN_SEPARATOR.length);
    const fn = store.findByQualifiedName("Functionality", `${target}|fn:${normalizePageUrl(pagePart)}::${namePart}`);
    if (fn) return { node: fn };
  }

  const page = store.findByQualifiedName("Page", `${target}|page:${normalizePageUrl(ref)}`);
  if (page) return { node: page };

  const parsed = parseEndpointRef(ref);
  if (parsed) {
    const endpoint = store.findByQualifiedName("Endpoint", `${target}|${normalizeEndpointPath(parsed.path)}|${parsed.method}`);
    if (endpoint) return { node: endpoint };
  }

  if (ref.startsWith("/")) {
    const path = normalizeEndpointPath(ref);
    const matches = store
      .nodesOf("Endpoint")
      .filter((n) => n.qualifiedName.startsWith(`${target}|${path}|`));
    if (matches.length === 1) return { node: matches[0]! };
    if (matches.length > 1) return { ambiguous: matches };
  }

  return undefined;
}
