/**
 * Tips: rules as data, evaluated against what the store already holds (design §7.6).
 *
 * A tip is a nudge, never a finding. An evidence rule fires only when an observed
 * fact is present and cites the stored observations that carry it; a name rule
 * fires on a param name alone and says so in its `why`. Nothing here is stored and
 * nothing here writes — `tipsFor` is a pure read over the snapshot (the per-store
 * cache is `tipsOf`, src/surface/derived.ts) and `TIP_RULES` is the only place a
 * rule exists.
 *
 * One lead, one subject: a tip attaches to exactly one node — the place the test
 * is sent to or read. Injection, misconfiguration and auth-session tips sit on the
 * endpoint (the param or cookie is named in `why`); a role gap sits on the endpoint
 * that was reached; business-logic tips sit on the functionality, or — for a rule
 * that reads an endpoint's params — on the first functionality calling it. A
 * functionality shows a roll-up of its endpoints' tips (`rollupOf`), never a copy.
 *
 * Out-of-scope nodes get no tips of any rule, and no tip names one: nothing invites testing out
 * of scope. A functionality's rules see only the in-scope endpoints it calls and its in-scope
 * flow neighbours.
 */
import { deriveCapability, type Capability, type FunctionalityIntent } from "./capability";
import { endpointFacts, type EndpointFacts } from "./facts";
import { mimeOf, pathParamName } from "./normalize";
import type { SurfaceStore } from "./store";
import { makeSurfaceNodeId, type ParamLocation, type SetCookieFacts, type StoredObservation, type SurfaceNode, type VerdictRecord } from "./types";

export type TipCategory = "injection" | "access-control" | "misconfiguration" | "auth-session" | "business-logic";
/** `evidence` rests on something observed; `name` rests on a name alone and says so. */
export type TipStrength = "evidence" | "name";
/** Row markers, the IDE's vocabulary: `!!!` an open role gap or a confirmed tip · `!!` an evidence-backed tip · `!` name-based only · `` nothing open. */
export type TipMarker = "!!!" | "!!" | "!" | "";

/** A functionality as a subject's neighbourhood shows it: its name and description, and its access claim when it has one. */
export interface FunctionalityInfo {
  id: string;
  name: string;
  description?: string;
  intended?: FunctionalityIntent;
}

/** What a rule may see. An endpoint subject carries its facts, observations, params, cookies and callers; a functionality subject carries the endpoints it calls and its wiring — the endpoint-only fields are empty there. */
export interface TipSubject {
  kind: "Endpoint" | "Functionality";
  /** Endpoint: attrs.method / path / requiresAuth / statusSeen as the store keeps them. */
  node: SurfaceNode;
  /** The endpoint's aggregated response facts; empty for a functionality subject. */
  facts: EndpointFacts;
  /** The observations on the endpoint, storedId order. */
  observations: StoredObservation[];
  /** Via the endpoint's `takes` edges: by location, then name. */
  params: { name: string; location: ParamLocation }[];
  /** Via the endpoint's `receives` edges: cookie names. */
  cookies: string[];
  /** The functionalities calling the endpoint, name-sorted. */
  functionalities: FunctionalityInfo[];
  /** Functionality subject: the in-scope endpoints it calls, id-sorted — a tip never names an out-of-scope node. */
  endpoints: { id: string; method: string; path: string }[];
  /** Functionality subject: the in-scope functionalities wired before / after it (`wires` edges), name-sorted. */
  wiring: { prev: FunctionalityInfo[]; next: FunctionalityInfo[] };
  capability: Capability;
}

/** What a rule returns when it fires. */
export interface Firing {
  why: string;
  /**
   * Stored ids that carry the fact. Absent, the subject endpoint's observations are cited (a name
   * rule's default). An evidence rule returns the observations that carry its fact, and returns
   * nothing when there are none — an empty list cites nothing, and is never padded with the
   * endpoint's observations (design §7.1: unknown is not "no").
   */
  evidence?: string[];
  /**
   * The exact number of supporting observations when `evidence` reaches the tip
   * already capped — the role gaps cite at most 10 ids per role. Absent, the tip
   * counts `evidence`.
   */
  evidenceTotal?: number;
}

export interface TipRule {
  /** Stable — a verdict claim cites it. */
  id: string;
  category: TipCategory;
  technique: string;
  cwe?: string;
  /** The only strength this rule can produce. */
  strength: TipStrength;
  /** One line: the technique to attempt. */
  try: string;
  /**
   * `endpoint` — read on every endpoint, the tip sits on it · `functionality` — read on every
   * functionality, the tip sits on it · `endpoint-via-functionality` — read on an endpoint, the
   * tip sits on the first functionality calling it (name order) or on the endpoint when none in
   * scope does.
   */
  subject: "endpoint" | "endpoint-via-functionality" | "functionality";
  /** The technique needs the analyst's explicit go-ahead before anything is sent. */
  needsGoAhead?: boolean;
  /** What the tip rests on. */
  when(s: TipSubject): Firing | undefined;
}

export interface Tip {
  ruleId: string;
  category: TipCategory;
  technique: string;
  strength: TipStrength;
  cwe?: string;
  why: string;
  try: string;
  /** Node id the tip attaches to — the lead's one subject. */
  onRef: string;
  /** Stored observation ids: sorted unique, at most 10. */
  evidence: string[];
  /** The exact number of stored observations the tip rests on — the total `evidence` is capped from. */
  evidenceTotal: number;
  /** The stored verdict for this rule on the subject node, when the analyst posted one. */
  verdict?: VerdictRecord;
  needsGoAhead: boolean;
  /** The endpoint's method is POST/PUT/PATCH/DELETE; a functionality's when any endpoint it calls is. */
  stateChanging: boolean;
}

/** Fixed order of the categories inside every group of `sortTips`. */
export const CATEGORY_ORDER: readonly TipCategory[] = ["injection", "access-control", "misconfiguration", "auth-session", "business-logic"];

/** Stored ids one tip cites. */
const EVIDENCE_CAP = 10;
/** The one rule whose open tips lead every list and mark a row `!!!`. */
const ROLE_GAP = "role-gap";
const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// ---- matching (design §7.6: case-insensitive, separators folded) ----

/** Lowercase, then every character that is not a letter or a digit dropped: `file_name` → `filename`, `access-token` → `accesstoken`. */
function foldName(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/** The names in `params` (unique, in `params` order) whose folded form equals one of the folded `words` — whole names only: `sort` does not match `sortby`, nor `include` the word `import`. */
function matching(params: TipSubject["params"], words: readonly string[]): string[] {
  const folded = words.map(foldName);
  const names: string[] = [];
  for (const param of params) {
    if (folded.includes(foldName(param.name)) && !names.includes(param.name)) names.push(param.name);
  }
  return names;
}

/** Whether an already folded name contains one of the `words`: `accesstoken` and `refreshtoken` both hold `token`. */
const holds = (form: string, words: readonly string[]): boolean => words.some((word) => form.includes(foldName(word)));

/** The names in `names` (unique, in `names` order) whose folded form CONTAINS one of the `words`: `access_token`, `refreshToken` and `tokens` all match `token`. */
function containing(names: readonly string[], words: readonly string[]): string[] {
  const hits: string[] = [];
  for (const name of names) {
    if (holds(foldName(name), words) && !hits.includes(name)) hits.push(name);
  }
  return hits;
}

/**
 * Some segment of the path holds one of the `words` as whole words — never as a sub-string:
 * `pin` matches `/pin` and `/2fa/pin`, not `/ping`; `reset` matches `/password-reset`, not
 * `/presets`. A segment's words are its alphanumeric runs (`password-reset` → `password`, `reset`),
 * split again where a lowercase letter meets an uppercase one (`resetPassword` → `reset`,
 * `Password`; digits stay with their word, so `2fa` is one) and folded like the token.
 * A single word also matches as its plain plural (`messages` for `message`, no other suffix), and a
 * token may span consecutive words (`signin` — `/sign-in`, `/user-sign-in`; `apidocs` —
 * `/v3/api-docs.yaml`).
 *
 * A token with a dot in it names a dotfile and is matched literally instead, case-insensitively:
 * the segment equals the token (`.env`, `.git`) or extends it after a dot (`.env.production`) —
 * never the bare word `env` / `git`, which `/env.js` and `/api/env` hold and a dotfile does not.
 * A `{placeholder}` is no name.
 */
function segmentHasWord(path: string, words: readonly string[]): boolean {
  const dotfiles = words.filter((word) => word.includes(".")).map((word) => word.toLowerCase());
  const tokens = new Set(words.filter((word) => !word.includes(".")).map(foldName));
  const segments = path.split("/").filter((segment) => segment !== "" && !/^\{[^}]*\}$/.test(segment));
  return segments.some((segment) => {
    const name = segment.toLowerCase();
    if (dotfiles.some((dotfile) => name === dotfile || name.startsWith(`${dotfile}.`))) return true;
    // alphanumeric runs, then camelCase: a lowercase letter followed by an uppercase one is a boundary
    const parts = segment.split(/[^\p{L}\p{N}]+/u).flatMap((run) => run.split(/(?<=\p{Ll})(?=\p{Lu})/u)).filter((part) => part !== "");
    // every run of consecutive words, folded: `sign`, `signin` for `/sign-in`
    for (let from = 0; from < parts.length; from++) {
      let compound = "";
      for (let to = from; to < parts.length; to++) {
        compound += foldName(parts[to]);
        // a word on its own also matches as its plain plural
        const plural = to === from && compound.endsWith("s") && tokens.has(compound.slice(0, -1));
        if (plural || tokens.has(compound)) return true;
      }
    }
    return false;
  });
}

/**
 * An object-identifier param as developers write it: `id`, `user_id`, `order-id`,
 * `userId`, `orderID`, and the `uuid` / `guid` / `uid` spellings. Read off the raw
 * name, not the folded one — folding would erase the difference between `user_id`
 * (an identifier) and `valid` / `paid` (English words that merely end in -id).
 */
function isIdParam(name: string): boolean {
  return /^(?:id|.*[_-]id)$/i.test(name) || /[a-z0-9](?:Id|ID)$/.test(name) || ["uuid", "guid", "uid"].includes(foldName(name));
}

/** `application/xml`, `text/xml`, and the `+xml` types. */
const isXml = (mime: string | undefined): boolean =>
  mime !== undefined && (mime === "application/xml" || mime === "text/xml" || mime.endsWith("+xml"));

/** The endpoint's method is POST/PUT/PATCH/DELETE (any case) — the design's §7.10 rule; exported for the surface RPC's endpoint cards. */
export const isStateChanging = (method: unknown): boolean => STATE_CHANGING.has(String(method).toUpperCase());
const endpointPath = (node: SurfaceNode): string => (typeof node.attrs.path === "string" ? node.attrs.path : "");

// ---- why texts ----

const quote = (name: string): string => `\`${name}\``;
/** "`q`" / "`q`, `sort`" — a name that sits in two locations is listed once. */
const quoted = (names: readonly string[]): string => [...new Set(names)].map(quote).join(", ");

/** "param `sort` looks like a lookup" / "params `sort`, `q` look like lookups" — `noun` names the kind (`cookie` → "cookie `sid` looks like …"). */
function looksLike(names: readonly string[], singular: string, plural: string, noun = "param"): string {
  return names.length === 1
    ? `${noun} ${quote(names[0]!)} looks like ${singular}`
    : `${noun}s ${quoted(names)} look like ${plural}`;
}

/** A business-logic tip's `why`: a reminder — no rule detects a logic flaw, the tip only stops the analyst forgetting to look (design §7.6). */
const reminder = (why: string): string => `reminder: ${why}`;

/** The stored ids of the subject's observations that carry a fact. */
const citing = (s: TipSubject, carries: (o: StoredObservation) => boolean): string[] => s.observations.filter(carries).map((o) => o.storedId);

// ---- misconfiguration facts (design §7.6: the path, header and cache rows) ----

/** A 2xx status. */
const isSuccess = (status: number | undefined): boolean => status !== undefined && status >= 200 && status < 300;

/** The endpoint's 2xx statuses (`attrs.statusSeen`, a sorted unique union). */
function successStatuses(node: SurfaceNode): number[] {
  const seen = node.attrs.statusSeen;
  return Array.isArray(seen) ? seen.filter(isSuccess) : [];
}

/** `name` was in no reported header set, and at least one set was reported: known absent, not merely unknown (design §7.1). */
const headerAbsent = (facts: EndpointFacts, name: string): boolean => facts.headerReportingCount > 0 && (facts.headerPresence[name] ?? 0) === 0;

/** "2 reported header sets" — the count, pluralised. */
const reportedSets = (count: number): string => `${count} reported header set${count === 1 ? "" : "s"}`;

/** "`content-security-policy` in none of the 2 reported header sets". */
function absentFrom(facts: EndpointFacts, name: string): string {
  return `\`${name}\` in none of the ${reportedSets(facts.headerReportingCount)}`;
}

/** The stored ids of the observations that reported header names and none of `names`. */
const lacking = (s: TipSubject, ...names: string[]): string[] =>
  citing(s, (o) => o.responseSeen.headerReportingCount > 0 && names.every((name) => !o.responseSeen.headerNames.includes(name)));

/** A stored url is origin + path (design §7.1), so its scheme is all it says about the transport. */
const isHttps = (url: unknown): boolean => typeof url === "string" && /^https:/i.test(url);

/** Served over HTTPS at least once. Real Endpoint nodes carry no `attrs.url`: the scheme is read off a stored observation's request url; `attrs.url` counts when a node has one. */
const servedOverHttps = (s: TipSubject): boolean => isHttps(s.node.attrs.url) || s.observations.some((o) => isHttps(o.request.url));

/** The banner headers of design §7.6: `server`, `x-powered-by`, `x-aspnet*`. */
const isBanner = (name: string): boolean => name === "server" || name === "x-powered-by" || name.startsWith("x-aspnet");

/** A value that carries a version — a digit: `nginx/1.18.0` yes, `nginx` no. */
const hasVersion = (value: string): boolean => /\d/.test(value);

/** The banner headers with the values that carry a version, `[name, values]` in header order. */
function versionBanners(values: Record<string, string[]>): [string, string[]][] {
  const banners: [string, string[]][] = [];
  for (const [name, seen] of Object.entries(values)) {
    const versions = isBanner(name) ? seen.filter(hasVersion) : [];
    if (versions.length > 0) banners.push([name, versions]);
  }
  return banners;
}

const ALLOW_ORIGIN = "access-control-allow-origin";
const ALLOW_CREDENTIALS = "access-control-allow-credentials";

/** Why the CORS headers read permissive — the origin is `*` or `null`, or one is set together with `allow-credentials: true`; undefined when neither. */
function corsWhy(values: Record<string, string[]>): string | undefined {
  const origins = values[ALLOW_ORIGIN] ?? [];
  if (origins.length === 0) return undefined;
  const why: string[] = [];
  const wildcard = origins.filter((origin) => origin === "*" || origin === "null");
  if (wildcard.length > 0) why.push(`\`${ALLOW_ORIGIN}\` is ${quoted(wildcard)}`);
  if ((values[ALLOW_CREDENTIALS] ?? []).some((value) => value.trim().toLowerCase() === "true")) {
    why.push(`\`${ALLOW_ORIGIN}\` is set together with \`${ALLOW_CREDENTIALS}: true\``);
  }
  return why.length === 0 ? undefined : why.join("; ");
}

const CACHE_HEADERS = ["cache-control", "pragma", "expires"];

/** HTML or JSON: the responses an authenticated user must not find in a shared cache. */
const isHtmlOrJson = (mime: string): boolean => mime === "text/html" || mime === "application/json";

/** `cache-control` values that carry the `public` directive, as `public, max-age=600` does. */
const publicControls = (values: Record<string, string[]>): string[] =>
  (values["cache-control"] ?? []).filter((value) => value.split(",").some((directive) => directive.trim().toLowerCase() === "public"));

/** What the cache reading needs of a response's facts — an endpoint's or one observation's. */
interface CacheFacts {
  readonly headerReportingCount: number;
  readonly headerNames: readonly string[];
  readonly headerValues: Record<string, string[]>;
}

/** A cache header is known through a reported name or a stored value. */
const cacheHeaderKnown = (seen: CacheFacts, name: string): boolean =>
  seen.headerNames.includes(name) || (seen.headerValues[name] ?? []).length > 0;

/** The facts read cacheable: `cache-control: public`, or no cache header at all — known only when header names were reported. */
const isCacheable = (seen: CacheFacts): boolean =>
  publicControls(seen.headerValues).length > 0 || (seen.headerReportingCount > 0 && !CACHE_HEADERS.some((name) => cacheHeaderKnown(seen, name)));

/** The GraphQL fields of a JSON body — `query` plus `operationName` or `variables`, by folded name; undefined when it is no GraphQL document. */
function graphqlFields(json: boolean, body: readonly string[]): string[] | undefined {
  const names = [...new Set(body.filter((name) => ["query", "operationname", "variables"].includes(foldName(name))))];
  return json && names.length >= 2 && names.some((name) => foldName(name) === "query") ? names : undefined;
}

// ---- auth-session facts (design §7.6: the session-cookie row) ----

/**
 * A cookie name that reads as session-bearing: one of the words inside the folded name — `sid`, `session_id`, `AUTH-TOKEN`, `login_jwt`,
 * so `JSESSIONID`, `PHPSESSID` and `connect.sid` count. Never a bare `id`: `_gid`, `__zlcmid`, `countryId` are analytics and preference
 * cookies, on nearly every page.
 */
const isSessionCookie = (name: string): boolean => holds(foldName(name), ["session", "sess", "sid", "token", "auth", "jwt", "login"]);

/** The flags a session-like Set-Cookie lacks — `secure` and / or `samesite`; undefined when it carries both or is not session-like. */
function lackingFlags(cookie: SetCookieFacts): string[] | undefined {
  if (!isSessionCookie(cookie.name)) return undefined;
  const missing = [cookie.secure === true ? "" : "secure", cookie.samesite === undefined ? "samesite" : ""].filter((flag) => flag !== "");
  return missing.length === 0 ? undefined : missing;
}

// ---- the starter pack (design §7.6) ----

/** A rule that fires when a param's name is one of `words` — the plain "param like …" rows. */
function namedParam(rule: {
  id: string;
  category: TipCategory;
  technique: string;
  cwe: string;
  try: string;
  words: string[];
  like: [singular: string, plural: string];
  /** `endpoint`, unless the tip belongs to the functionality calling the endpoint. */
  subject?: "endpoint" | "endpoint-via-functionality";
  needsGoAhead?: boolean;
}): TipRule {
  return {
    id: rule.id,
    category: rule.category,
    technique: rule.technique,
    cwe: rule.cwe,
    strength: "name",
    try: rule.try,
    subject: rule.subject ?? "endpoint",
    ...(rule.needsGoAhead ? { needsGoAhead: true } : {}),
    when: (s) => {
      const names = matching(s.params, rule.words);
      if (names.length === 0) return undefined;
      const why = looksLike(names, rule.like[0], rule.like[1]);
      // a business-logic tip is a reminder, and says so
      return { why: rule.category === "business-logic" ? reminder(why) : why };
    },
  };
}

export const TIP_RULES: TipRule[] = [
  {
    id: "xss-reflected-html",
    category: "injection",
    technique: "try XSS",
    cwe: "CWE-79",
    strength: "evidence",
    try: "send markup, see if it survives unescaped",
    subject: "endpoint",
    when: (s) => {
      if (!s.facts.contentTypes.includes("text/html") || s.facts.reflectedBody.length === 0) return undefined;
      return {
        why: `a \`text/html\` body reflects ${quoted(s.facts.reflectedBody)}`,
        evidence: citing(s, (o) => o.responseSeen.reflectedBody.length > 0),
      };
    },
  },
  {
    id: "open-redirect-reflected-location",
    category: "injection",
    technique: "try an open redirect",
    cwe: "CWE-601",
    strength: "evidence",
    try: "put an external URL in that param; watch `Location`",
    subject: "endpoint",
    when: (s) =>
      s.facts.reflectedLocation.length === 0
        ? undefined
        : {
            why: `\`Location\` reflects ${quoted(s.facts.reflectedLocation)}`,
            evidence: citing(s, (o) => o.responseSeen.reflectedLocation.length > 0),
          },
  },
  {
    id: "server-error-on-input",
    category: "injection",
    technique: "read the error",
    cwe: "CWE-89",
    strength: "evidence",
    try: "break the input's syntax and compare",
    subject: "endpoint",
    when: (s) => {
      const count = s.facts.serverErrorCount;
      if (s.params.length === 0 || count === 0) return undefined;
      return {
        why: `${count} 5xx response${count === 1 ? "" : "s"} on an endpoint that takes ${quoted(s.params.map((p) => p.name))} — the cause is unknown, that is the test`,
        evidence: citing(s, (o) => (o.response?.status ?? 0) >= 500),
      };
    },
  },
  {
    id: "xxe-xml-body",
    category: "injection",
    technique: "try XXE",
    cwe: "CWE-611",
    strength: "evidence",
    try: "send external / parameter entities",
    subject: "endpoint",
    when: (s) => {
      const xml = s.facts.requestContentTypes.filter(isXml);
      return xml.length === 0
        ? undefined
        : { why: `the request body is XML (${quoted(xml)})`, evidence: citing(s, (o) => isXml(mimeOf(o.request.contentType))) };
    },
  },
  {
    id: "upload-multipart",
    category: "injection",
    technique: "try upload restrictions",
    cwe: "CWE-434",
    strength: "evidence",
    try: "double extensions, content-type mismatch, SVG with script",
    subject: "endpoint",
    when: (s) =>
      s.facts.requestContentTypes.includes("multipart/form-data")
        ? { why: "the request body is `multipart/form-data`", evidence: citing(s, (o) => mimeOf(o.request.contentType) === "multipart/form-data") }
        : undefined,
  },
  namedParam({
    id: "sql-injection-lookup-param",
    category: "injection",
    technique: "try SQL injection",
    cwe: "CWE-89",
    try: "`'`, boolean pairs, errors, timing",
    words: ["sort", "order", "filter", "where", "select", "query", "search", "q"],
    like: ["a lookup", "lookups"],
  }),
  {
    id: "nosql-injection-json",
    category: "injection",
    technique: "try NoSQL operator injection",
    cwe: "CWE-943",
    strength: "name",
    try: "`{\"$ne\":null}` as a value",
    subject: "endpoint",
    when: (s) => {
      if (!s.facts.requestContentTypes.includes("application/json")) return undefined;
      const names = matching(
        s.params.filter((p) => p.location === "body"),
        ["filter", "where", "query", "username", "email", "password", "role"],
      );
      return names.length === 0 ? undefined : { why: `JSON body; ${looksLike(names, "a query field", "query fields")}` };
    },
  },
  namedParam({
    id: "command-injection-param",
    category: "injection",
    technique: "try command injection",
    cwe: "CWE-78",
    try: "chain a second command",
    words: ["cmd", "command", "exec", "run", "ping", "shell", "task", "job"],
    like: ["a command", "commands"],
  }),
  namedParam({
    id: "path-traversal-param",
    category: "injection",
    technique: "try path traversal",
    cwe: "CWE-22",
    try: "`../`, `....//`, encodings",
    words: ["file", "filename", "path", "dir", "include", "template", "download", "view", "load"],
    like: ["a file path", "file paths"],
  }),
  namedParam({
    id: "ssrf-url-param",
    category: "injection",
    technique: "try SSRF",
    cwe: "CWE-918",
    try: "point it at an address you control (needs your go-ahead)",
    words: ["url", "uri", "link", "host", "server", "fetch", "proxy", "webhook", "callback", "import"],
    like: ["a URL", "URLs"],
    needsGoAhead: true,
  }),
  namedParam({
    id: "open-redirect-param",
    category: "injection",
    technique: "try an open redirect",
    cwe: "CWE-601",
    try: "put an external URL in that param; watch `Location`",
    words: ["redirect", "next", "return", "continue", "dest", "target", "goto", "url"],
    like: ["a redirect target", "redirect targets"],
  }),
  {
    id: "ssti-param",
    category: "injection",
    technique: "try template injection",
    cwe: "CWE-1336",
    strength: "name",
    try: "`${7*7}`, `{{7*7}}`",
    subject: "endpoint",
    when: (s) => {
      const names = matching(s.params, ["template", "tpl", "expr", "eval", "render", "format", "message"]);
      const path = endpointPath(s.node);
      // render/send-like: templates, mail, documents — a whole word of a segment
      const renderLike = segmentHasWord(path, [
        "render", "send", "mail", "template", "preview", "print", "export", "notify", "notification", "invite", "sms", "message",
        "pdf", "report", "invoice", "receipt", "newsletter",
      ]);
      if (names.length === 0 || !renderLike) return undefined;
      return { why: `${looksLike(names, "a template input", "template inputs")}, on a render/send-like path (\`${path}\`)` };
    },
  },
  namedParam({
    id: "upload-param-name",
    category: "injection",
    technique: "try upload restrictions",
    cwe: "CWE-434",
    try: "double extensions, content-type mismatch, SVG with script",
    words: ["file", "upload", "avatar", "image", "import", "attachment"],
    like: ["an upload", "uploads"],
  }),
  {
    id: ROLE_GAP,
    category: "access-control",
    technique: "Missing authorization (role gap)",
    cwe: "CWE-862",
    strength: "evidence",
    try: "replay as that role, inspect the data",
    subject: "endpoint",
    when: (s) => {
      // every gap on one endpoint breaks the same intent: same intended roles, provenance and reason
      const gaps = s.capability.gaps.filter((g) => g.endpointId === s.node.id);
      const first = gaps[0];
      if (first === undefined) return undefined;
      return {
        why: `${gaps.map((g) => g.role).join(", ")} reached this though intended for ${first.intendedRoles.join(", ")} (${first.provenance === "declared" ? "declared" : "agent guess"})`,
        evidence: gaps.flatMap((g) => g.evidence),
        // a gap cites at most 10 ids per role (capability.ts); the gaps' roles are distinct, so their totals add up exactly
        evidenceTotal: gaps.reduce((sum, g) => sum + g.evidenceTotal, 0),
      };
    },
  },
  {
    id: "mass-assignment-privileged-field",
    category: "access-control",
    technique: "try mass assignment",
    cwe: "CWE-915",
    strength: "name",
    try: "add the field, or alter it",
    subject: "endpoint",
    when: (s) => {
      const names = matching(
        s.params.filter((p) => p.location === "body"),
        ["role", "isAdmin", "permissions", "plan", "balance", "verified", "ownerId"],
      );
      const path = endpointPath(s.node);
      if (names.length === 0 || !segmentHasWord(path, ["me", "my", "profile", "account", "settings", "preferences", "password", "personal", "user"])) return undefined;
      return { why: `body ${looksLike(names, "a privileged field", "privileged fields")}, on a self-service-like path (\`${path}\`)` };
    },
  },
  {
    id: "bola-id-param",
    category: "access-control",
    technique: "try another account's identifier",
    cwe: "CWE-639",
    strength: "name",
    try: "compare the responses",
    subject: "endpoint",
    when: (s) => {
      if (s.node.attrs.requiresAuth !== true) return undefined;
      const names = s.params.map((p) => p.name).filter(isIdParam);
      const segment = pathParamName(endpointPath(s.node)) !== undefined;
      if (!segment && names.length === 0) return undefined;
      const what = [segment ? "an `{id}` path segment" : "", names.length === 0 ? "" : looksLike(names, "an object identifier", "object identifiers")];
      return { why: `authenticated endpoint with ${what.filter((part) => part !== "").join("; ")}` };
    },
  },

  // misconfiguration — the admin path, sensitive paths, missing headers, banners, CORS, caching, GraphQL
  {
    id: "admin-path-never-challenged",
    category: "access-control",
    technique: "Missing authorization (admin path never challenged)",
    cwe: "CWE-862",
    strength: "name",
    try: "open it without credentials",
    subject: "endpoint",
    when: (s) => {
      const path = endpointPath(s.node);
      // the words are whole words of a segment: `/wp-admin`, `/admin-panel`, `/internal-api`
      if (s.node.attrs.requiresAuth === true || !segmentHasWord(path, ["admin", "administrator", "manage", "management", "dashboard", "console", "internal"])) return undefined;
      return { why: `\`${path}\` looks like an admin path and was never challenged (absence is not proof)` };
    },
  },
  {
    id: "sensitive-path-exposed",
    category: "misconfiguration",
    technique: "Sensitive path exposed",
    cwe: "CWE-200",
    strength: "evidence",
    try: "open it, check what leaks",
    subject: "endpoint",
    when: (s) => {
      const path = endpointPath(s.node);
      // whole words, and the dotfiles literally: `env` inside `environment` and `git` inside `digital` leak nothing, nor does
      // the bare word `env` (`/env.js`); a word may sit inside a segment: `phpinfo.php`, `swagger-ui`, `/v3/api-docs`
      const sensitive = segmentHasWord(path, [".env", ".git", "actuator", "phpinfo", "debug", "console", "swagger", "api-docs"]);
      const answered = successStatuses(s.node);
      if (!sensitive || answered.length === 0) return undefined;
      return {
        why: `\`${path}\` looks like a sensitive path and answered ${answered.join(", ")}`,
        evidence: citing(s, (o) => isSuccess(o.response?.status)),
      };
    },
  },
  {
    id: "missing-csp",
    category: "misconfiguration",
    technique: "CSP absent",
    cwe: "CWE-693",
    strength: "evidence",
    try: "confirm the header is missing on every HTML response",
    subject: "endpoint",
    when: (s) => {
      if (!s.facts.contentTypes.includes("text/html") || !headerAbsent(s.facts, "content-security-policy")) return undefined;
      return { why: `\`text/html\` seen; ${absentFrom(s.facts, "content-security-policy")}`, evidence: lacking(s, "content-security-policy") };
    },
  },
  {
    id: "missing-nosniff",
    category: "misconfiguration",
    technique: "MIME sniffing not disabled",
    cwe: "CWE-16",
    strength: "evidence",
    try: "confirm the header is missing on every response",
    subject: "endpoint",
    when: (s) => {
      if (!headerAbsent(s.facts, "x-content-type-options")) return undefined;
      return { why: absentFrom(s.facts, "x-content-type-options"), evidence: lacking(s, "x-content-type-options") };
    },
  },
  {
    id: "missing-frame-protection",
    category: "misconfiguration",
    technique: "clickjacking",
    cwe: "CWE-1021",
    strength: "evidence",
    try: "try framing it",
    subject: "endpoint",
    when: (s) => {
      if (!s.facts.contentTypes.includes("text/html") || !headerAbsent(s.facts, "x-frame-options") || !headerAbsent(s.facts, "content-security-policy")) {
        return undefined;
      }
      return {
        why: `\`text/html\` seen; neither \`x-frame-options\` nor \`content-security-policy\` in any of the ${reportedSets(s.facts.headerReportingCount)}`,
        evidence: lacking(s, "x-frame-options", "content-security-policy"),
      };
    },
  },
  {
    id: "missing-hsts",
    category: "misconfiguration",
    technique: "HSTS absent (if served over HTTPS)",
    cwe: "CWE-319",
    strength: "evidence",
    try: "confirm the header is missing on every HTTPS response",
    subject: "endpoint",
    when: (s) => {
      if (!headerAbsent(s.facts, "strict-transport-security") || !servedOverHttps(s)) return undefined;
      const evidence = citing(s, (o) => isHttps(o.request.url) && o.responseSeen.headerReportingCount > 0 && !o.responseSeen.headerNames.includes("strict-transport-security"));
      // an https response whose headers were never reported is unknown, not "no HSTS": nothing carries the fact
      return evidence.length === 0 ? undefined : { why: `${absentFrom(s.facts, "strict-transport-security")}, served over HTTPS`, evidence };
    },
  },
  {
    id: "version-banner",
    category: "misconfiguration",
    technique: "version disclosure",
    cwe: "CWE-200",
    strength: "evidence",
    try: "match the version to known vulnerabilities",
    subject: "endpoint",
    when: (s) => {
      const banners = versionBanners(s.facts.headerValues);
      if (banners.length === 0) return undefined;
      return {
        why: banners.map(([name, versions]) => `\`${name}\` is ${quoted(versions)}`).join("; "),
        evidence: citing(s, (o) => versionBanners(o.responseSeen.headerValues).length > 0),
      };
    },
  },
  {
    id: "cors-permissive",
    category: "misconfiguration",
    technique: "CORS",
    cwe: "CWE-942",
    strength: "evidence",
    try: "try a foreign origin with credentials",
    subject: "endpoint",
    when: (s) => {
      const why = corsWhy(s.facts.headerValues);
      if (why === undefined) return undefined;
      // the headers are read per response: an origin on one and credentials on another prove nothing — no observation carries the fact
      const evidence = citing(s, (o) => corsWhy(o.responseSeen.headerValues) !== undefined);
      return evidence.length === 0 ? undefined : { why, evidence };
    },
  },
  {
    id: "sensitive-response-cacheable",
    category: "misconfiguration",
    technique: "Sensitive response cacheable",
    cwe: "CWE-525",
    strength: "evidence",
    try: "check caches store authenticated content",
    subject: "endpoint",
    when: (s) => {
      const challenged = s.node.attrs.requiresAuth === true;
      const types = s.facts.contentTypes.filter(isHtmlOrJson);
      // authenticated = challenged, or cookies were seen on the endpoint
      if ((!challenged && s.cookies.length === 0) || types.length === 0 || !isCacheable(s.facts)) return undefined;
      const controls = publicControls(s.facts.headerValues);
      return {
        why: [
          `authenticated (${challenged ? "challenged" : `${quoted(s.cookies)} seen`})`,
          `${quoted(types)} seen`,
          controls.length > 0 ? `\`cache-control\` is ${quoted(controls)}` : `no cache header in any of the ${reportedSets(s.facts.headerReportingCount)}`,
        ].join("; "),
        evidence: citing(s, (o) => isCacheable(o.responseSeen)),
      };
    },
  },
  {
    id: "graphql-introspection",
    category: "misconfiguration",
    technique: "looks like GraphQL",
    strength: "evidence",
    try: "try introspection, batching, field-level auth",
    subject: "endpoint",
    when: (s) => {
      const names = graphqlFields(
        s.facts.requestContentTypes.includes("application/json"),
        s.params.filter((p) => p.location === "body").map((p) => p.name),
      );
      if (names === undefined) return undefined;
      // one JSON body must carry the fields: `query` in one request and `variables` in another are no document — nothing carries the fact
      const evidence = citing(s, (o) =>
        graphqlFields(mimeOf(o.request.contentType) === "application/json", (o.params ?? []).filter((p) => p.in === "body").map((p) => p.name)) !== undefined
      );
      return evidence.length === 0 ? undefined : { why: `JSON body with ${quoted(names)}`, evidence };
    },
  },

  // auth-session — session cookies, CSRF, tokens, the reset and login paths
  {
    id: "cookie-flags-missing",
    category: "auth-session",
    technique: "Cookie flags missing",
    cwe: "CWE-614",
    strength: "evidence",
    try: "check cookie flags",
    subject: "endpoint",
    when: (s) => {
      // read per observation: the endpoint's `setCookieFlags` keeps only the last setter of a cookie name
      const weak = new Set<string>();
      for (const o of s.observations) {
        for (const cookie of o.responseSeen.setCookies) {
          const missing = lackingFlags(cookie);
          if (missing !== undefined) weak.add(`\`${cookie.name}\` was set without ${quoted(missing)}`);
        }
      }
      if (weak.size === 0) return undefined;
      return { why: [...weak].join("; "), evidence: citing(s, (o) => o.responseSeen.setCookies.some((cookie) => lackingFlags(cookie) !== undefined)) };
    },
  },
  {
    id: "csrf-token-absent",
    category: "auth-session",
    technique: "try CSRF",
    cwe: "CWE-352",
    strength: "name",
    try: "test without a token (check SameSite first)",
    subject: "endpoint",
    when: (s) => {
      if (!isStateChanging(s.node.attrs.method)) return undefined;
      const challenged = s.node.attrs.requiresAuth === true;
      // authenticated = challenged, or cookies were seen on the endpoint
      if (!challenged && s.cookies.length === 0) return undefined;
      if (containing([...s.params.map((p) => p.name), ...s.cookies], ["csrf", "xsrf"]).length > 0) return undefined;
      // a token in a request header is never stored: the names seen are all this rests on
      return {
        why: `authenticated (${challenged ? "challenged" : `${quoted(s.cookies)} seen`}), state-changing; no csrf- or xsrf-like param or cookie seen (absence is not proof)`,
      };
    },
  },
  {
    id: "auth-token-present",
    category: "auth-session",
    technique: "Auth token present",
    cwe: "CWE-613",
    strength: "name",
    try: "check where it is accepted, expiry, algorithm, scope",
    subject: "endpoint",
    when: (s) => {
      const words = ["token", "jwt", "accesstoken", "apikey", "session"];
      const params = containing(s.params.map((p) => p.name), words);
      const cookies = containing(s.cookies, words);
      if (params.length === 0 && cookies.length === 0) return undefined;
      return {
        why: [
          params.length === 0 ? "" : looksLike(params, "an auth token", "auth tokens"),
          cookies.length === 0 ? "" : looksLike(cookies, "an auth token", "auth tokens", "cookie"),
        ]
          .filter((part) => part !== "")
          .join("; "),
      };
    },
  },
  {
    id: "password-reset-host-header",
    category: "auth-session",
    technique: "Password reset host header",
    cwe: "CWE-644",
    strength: "name",
    try: "try `Host` / `X-Forwarded-Host` poisoning of the reset link",
    subject: "endpoint",
    when: (s) => {
      const path = endpointPath(s.node);
      // the words are whole words of a segment: `/forgot-password`, `/api/reset`, `/account/recover`
      if (!segmentHasWord(path, ["reset", "forgot", "recover"])) return undefined;
      return { why: `\`${path}\` looks like a password reset path` };
    },
  },
  {
    id: "auth-brute-force",
    category: "auth-session",
    technique: "Auth brute force",
    cwe: "CWE-307",
    strength: "name",
    try: "check rate limiting / lockout",
    subject: "endpoint",
    when: (s) => {
      const path = endpointPath(s.node);
      // the words are whole words of a segment: `/sign-in`, `/otp/send`, `/2fa/verify`, `/wp-login.php`
      if (!segmentHasWord(path, ["login", "signin", "otp", "2fa", "verify", "pin"])) return undefined;
      return { why: `\`${path}\` looks like a login or verification path` };
    },
  },

  // business-logic — reminders: no rule detects a logic flaw
  namedParam({
    id: "logic-tunable-amount",
    category: "business-logic",
    technique: "Tunable amounts",
    cwe: "CWE-840",
    try: "try negative, zero, huge values; altered price; reused coupon",
    words: ["qty", "quantity", "amount", "price", "total", "discount", "coupon", "credit", "balance", "points"],
    like: ["a tunable amount", "tunable amounts"],
    subject: "endpoint-via-functionality",
  }),
  {
    id: "logic-multi-step",
    category: "business-logic",
    technique: "Multi-step flow",
    cwe: "CWE-841",
    strength: "name",
    try: "try skipping or replaying steps",
    subject: "functionality",
    when: (s) => {
      const prev = s.wiring.prev.map((f) => f.name);
      const next = s.wiring.next.map((f) => f.name);
      if (prev.length === 0 && next.length === 0) return undefined;
      const where = [prev.length === 0 ? "" : `after ${quoted(prev)}`, next.length === 0 ? "" : `before ${quoted(next)}`].filter((part) => part !== "");
      return { why: reminder(`wired into a flow (${where.join(", ")})`) };
    },
  },
  {
    id: "logic-race-on-side-effect",
    category: "business-logic",
    technique: "Race on a side effect",
    cwe: "CWE-362",
    strength: "name",
    try: "try the same request twice in parallel (needs your go-ahead)",
    subject: "functionality",
    needsGoAhead: true,
    when: (s) => {
      // state-changing endpoints with a side-effect word as a whole word of a segment: `/transfer`, `/api/redeem`, `/bank-transfer`
      const effects = s.endpoints.filter((e) => isStateChanging(e.method) && segmentHasWord(e.path, ["transfer", "withdraw", "withdrawal", "redeem", "refund", "invite", "checkout", "cancel", "cancellation"]));
      if (effects.length === 0) return undefined;
      return { why: reminder(`calls ${effects.map((e) => `${e.method} \`${e.path}\``).join(", ")}`) };
    },
  },
];

// ---- order and markers ----

/** Untested, or tested without an answer yet. */
export const isOpen = (tip: Tip): boolean => tip.verdict === undefined || tip.verdict.outcome === "inconclusive";

/** A tip set's testing tally — the tick's three numbers: how many tips, how many carry a stored verdict, how many are still open. A tip counts once (a page lists an endpoint's tip under each functionality that calls it). */
export function tipCounts(tips: readonly Tip[]): { tips: number; tested: number; open: number } {
  const seen = new Set<string>();
  let tested = 0;
  let open = 0;
  for (const tip of tips) {
    const key = `${tip.onRef}|${tip.ruleId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (tip.verdict !== undefined) tested += 1;
    if (isOpen(tip)) open += 1;
  }
  return { tips: seen.size, tested, open };
}

/** The groups of design §7.6, in order: confirmed → open role gap → other open evidence → open name → not-exploitable. */
function groupOf(tip: Tip): number {
  if (tip.verdict?.outcome === "confirmed") return 0;
  if (tip.verdict?.outcome === "not-exploitable") return 4;
  if (tip.ruleId === ROLE_GAP) return 1;
  return tip.strength === "evidence" ? 2 : 3;
}

function byString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A new array in tip order: the groups of design §7.6, then category, then rule id, then subject. The input is left as it is. */
export function sortTips(tips: Tip[]): Tip[] {
  return [...tips].sort(
    (a, b) =>
      groupOf(a) - groupOf(b) ||
      CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) ||
      byString(a.ruleId, b.ruleId) ||
      byString(a.onRef, b.onRef),
  );
}

/** The tips still worth a look: `sortTips` without the not-exploitable ones. */
export function leadsOf(tips: readonly Tip[]): Tip[] {
  return sortTips(tips.filter((tip) => tip.verdict?.outcome !== "not-exploitable"));
}

/** `!!!` a confirmed tip or an open role gap · `!!` an open evidence-backed tip · `!` open name-based tips only · `` nothing open. */
export function markerFor(tips: readonly Tip[]): TipMarker {
  if (tips.some((tip) => tip.verdict?.outcome === "confirmed")) return "!!!";
  if (tips.some((tip) => tip.ruleId === ROLE_GAP && isOpen(tip))) return "!!!";
  if (tips.some((tip) => tip.strength === "evidence" && isOpen(tip))) return "!!";
  return tips.some(isOpen) ? "!" : "";
}

/** Its endpoints' tips via the `calls` edges — once per (rule, subject), in tip order. Out-of-scope endpoints have no entry in `tips`, so they contribute nothing. */
export function rollupOf(tips: Map<string, Tip[]>, store: SurfaceStore, functionalityId: string): Tip[] {
  const seen = new Set<string>();
  const rolled: Tip[] = [];
  for (const edge of store.edgesOf(functionalityId)) {
    if (edge.kind !== "calls" || edge.from !== functionalityId) continue;
    for (const tip of tips.get(edge.to) ?? []) {
      const key = JSON.stringify([tip.ruleId, tip.onRef]);
      if (seen.has(key)) continue;
      seen.add(key);
      rolled.push(tip);
    }
  }
  return sortTips(rolled);
}

// ---- evaluation ----

function pushTo<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

/** Sorted unique stored ids. */
const uniqueIds = (ids: readonly string[]): string[] => [...new Set(ids)].sort();

/** Sorted unique, at most EVIDENCE_CAP. */
const capped = (ids: readonly string[]): string[] => uniqueIds(ids).slice(0, EVIDENCE_CAP);

/**
 * One tip per (node, rule) — design §7.6, and a verdict is per (subject, rule).
 * A rule that fires again for the same subject joins the tip already there: its
 * why, its evidence, and a state-changing endpoint makes the tip state-changing.
 * (Only an endpoint-via-functionality rule can: on a second endpoint whose first
 * in-scope caller is the same functionality.)
 */
function addTip(collected: Map<string, Tip[]>, tip: Tip): void {
  const tips = collected.get(tip.onRef);
  const prior = tips?.find((t) => t.ruleId === tip.ruleId);
  if (tips === undefined || prior === undefined) {
    pushTo(collected, tip.onRef, tip);
    return;
  }
  const whys = prior.why.split("; ");
  if (!whys.includes(tip.why)) whys.push(tip.why);
  prior.why = whys.join("; ");
  prior.evidence = uniqueIds([...prior.evidence, ...tip.evidence]);
  prior.evidenceTotal = Math.max(prior.evidenceTotal, tip.evidenceTotal);
  prior.stateChanging = prior.stateChanging || tip.stateChanging;
}

/**
 * Cuts a tip's `evidence` to EVIDENCE_CAP and records the exact total it was cut
 * from — the honesty rule: every cap is paired with its exact total. Until here a
 * collected tip holds every id it rests on, so a join (`addTip`) loses none.
 */
function capEvidence(tip: Tip): void {
  tip.evidenceTotal = Math.max(tip.evidenceTotal, tip.evidence.length);
  tip.evidence = capped(tip.evidence);
}

/** The verdict stored for `ruleId` on the node a tip attaches to — a copy, so no reader reaches the store through a tip. */
function verdictOn(node: SurfaceNode | undefined, ruleId: string): VerdictRecord | undefined {
  const verdicts = node?.attrs.verdicts;
  if (!Array.isArray(verdicts)) return undefined;
  const record = (verdicts as VerdictRecord[]).find((v) => v.ruleId === ruleId);
  return record === undefined ? undefined : { ...record, evidence: [...record.evidence] };
}

function tipOf(rule: TipRule, fired: Firing, onRef: string, stateChanging: boolean, subject: SurfaceNode | undefined, defaults: readonly string[]): Tip {
  const verdict = verdictOn(subject, rule.id);
  return {
    ruleId: rule.id,
    category: rule.category,
    technique: rule.technique,
    strength: rule.strength,
    ...(rule.cwe === undefined ? {} : { cwe: rule.cwe }),
    why: fired.why,
    try: rule.try,
    onRef,
    // every id the tip rests on — uncapped until capEvidence pairs the cap with the exact total.
    // Only an absent list falls back to the subject endpoint's observations: an empty one cites nothing.
    evidence: uniqueIds(fired.evidence ?? defaults),
    evidenceTotal: fired.evidenceTotal ?? 0,
    ...(verdict === undefined ? {} : { verdict }),
    needsGoAhead: rule.needsGoAhead === true,
    stateChanging,
  };
}

/**
 * Every tip of the snapshot: node id → its tips in tip order. Only nodes with at
 * least one tip have an entry, and an out-of-scope node never does. A pure read —
 * the same snapshot gives the same tips.
 */
export function tipsFor(store: SurfaceStore): Map<string, Tip[]> {
  const capability = deriveCapability(store);
  const endpoints = store.nodesOf("Endpoint");
  const functionalities = store.nodesOf("Functionality");

  const observationsOf = new Map<string, StoredObservation[]>(); // endpoint node id → its observations, storedId order
  for (const obs of store.observations()) pushTo(observationsOf, makeSurfaceNodeId("Endpoint", obs.endpointQn), obs);

  // an endpoint's params and cookies: its `takes` / `receives` edges
  const paramsOf = new Map<string, TipSubject["params"]>();
  const cookiesOf = new Map<string, string[]>();
  for (const endpoint of endpoints) {
    for (const edge of store.edgesOf(endpoint.id)) {
      if (edge.from !== endpoint.id) continue; // the `calls` edges arriving here are read from the functionality
      const to = store.node(edge.to);
      if (edge.kind === "takes" && to?.kind === "Param") pushTo(paramsOf, endpoint.id, { name: to.name, location: to.attrs.location as ParamLocation });
      else if (edge.kind === "receives" && to?.kind === "Cookie") pushTo(cookiesOf, endpoint.id, to.name);
    }
  }

  // what each functionality calls, who calls each endpoint, and the wiring
  const infoOf = (node: SurfaceNode): FunctionalityInfo => {
    const intended = capability.intent.get(node.id);
    return {
      id: node.id,
      name: node.name,
      ...(typeof node.attrs.description === "string" ? { description: node.attrs.description } : {}),
      ...(intended === undefined ? {} : { intended }),
    };
  };
  const byName = (a: FunctionalityInfo, b: FunctionalityInfo): number => byString(a.name, b.name) || byString(a.id, b.id);
  // a tip never names an out-of-scope node (design §7.6): a functionality's rules see the in-scope half of its neighbourhood
  const inScope = <T extends { id: string }>(nodes: readonly T[]): T[] => nodes.filter((n) => !store.node(n.id)?.outOfScope);
  const calledOf = new Map<string, TipSubject["endpoints"]>(); // functionalityId → the endpoints it calls
  const callersOf = new Map<string, FunctionalityInfo[]>(); // endpointId → the functionalities calling it
  const prevOf = new Map<string, FunctionalityInfo[]>(); // functionalityId → wired before it
  const nextOf = new Map<string, FunctionalityInfo[]>(); // functionalityId → wired after it
  for (const fn of functionalities) {
    for (const edge of store.edgesOf(fn.id)) {
      if (edge.kind === "calls" && edge.from === fn.id) {
        const endpoint = store.node(edge.to);
        if (endpoint === undefined) continue;
        pushTo(calledOf, fn.id, { id: endpoint.id, method: String(endpoint.attrs.method), path: endpointPath(endpoint) });
        pushTo(callersOf, endpoint.id, infoOf(fn));
      } else if (edge.kind === "wires") {
        const outgoing = edge.from === fn.id;
        const other = store.node(outgoing ? edge.to : edge.from);
        if (other !== undefined) pushTo(outgoing ? nextOf : prevOf, fn.id, infoOf(other));
      }
    }
  }

  const collected = new Map<string, Tip[]>(); // onRef node id → tips as they fire
  for (const node of endpoints) {
    if (node.outOfScope) continue;
    const callers = (callersOf.get(node.id) ?? []).sort(byName);
    const observations = observationsOf.get(node.id) ?? [];
    const subject: TipSubject = {
      kind: "Endpoint",
      node,
      facts: endpointFacts(node.attrs),
      observations,
      params: paramsOf.get(node.id) ?? [],
      cookies: cookiesOf.get(node.id) ?? [],
      functionalities: callers,
      endpoints: [],
      wiring: { prev: [], next: [] },
      capability,
    };
    const observationIds = observations.map((o) => o.storedId);
    for (const rule of TIP_RULES) {
      if (rule.subject === "functionality") continue;
      const fired = rule.when(subject);
      if (fired === undefined) continue;
      // via a functionality: the first caller in name order that is in scope — a tip never lands on an out-of-scope node
      const via = rule.subject === "endpoint-via-functionality" ? callers.find((f) => !store.node(f.id)?.outOfScope) : undefined;
      const onRef = via?.id ?? node.id;
      addTip(collected, tipOf(rule, fired, onRef, isStateChanging(node.attrs.method), store.node(onRef), observationIds));
    }
  }
  for (const node of functionalities) {
    if (node.outOfScope) continue;
    const called = (calledOf.get(node.id) ?? []).sort((a, b) => byString(a.id, b.id));
    const subject: TipSubject = {
      kind: "Functionality",
      node,
      facts: endpointFacts({}),
      observations: [],
      params: [],
      cookies: [],
      functionalities: [],
      endpoints: inScope(called),
      wiring: { prev: inScope((prevOf.get(node.id) ?? []).sort(byName)), next: inScope((nextOf.get(node.id) ?? []).sort(byName)) },
      capability,
    };
    // a fact about the functionality whether or not that endpoint is in scope: it does call a state-changing one
    const stateChanging = called.some((e) => isStateChanging(e.method));
    for (const rule of TIP_RULES) {
      if (rule.subject !== "functionality") continue;
      const fired = rule.when(subject);
      if (fired !== undefined) addTip(collected, tipOf(rule, fired, node.id, stateChanging, node, []));
    }
  }

  for (const list of collected.values()) for (const tip of list) capEvidence(tip);

  const tips = new Map<string, Tip[]>();
  for (const node of [...endpoints, ...functionalities]) {
    const list = collected.get(node.id);
    if (list !== undefined && list.length > 0) tips.set(node.id, sortTips(list));
  }
  return tips;
}
