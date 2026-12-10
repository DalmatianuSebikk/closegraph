/**
 * Surface agent prompts (design §7.10): the PURE half of the surface route's agent
 * bridge. The three prompts the route injects into the analyst's session are built
 * here — test this tip, open this in Repeater, explain this node — as strings and
 * nothing else: no TUI import, no RPC, nothing is sent from here. The route
 * (`tui/index.tsx`) owns the session wiring; `surface-model.ts` fills the inputs
 * from the RPC payloads.
 *
 * Honesty rulings pinned here:
 * - The plugin never tests. A prompt carries the one tip the analyst picked, and
 *   its rules ride inside the prompt itself, so the agent reads them verbatim.
 * - An absent field is simply not mentioned: no `CWE:`, `Evidence:` or
 *   `Known roles:` line without a value, never an invented one.
 * - A tip tested before without an answer says so (`Tested before:`): the
 *   agent tests it again knowing what was already tried. A confirmed tip is
 *   never tested again — the model answers `t` on one with a footer line, not
 *   with a prompt.
 * - A cap is never silent: when the input carries the exact total a list was cut
 *   from, the prompt says how many were left out (`… +N more`).
 * - No scope rules is a fact the agent must act on, not a gap to gloss over: an
 *   empty scope means "everything" to the plugin, but not to a test — so the
 *   prompt says so and sends the agent to the analyst before anything is sent.
 * - What the analyst adds to a test rides verbatim: one bullet per line under
 *   `The analyst adds:`, after the facts and before the scope rules. It names
 *   what else to test, never what the rules allow — they still close the
 *   prompt and still bound the test.
 */
import type { VerdictOutcome } from "../surface/types.js";

/**
 * The endpoint's method is POST/PUT/PATCH/DELETE, any case (design §7.10) — the
 * tips engine's own predicate, re-exported: one definition, so the flag a tip
 * carries and the one a caller derives from a method can never disagree.
 */
export { isStateChanging } from "../surface/tips.js";

/** `- ` before each line — the list form of the scope rules, the fixed rules and the explain prompt's tips. */
const bullets = (lines: readonly string[]): string[] => lines.map((line) => `- ${line}`);

/** The rules every test-tip prompt ends with, in this order (design §7.10). */
const TEST_TIP_RULES: readonly string[] = [
  "Stay inside the scope rules; never test an out-of-scope node.",
  "Read-only requests only; stop and ask before any state-changing request.",
  "SSRF and race techniques need an explicit go-ahead first.",
  "Send nothing destructive.",
  "When done, ingest the raw observations with closegraph_surface_ingest, tagging each with as: { role }, and add a verdict on this same ref citing their ids.",
  "Open the request in a Burp Repeater tab (create_repeater_tab).",
];

/** Everything a test-tip prompt can honestly carry: the analyst's target and its scope rules, the lead's subject, the tip itself, and what is known about who reaches the endpoint. */
export interface TestTipInput {
  target: string;
  /** The target's scope rules; empty when none are recorded. */
  scope: string[];
  /** The lead's subject — for a role gap, the endpoint that was reached, never the functionality that rolls it up. */
  ref: string;
  /** The rule that fired the tip: with `ref`, the two a verdict names (`claims.verdicts`: `{ ref, ruleId, outcome }`). */
  ruleId: string;
  technique: string;
  why: string;
  try: string;
  /** Omitted when the rule names none — never invented. */
  cwe?: string;
  /**
   * The verdict stored for the tip when it was tested before without an answer
   * (`inconclusive` or `not-exploitable`). Absent on an untested tip; a
   * confirmed one never reaches a prompt.
   */
  tested?: { outcome: VerdictOutcome; note?: string };
  /** The subject's method is POST/PUT/PATCH/DELETE (`isStateChanging`); a functionality's when any endpoint it calls is. */
  stateChanging: boolean;
  /** The SSRF and race techniques: nothing is sent before the analyst's explicit go-ahead. */
  needsGoAhead: boolean;
  roles: string[];
  /** Stored observation ids the tip rests on. */
  evidence: string[];
  /**
   * What the analyst adds to the test, in their own words — what else to try, or what to
   * know going in. Absent when they added nothing; the rules below still bound the test.
   */
  additions?: string;
}

/**
 * The pick of one tip: what to test and where, then what bounds the test — the
 * scope rules (or the sentence that says none is recorded), the stops that apply
 * to this tip, and the fixed rules, which close the prompt flagged or not.
 */
export function buildTestTipPrompt(input: TestTipInput): string {
  const lines = [
    "Test one tip",
    `Target: ${input.target}`,
    `Subject: ${input.ref}`,
    `Rule: ${input.ruleId}`,
    `Tip: ${input.technique} — ${input.why}`,
    `Try: ${input.try}`,
  ];
  // the rule names no CWE — or names an empty one: a label with nothing behind it is not printed
  if (input.cwe !== undefined && input.cwe !== "") lines.push(`CWE: ${input.cwe}`);
  // the note is `—` when the verdict was posted without one: nothing recorded, said so
  if (input.tested !== undefined) lines.push(`Tested before: ${input.tested.outcome} — ${input.tested.note ?? "—"}`);
  if (input.evidence.length > 0) lines.push(`Evidence: ${input.evidence.join(", ")}`);
  if (input.roles.length > 0) lines.push(`Known roles: ${input.roles.join(", ")}`);
  // the analyst's additions ride verbatim, one bullet per line — a blank line is no addition: the label never stands with nothing under it
  const added = (input.additions ?? "").split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (added.length > 0) lines.push("The analyst adds:", ...bullets(added));
  lines.push(
    ...(input.scope.length > 0
      ? ["Scope rules:", ...bullets(input.scope)]
      : ["No scope rules are recorded — confirm the scope with the analyst before sending anything."]),
  );
  if (input.stateChanging) {
    lines.push("State-changing endpoint: read-only requests only, and stop and ask before any state-changing request.");
  }
  if (input.needsGoAhead) lines.push("This technique needs the analyst's explicit go-ahead before you send it.");
  lines.push("Rules:", ...bullets(TEST_TIP_RULES));
  return lines.join("\n");
}

/** The request to open, and the stored observations that carry it. */
export interface RepeaterInput {
  target: string;
  ref: string;
  evidence: string[];
  /** The exact number of observations the node rests on, when the rpc's cap left some out of `evidence`. */
  evidenceTotal?: number;
}

/**
 * `… +N more` when a cap hid `total − shown` items (the rpc lists at most ten); nothing
 * when the total is absent or nothing is hidden — a cap is never silent, and a remainder
 * of zero is never printed. The one arithmetic behind every `… +N more` of the surface:
 * the prompts here, and the route's palette overlay.
 */
export const remainder = (total: number | undefined, shown: number, of = ""): string[] => {
  const hidden = (total ?? shown) - shown;
  return hidden > 0 ? [`… +${hidden} more${of}`] : [];
};

/** The ask: open the request in a Repeater tab and send nothing — the evidence ids say which request, and `… +N more` says when a cap left observations out of them. */
export function buildRepeaterPrompt(input: RepeaterInput): string {
  return [
    `Open this request in a Burp Repeater tab (create_repeater_tab) for ${input.target} — ${input.ref}. Do not send.`,
    ...(input.evidence.length > 0 ? [`Evidence: ${input.evidence.join(", ")}`] : []),
    ...remainder(input.evidenceTotal, input.evidence.length),
  ].join("\n");
}

/** One node as its inspector shows it: the fact lines, and its tips already rendered (`<marker> <technique> — <why>`). */
export interface SurfaceExplainInput {
  target: string;
  ref: string;
  facts: string[];
  tips: string[];
  /** The exact number of the node's tips, when the rpc's cap left some out of `tips`. */
  tipsTotal?: number;
}

/**
 * The IDE prompt style (`buildExplainPrompt` in ide-agent.ts): a focus line naming
 * the node, then the ask — the route injects this as the whole prompt, so the
 * instruction rides inside it, and "do not send anything" with it: explaining is a
 * read, never a test — then only what exists: the facts verbatim, and a tips block
 * when there is a tip to list. A cap that hid tips is not silence: the block then
 * says how many, and still stands when every tip was hidden — by omission the
 * prompt would say there are none.
 */
export function buildSurfaceExplainPrompt(input: SurfaceExplainInput): string {
  const more = remainder(input.tipsTotal, input.tips.length, " tips");
  return [
    `[surface focus: ${input.target} — ${input.ref}]`,
    "Explain in ONE short paragraph what this node is and what its tips mean; do not send anything.",
    ...input.facts,
    ...(input.tips.length > 0 || more.length > 0 ? ["Tips:", ...bullets(input.tips), ...more] : []),
  ].join("\n");
}
