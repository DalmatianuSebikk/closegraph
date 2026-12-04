/**
 * Per-target surface service: plugin-scope singleton over PluginStorage.
 * Storage is read-through lazy (a handle is created empty on miss and hydrated
 * from `closegraph/surface/<target>/surface.json` when present); snapshots are
 * written best-effort after each successful ingest — a storage outage degrades
 * to in-memory, the graph-service precedent. A snapshot written by a newer
 * closegraph opens read-only: this version renders nothing of it and never
 * replaces it.
 */
import {
  SNAPSHOT_VERSION,
  createSurfaceStore,
  restoreSurfaceStore,
  type StoredSnapshot,
  type SurfaceStore,
} from "./store";
import { normalizeTarget } from "./normalize";
import type { PluginStorage } from "../tools/graph-service";

export const SURFACE_INDEX_KEY = "closegraph/surface/index.json";

/** What every surface tool says about a read-only handle (design §7.12). */
export const NEWER_SNAPSHOT_MESSAGE = "snapshot written by a newer closegraph — upgrade";

export function surfaceStorageKey(target: string): string {
  return `closegraph/surface/${normalizeTarget(target)}/surface.json`;
}

export interface SurfaceHandle {
  readonly target: string;
  /** Empty when readOnly: the stored snapshot's content is not readable by this version. */
  readonly store: SurfaceStore;
  /** The stored snapshot was written by a newer closegraph: save() is a no-op
   *  and ingest refuses rather than replace it. */
  readonly readOnly: boolean;
  /** The version that made the handle read-only; absent when it is not. */
  readonly newerVersion?: number;
  /** Persist best-effort: storage errors are swallowed (the in-memory graph
   *  stays the truth); ALSO updates the index key. Returns whether the write succeeded —
   *  false when the snapshot failed, or when an index that cannot be read was left alone. */
  save(): Promise<boolean>;
}

/** The suffix the read tools append to what they print about a read-only handle; "" otherwise. */
export function readOnlyNote(handle: Pick<SurfaceHandle, "readOnly">): string {
  return handle.readOnly ? ` — read-only: ${NEWER_SNAPSHOT_MESSAGE}` : "";
}

export interface SurfaceService {
  /** normalizeTarget(input); storage read-through; creates an empty store on miss. Overlapping
   *  calls share one load — every caller of a target holds the same store. */
  get(target: string): Promise<SurfaceHandle>;
  /** Cached targets UNION index key targets (sorted). Rejects with `surface index unreadable: …`
   *  when the index cannot be read: which targets exist is then unknown, never "none". */
  list(): Promise<string[]>;
  invalidate(target?: string): void; // drop cache (never deletes storage)
}

export function createSurfaceService(storage?: PluginStorage): SurfaceService {
  /** One load per target. The map holds the load's promise, so callers that arrive while it is
   *  in flight share it: two stores for one target would let the next save through the cached
   *  one overwrite an ingest acknowledged on the other. */
  const loads = new Map<string, Promise<SurfaceHandle>>();

  /**
   * The index's targets. No index at all is known-empty (nothing was ever indexed). An index
   * that cannot be read is UNKNOWN, and throws — never an empty list: which targets exist is
   * exactly what it says, and "unknown" must not read as "none" (the handlers map the throw
   * to their typed unavailable).
   */
  async function readIndex(): Promise<string[]> {
    if (!storage) return [];
    let targets: string[];
    try {
      const raw = await storage.get(SURFACE_INDEX_KEY);
      if (raw === undefined) return [];
      if (typeof raw !== "string") throw new Error(`not a string at ${SURFACE_INDEX_KEY}`);
      const parsed = JSON.parse(raw) as { targets?: unknown };
      if (parsed === null || typeof parsed !== "object" || !Array.isArray(parsed.targets)) throw new Error(`no targets list in ${SURFACE_INDEX_KEY}`);
      targets = parsed.targets as string[];
    } catch (error) {
      throw new Error(`surface index unreadable: ${error instanceof Error ? error.message : String(error)}`);
    }
    return targets;
  }

  async function writeIndex(targets: string[]): Promise<boolean> {
    if (!storage) return false;
    try {
      await storage.set(SURFACE_INDEX_KEY, JSON.stringify({ targets: [...targets].sort() }));
      return true;
    } catch {
      return false;
    }
  }

  /** The target's handle: empty on a miss, restored from its snapshot on a hit, read-only on a
   *  snapshot this version must not replace. Never rejects — a storage error is caught here and
   *  answered with an empty store, so the cached promise is never a rejected one. */
  async function load(target: string): Promise<SurfaceHandle> {
    let store: SurfaceStore = createSurfaceStore(target);
    let newerVersion: number | undefined;
    if (storage) {
      try {
        const raw = await storage.get(surfaceStorageKey(target));
        if (typeof raw === "string") {
          const snap = JSON.parse(raw) as StoredSnapshot;
          const v = snap?.v;
          if (typeof v === "number" && v > SNAPSHOT_VERSION) {
            // not this version's to read, and not its to replace — whatever
            // target the file names: the store stays empty, the handle read-only
            newerVersion = v;
          } else if ((v === 1 || v === SNAPSHOT_VERSION) && snap.target === target) {
            store = restoreSurfaceStore(snap); // a v1 snapshot is converted here, in memory
          }
          // any other v, or another target's snapshot: start empty, as today
        }
      } catch {
        // corrupted snapshot — start empty; in-memory stays the truth
      }
    }

    const readOnly = newerVersion !== undefined;
    return {
      target,
      store,
      readOnly,
      newerVersion,
      async save(): Promise<boolean> {
        if (readOnly) return false; // a newer closegraph's snapshot is never replaced
        if (!storage) return false;
        try {
          await storage.set(surfaceStorageKey(target), JSON.stringify(store.toSnapshot()));
        } catch {
          return false;
        }
        // the snapshot is saved. The index is a listing that must be read to be extended: one
        // that cannot be read is never replaced (that would drop every target it names), and
        // save stays best-effort — the read paths say "index unreadable", this says "not saved"
        try {
          const targets = new Set([...(await readIndex()), target]);
          return writeIndex([...targets]);
        } catch {
          return false;
        }
      },
    };
  }

  return {
    async get(input: string): Promise<SurfaceHandle> {
      const target = normalizeTarget(input);
      let pending = loads.get(target);
      if (pending === undefined) {
        pending = load(target);
        loads.set(target, pending); // assigned before the first await of the caller: in-flight callers share it
      }
      return pending;
    },

    async list(): Promise<string[]> {
      return [...new Set([...loads.keys(), ...(await readIndex())])].sort();
    },

    invalidate(target?: string): void {
      if (target === undefined) loads.clear();
      else loads.delete(normalizeTarget(target));
    },
  };
}
