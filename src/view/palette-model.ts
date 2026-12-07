/**
 * Jump-to-symbol palette model (plan 3 Task 5): prefix filter over the paletteSearch
 * rpc, sync after each keystroke — no debounce (spec decision 9's binary-search range
 * makes each keystroke cheap). No OpenTUI imports.
 *
 * Matches intentionally include File nodes (Ruling 13/M4): file detail is a legit
 * jump target. Out-of-order responses are guarded by a sequence token (R5 pattern).
 */
import type { PaletteSearchPayload } from "../../rpc/index.js";
import { bannerNone, bannerUnavailable, bannerUnknownFreshness, type Banner } from "./banner.js";

export interface PaletteRow {
  ref: string;
  kind: string;
  selected: boolean;
}

export interface PaletteState {
  open: boolean;
  filter: string;
  banner: Banner;
  rows: PaletteRow[];
  cursor: number;
  /** Provenance of the payload behind the rows (M2: overlay title renders the snapshot suffix). */
  source: "built" | "snapshot";
}

/**
 * A search result shaped like the graph palette's, from another index: the
 * surface palette (surfacePalette rpc) lists matches with a `kind` too, and
 * has no staleness to report — its source is always the live store. Structural,
 * so the model serves both without importing the surface contract. `total` is the
 * exact count `matches` were capped from: the model keeps no track of it (it shows
 * the rows it was given); an overlay that discloses the cap reads it off the answer.
 */
export type PaletteSearchLike =
  | { matches: readonly { ref: string; kind: string }[]; staleness?: "fresh" | "unknown"; source?: "built" | "snapshot"; total?: number }
  | { error: "unavailable"; message: string };

export const PALETTE_ACTIONS = ["up", "down", "select", "backspace", "close"] as const;
export type PaletteAction = (typeof PALETTE_ACTIONS)[number];
/** Movement is arrows-ONLY: j/k are filter characters, not navigation (fix Important 3).
 *  Bare ESC is invisible to mock keys (spike D6) — ctrl-c is the alternate close. */
export const PALETTE_KEYMAP: Record<PaletteAction, readonly string[]> = {
  up: ["up"],
  down: ["down"],
  select: ["enter", "return"],
  backspace: ["backspace"],
  close: ["escape", "esc", "ctrl-c"],
};

/** Matches requested per search; the overlay renders at most this many rows. */
const MATCH_LIMIT = 20;

export function createPaletteModel(deps: {
  search: (prefix: string, limit: number) => Promise<PaletteSearchPayload | PaletteSearchLike>;
}) {
  let open = false;
  let filter = "";
  let banner: Banner = bannerNone();
  let source: "built" | "snapshot" = "built";
  let matches: { ref: string; kind: string }[] = [];
  let cursor = 0;
  let searchSeq = 0;

  function applyFailure(message: string): void {
    banner = bannerUnavailable(message);
    matches = [];
    cursor = 0;
  }

  async function runSearch(): Promise<void> {
    const seq = ++searchSeq;
    try {
      const payload = await deps.search(filter, MATCH_LIMIT);
      if (seq !== searchSeq) return; // a newer keystroke already won (R5)
      if ("error" in payload) {
        applyFailure(payload.message);
        return;
      }
      // Ruling 13: the palette replaces the underlying view, so it must carry the
      // staleness banner itself — never silently drop it while open. Source rides
      // along for the overlay's (snapshot) title suffix (M2).
      banner = payload.staleness === "unknown" ? bannerUnknownFreshness() : bannerNone();
      // a payload with no source to report (the surface palette) reads as the live store
      source = payload.source ?? "built";
      matches = payload.matches.map((m) => ({ ref: m.ref, kind: m.kind }));
      cursor = 0;
    } catch (err) {
      if (seq !== searchSeq) return;
      applyFailure(err instanceof Error ? err.message : String(err));
    }
  }

  return {
    /** Opens the overlay fresh: empty filter, empty-prefix search. */
    async open(): Promise<void> {
      open = true;
      filter = "";
      cursor = 0;
      await runSearch();
    },

    /** One printable keystroke: extend the filter and re-search synchronously after it. */
    async type(text: string): Promise<void> {
      if (!open || text.length === 0) return;
      filter += text;
      await runSearch();
    },

    /** Remove the last filter character; a no-op at empty filter (no re-search). */
    async backspace(): Promise<void> {
      if (!open || filter.length === 0) return;
      filter = filter.slice(0, -1);
      await runSearch();
    },

    /** Cursor movement clamps at both ends (deterministic; no wrap). */
    move(delta: number): void {
      if (matches.length === 0) return;
      cursor = Math.max(0, Math.min(cursor + delta, matches.length - 1));
    },

    /** Enter: the highlighted ref (and close), or undefined when nothing matched. */
    select(): string | undefined {
      const picked = open ? matches[cursor]?.ref : undefined;
      if (picked !== undefined) open = false;
      return picked;
    },

    /** Esc: close without choosing. */
    close(): void {
      open = false;
    },

    state(): PaletteState {
      return {
        open,
        filter,
        banner,
        source,
        rows: matches.map((m, i) => ({ ...m, selected: i === cursor })),
        cursor,
      };
    },
  };
}
