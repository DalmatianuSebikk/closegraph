/**
 * Derived surface data — never stored (design §7.3). Computed from the
 * snapshot on demand and cached per store, keyed on meta().ingestCalls,
 * which every successful ingest bumps: an entry whose count no longer
 * matches the store's is recomputed and replaced. Ingest is the only writer
 * in production, so ingest is the only invalidation there is. (A scope
 * change through setScope / recomputeScope called directly bumps nothing —
 * tips depend on the scope flags, capability does not.)
 *
 * Capability and tips keep separate entries: either is computed only when
 * something asks for it.
 */
import { deriveCapability, type Capability } from "./capability";
import type { SurfaceStore } from "./store";
import { tipsFor, type Tip } from "./tips";

const capabilityCache = new WeakMap<SurfaceStore, { ingestCalls: number; capability: Capability }>();

export function capabilityOf(store: SurfaceStore): Capability {
  const ingestCalls = store.meta().ingestCalls;
  const cached = capabilityCache.get(store);
  if (cached !== undefined && cached.ingestCalls === ingestCalls) return cached.capability;
  const capability = deriveCapability(store);
  capabilityCache.set(store, { ingestCalls, capability });
  return capability;
}

const tipsCache = new WeakMap<SurfaceStore, { ingestCalls: number; tips: Map<string, Tip[]> }>();

/** The store's tips (tipsFor), cached until the next ingest that stores something. Shared from the cache: read-only. */
export function tipsOf(store: SurfaceStore): Map<string, Tip[]> {
  const ingestCalls = store.meta().ingestCalls;
  const cached = tipsCache.get(store);
  if (cached !== undefined && cached.ingestCalls === ingestCalls) return cached.tips;
  const tips = tipsFor(store);
  tipsCache.set(store, { ingestCalls, tips });
  return tips;
}
