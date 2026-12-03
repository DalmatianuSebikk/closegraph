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
   *  stays the truth); ALSO updates the index key. Returns whether the write succeeded. */
  save(): Promise<boolean>;
}

/** The suffix the read tools append to what they print about a read-only handle; "" otherwise. */
export function readOnlyNote(handle: Pick<SurfaceHandle, "readOnly">): string {
  return handle.readOnly ? ` — read-only: ${NEWER_SNAPSHOT_MESSAGE}` : "";
}

export interface SurfaceService {
  /** normalizeTarget(input); storage read-through; creates an empty store on miss. */
  get(target: string): Promise<SurfaceHandle>;
  /** Cached targets UNION index key targets (sorted). */
  list(): Promise<string[]>;
  invalidate(target?: string): void; // drop cache (never deletes storage)
}

export function createSurfaceService(storage?: PluginStorage): SurfaceService {
  const handles = new Map<string, SurfaceHandle>();

  async function readIndex(): Promise<string[]> {
    if (!storage) return [];
    try {
      const raw = await storage.get(SURFACE_INDEX_KEY);
      if (typeof raw !== "string") return [];
      const parsed = JSON.parse(raw) as { targets?: string[] };
      return Array.isArray(parsed.targets) ? parsed.targets : [];
    } catch {
      return []; // unreadable index — treat as empty, never throw
    }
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

  return {
    async get(input: string): Promise<SurfaceHandle> {
      const target = normalizeTarget(input);
      const cached = handles.get(target);
      if (cached) return cached;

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
      const handle: SurfaceHandle = {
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
          const targets = new Set([...(await readIndex()), target]);
          return writeIndex([...targets]);
        },
      };
      handles.set(target, handle);
      return handle;
    },

    async list(): Promise<string[]> {
      return [...new Set([...handles.keys(), ...(await readIndex())])].sort();
    },

    invalidate(target?: string): void {
      if (target === undefined) handles.clear();
      else handles.delete(normalizeTarget(target));
    },
  };
}
