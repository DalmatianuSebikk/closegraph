/**
 * Line renderers for the role-aware surface facts (design §7.7): the role
 * matrix, the intents, tips and leads. The surface tools print them and the
 * RPC handlers reuse them, so every reader meets the same words for the same
 * fact. Pure reads over derived data: nothing here derives a cell, a tip or a
 * verdict, and nothing here writes.
 *
 * Honesty rules, as everywhere in the family: every cap prints `… +N more`
 * with the exact total it was cut from; a value that is missing prints `—`;
 * `?` is a deliberate cell — never exercised as that role — never an error.
 */
import { cellOf, type Capability, type Cell, type EndpointRoleStat, type FunctionalityIntent, type RoleInfo } from "./capability";
import type { SurfaceStore } from "./store";
import { markerFor, type Tip } from "./tips";
import type { SurfaceNode, VerdictOutcome, VerdictRecord } from "./types";

/** Distinct statuses listed for one role. */
const STATUS_CAP = 3;
/** Tips listed in one block. */
const TIPS_CAP = 10;
/** Every line of a tips block is indented by this much. */
const BLOCK_INDENT = "  ";
/** The marker column: a tip's marker padded to this width, then one space — `!!! x` · `!!  x` · `!   x`. */
const MARKER_WIDTH = 3;
/** A blank marker column: the line has no marker, its text aligned with the marked lines'. */
const NO_MARKER = "".padEnd(MARKER_WIDTH);
/** A tip's evidence line starts under the tip's text. */
const EVIDENCE_INDENT = `${BLOCK_INDENT}${NO_MARKER} `;
/** The roles line and the matrix when the target has no role: the family's `—`, saying why. */
const NO_ROLES = "— (no roles recorded)";

const OUTCOME_TEXT: Record<VerdictOutcome, string> = {
  confirmed: "confirmed",
  "not-exploitable": "not exploitable",
  inconclusive: "inconclusive",
};

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** `… +N more` — the exact number a capped list leaves out; nothing when it left out none. */
function more(listed: number, total: number): string {
  return total > listed ? `… +${total - listed} more` : "";
}

/** `<outcome> — <note>`: the verdict's outcome in words, and the analyst's note when there is one. */
function testedText(verdict: VerdictRecord): string {
  return `${OUTCOME_TEXT[verdict.outcome]}${verdict.note === undefined ? "" : ` — ${verdict.note}`}`;
}

/** The statuses one role saw with the count of each, at most STATUS_CAP, then the exact remainder. */
function statusesText(stat: EndpointRoleStat): string {
  const seen = stat.statuses.map(({ status, count }) => `${status} ×${count}`);
  // a request with no response counts as `other` and has no status to list (capability.ts)
  const answered = stat.statuses.reduce((n, { count }) => n + count, 0);
  const unanswered = stat.ok + stat.denied + stat.other - answered;
  if (unanswered > 0) seen.push(`no response ×${unanswered}`);
  const shown = seen.slice(0, STATUS_CAP).join(", ");
  const hidden = more(STATUS_CAP, seen.length);
  return hidden === "" ? shown : `${shown}, ${hidden}`;
}

/**
 * `admin ok (200 ×2) · viewer denied (403 ×1) · editor ?` — every role in
 * matrix order (the order of `roles`): the cell it got on the endpoint and
 * the statuses behind it, or `?` when the role never reached it.
 */
export function rolesLine(stats: Map<string, EndpointRoleStat> | undefined, roles: RoleInfo[]): string {
  if (roles.length === 0) return NO_ROLES;
  return roles
    .map(({ name }) => {
      const stat = stats?.get(name);
      return stat === undefined ? `${name} ?` : `${name} ${cellOf(stat)} (${statusesText(stat)})`;
    })
    .join(" · ");
}

/** `untagged: N` — the observations of an endpoint that belong to no role. Nothing when there are none. */
export function untaggedLine(n: number): string | undefined {
  return n > 0 ? `untagged: ${n}` : undefined;
}

/**
 * `admin ok · viewer ~ · editor ?` — a functionality's cell per role, in
 * matrix order. `?` is the to-do list: the role never exercised it.
 */
export function matrixLine(cells: Map<string, Cell> | undefined, roles: RoleInfo[]): string {
  if (roles.length === 0) return NO_ROLES;
  return roles.map(({ name }) => `${name} ${cells?.get(name) ?? "?"}`).join(" · ");
}

/**
 * `intended for admin (declared) — staff only` — the roles a functionality is
 * meant for, who says so, and why. A guess says `(agent guess)`. No access
 * claim: `intended for — (no access claim)`.
 */
export function intendedLine(intent: FunctionalityIntent | undefined): string {
  if (intent === undefined) return "intended for — (no access claim)";
  const provenance = intent.provenance === "declared" ? "declared" : "agent guess";
  return `intended for ${intent.roles.join(", ")} (${provenance}) — ${intent.because}`;
}

/**
 * One tip's marker, padded to the column: `!!!` an open role gap or a
 * confirmed tip · `!!` an open evidence-backed tip · `!` an open name-only
 * tip · blank when nothing is open (the tip was dismissed).
 */
export function markerColumn(tip: Tip): string {
  return markerFor([tip]).padEnd(MARKER_WIDTH);
}

/**
 * `!!  try XSS — <why> → <try> (CWE-79) [rule: xss-reflected-html] [tested: inconclusive — <note>]`
 * — a tip's marker, its technique, what it rests on, what to attempt, its
 * CWE, the rule a verdict must name to land on it, and the verdict stored
 * for it when the analyst posted one.
 *
 * The rule id is printed on every tip because it is the only key a verdict
 * has: `claims.verdicts[].ruleId` must equal it for the verdict to tick this
 * tip. An agent reading these lines has no other way to learn it.
 */
export function tipLine(tip: Tip): string {
  const cwe = tip.cwe === undefined ? "" : ` (${tip.cwe})`;
  const tested = tip.verdict === undefined ? "" : ` [tested: ${testedText(tip.verdict)}]`;
  return `${markerColumn(tip)} ${tip.technique} — ${tip.why} → ${tip.try}${cwe} [rule: ${tip.ruleId}]${tested}`;
}

/**
 * `    (unknown rule) custom-xss — tested: confirmed — alert(1)` — a stored
 * verdict whose rule fired no tip on its node: a rule of the analyst's own,
 * or one that no longer applies. No marker: it is the record of a test, not
 * a lead to test.
 */
function orphanVerdictLine(verdict: VerdictRecord): string {
  return `${NO_MARKER} (unknown rule) ${verdict.ruleId} — tested: ${testedText(verdict)}`;
}

/**
 * `evidence (15): batch:1/a, batch:1/b … +13 more` — the stored observations
 * a tip rests on: the exact number, the first ids, and the remainder counted
 * off that number — never off the capped list. A tip resting on nothing
 * cites nothing: `evidence (0): —`.
 */
function tipEvidenceLine(tip: Tip): string {
  const ids = tip.evidence.length === 0 ? "—" : tip.evidence.join(", ");
  const hidden = more(tip.evidence.length, tip.evidenceTotal);
  return `${EVIDENCE_INDENT}evidence (${tip.evidenceTotal}): ${ids}${hidden === "" ? "" : ` ${hidden}`}`;
}

/** A stored verdict that has no tip on its node, and the node it is stored on — its line names both. */
export type OrphanVerdict = VerdictRecord & { readonly onRef: string };

/** The functionality a tips block is shown on: it lists leads that sit on other nodes, and those name their subject. */
export interface ShownOn {
  readonly store: SurfaceStore;
  readonly nodeId: string;
}

/**
 * A titled block of tips: `${title} (${tips.length})`, then the first `cap`
 * tips — a line each, and under it the observations it rests on — then
 * `… +N more` with the exact remainder. The verdicts without a rule follow
 * after it (`orphans`, see orphanVerdicts), capped alike with a remainder of
 * their own under their lines: a tip or a verdict the cap leaves out is
 * always counted.
 *
 * Shown on a functionality (`shownOn`), the block lists leads that sit on
 * other nodes: a rolled-up tip ends with `[on <ref>]`, and so does every
 * verdict without a rule — naming the functionality itself when that is
 * where it is stored. The functionality's own tips sit on it, the node named
 * above, and carry no suffix; the block of an endpoint, which is its own
 * subject, carries none at all.
 */
export function tipsBlock(
  title: string,
  tips: readonly Tip[],
  cap = TIPS_CAP,
  orphans: readonly OrphanVerdict[] = [],
  shownOn?: ShownOn,
): string[] {
  // ` [on <ref>]` — the node a lead sits on, as the query tool resolves it; nothing in a block that is its own subject
  const on = (subjectId: string): string => (shownOn === undefined ? "" : ` [on ${leadRef(shownOn.store, { onRef: subjectId })}]`);
  // a functionality's own tip sits on the node named above and needs no name; a rolled-up one names its endpoint
  const rolledUp = (tip: Tip): string => (tip.onRef === shownOn?.nodeId ? "" : on(tip.onRef));
  const lines = [`${title} (${tips.length})`];
  for (const tip of tips.slice(0, cap)) lines.push(`${BLOCK_INDENT}${tipLine(tip)}${rolledUp(tip)}`, tipEvidenceLine(tip));
  const hiddenTips = more(cap, tips.length);
  if (hiddenTips !== "") lines.push(`${BLOCK_INDENT}${hiddenTips}`);
  for (const orphan of orphans.slice(0, cap)) lines.push(`${BLOCK_INDENT}${orphanVerdictLine(orphan)}${on(orphan.onRef)}`);
  const hiddenVerdicts = more(cap, orphans.length);
  if (hiddenVerdicts !== "") lines.push(`${EVIDENCE_INDENT}${hiddenVerdicts}`);
  return lines;
}

/** The verdicts stored on a node whose rule has no tip among `tips`, each with that node — copies, so no reader reaches the store through them. */
function orphansOn(node: SurfaceNode, tips: readonly Tip[]): OrphanVerdict[] {
  const rules = new Set(tips.map((tip) => tip.ruleId));
  const verdicts = node.attrs.verdicts;
  if (!Array.isArray(verdicts)) return [];
  return (verdicts as VerdictRecord[])
    .filter((verdict) => !rules.has(verdict.ruleId))
    .map((verdict) => ({ ...verdict, evidence: [...verdict.evidence], onRef: node.id }));
}

/**
 * The verdicts a node's tips block lists beside its tips: those stored on the
 * node whose rule fired no tip there — and, for a functionality, those of the
 * endpoints it calls, which are the subjects of its roll-up (the in-scope
 * ones, as for tips: nothing names an out-of-scope node). Each with the node
 * it is stored on; by rule id. A stored verdict is never dropped from the
 * output: one whose rule has a tip on its node sits in that tip's line, one
 * whose rule has none is listed here — and still counted when the block's
 * cap leaves some of them out.
 */
export function orphanVerdicts(store: SurfaceStore, tips: Map<string, Tip[]>, nodeId: string): OrphanVerdict[] {
  const node = store.node(nodeId);
  if (node === undefined) return [];
  const subjects: SurfaceNode[] = [node];
  if (node.kind === "Functionality") {
    for (const edge of store.edgesOf(nodeId)) {
      const endpoint = edge.kind === "calls" && edge.from === nodeId ? store.node(edge.to) : undefined;
      if (endpoint !== undefined && !endpoint.outOfScope) subjects.push(endpoint);
    }
  }
  return subjects
    .flatMap((subject) => orphansOn(subject, tips.get(subject.id) ?? []))
    .sort((a, b) => byString(a.ruleId, b.ruleId));
}

/** The endpoints no role ever reached — every observation of them untagged, so they have no column in the matrix. */
export function neverExercised(store: SurfaceStore, cap: Capability): number {
  return store.nodesOf("Endpoint").filter((endpoint) => !cap.byEndpoint.has(endpoint.id)).length;
}

/** Said of a scope rule nothing can match: urls are stored as origin + path, so a rule carrying a query string or a fragment matches none of them. Only a v1 snapshot can hold one — ingest rejects such a rule (derive.ts). */
const UNMATCHABLE_SCOPE_RULE = " (contains a query string or fragment — nothing matches it; replace it)";

/**
 * A scope rule as a scope line prints it: verbatim — annotated, never stripped or rewritten,
 * when nothing can match it. Replacing a rule is the analyst's call; a line only says that
 * this one is dead.
 */
export function scopeRuleLine(rule: string): string {
  return rule.includes("?") || rule.includes("#") ? `${rule}${UNMATCHABLE_SCOPE_RULE}` : rule;
}

/**
 * The ref a lead is followed with: `METHOD /path` for a tip on an endpoint,
 * `<pageRef> :: <name>` for one on a functionality — the query tool resolves
 * both. A subject the store no longer has prints as its exact node id, which
 * the query tool resolves first of all. Only the subject is read, so a bare
 * `onRef` serves.
 */
export function leadRef(store: SurfaceStore, tip: Pick<Tip, "onRef">): string {
  const node = store.node(tip.onRef);
  if (node === undefined) return tip.onRef;
  return node.kind === "Functionality" ? `${node.attrs.pageRef} :: ${node.name}` : node.name;
}
