/**
 * Derived surface data — never stored (design §7.3). Computed from the
 * snapshot on demand and cached per store, keyed on meta().ingestCalls,
 * which every successful ingest bumps: an entry whose count no longer
 * matches the store's is recomputed and replaced. Ingest is the only writer
 * in production, so ingest is the only invalidation there is.
 */
import { deriveCapability, type Capability } from "./capability";
import type { SurfaceStore } from "./store";

const cache = new WeakMap<SurfaceStore, { ingestCalls: number; capability: Capability }>();

export function capabilityOf(store: SurfaceStore): Capability {
  const ingestCalls = store.meta().ingestCalls;
  const cached = cache.get(store);
  if (cached !== undefined && cached.ingestCalls === ingestCalls) return cached.capability;
  const capability = deriveCapability(store);
  cache.set(store, { ingestCalls, capability });
  return capability;
}
