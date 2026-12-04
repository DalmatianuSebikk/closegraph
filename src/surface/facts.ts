/**
 * Response facts: what may be stored about a response, and how those facts
 * aggregate — per stored observation (ResponseSeen) and per Endpoint node.
 *
 * Secrets rule (design §7.1, hard). Header VALUES are stored only for the
 * allowlisted non-secret names below; any other key in `response.headers`
 * rejects the whole ingest before anything is written (assertHeadersAllowed —
 * a name alone always fits in `headerNames`). Set-Cookie entries keep their
 * attributes only, and a `location` value is cut to origin + path.
 *
 * Unknown is not "no": an observation counts as header-reporting only when it
 * carried `headerNames`; one that merely has a `response` reports nothing.
 */
import { mimeOf, stripToOriginPath } from "./normalize";
import type { Observation, ResponseSeen, SetCookieFacts } from "./types";

export type { ResponseSeen };

/** The non-secret response headers whose values may be stored (design §7.1). */
export const HEADER_VALUE_ALLOWLIST: readonly string[] = [
  "content-type",
  "location",
  "server",
  "x-powered-by",
  "x-aspnet-version",
  "x-aspnetmvc-version",
  "via",
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "access-control-max-age",
  "cache-control",
  "expires",
  "pragma",
  "strict-transport-security",
  "content-security-policy",
  "content-security-policy-report-only",
  "x-frame-options",
  "x-content-type-options",
  "x-xss-protection",
  "referrer-policy",
  "permissions-policy",
  "cross-origin-opener-policy",
  "cross-origin-resource-policy",
  "cross-origin-embedder-policy",
  "x-permitted-cross-domain-policies",
];

const ALLOWED = new Set<string>(HEADER_VALUE_ALLOWLIST);
/** Values remembered per header, in first-seen order. */
const HEADER_VALUES_CAP = 3;

/** Header names are matched trimmed and case-insensitively. */
function headerName(name: string): string {
  return name.trim().toLowerCase();
}

/** Sorted unique union of the given lists. */
function sortedUnique(...lists: readonly (readonly string[])[]): string[] {
  const all = new Set<string>();
  for (const list of lists) for (const item of list) all.add(item);
  return [...all].sort();
}

/** A plain object; anything else (missing, array, null) reads as empty. */
function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** The same record with its keys in sorted order: a stored record never depends on the order its entries were inserted in. */
function sortedRecord<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? (value as string[]) : [];
}

function countOf(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

/** Only the documented Set-Cookie attributes survive — never a value, never another key. */
function cookieFacts(cookie: SetCookieFacts): SetCookieFacts {
  const { name, httponly, secure, samesite, domain, path } = cookie;
  return {
    name,
    ...(httponly === undefined ? {} : { httponly }),
    ...(secure === undefined ? {} : { secure }),
    ...(samesite === undefined ? {} : { samesite }),
    ...(domain === undefined ? {} : { domain }),
    ...(path === undefined ? {} : { path }),
  };
}

/**
 * The ingest gate for header values: every key of every `response.headers` must
 * be allowlisted, else the whole call is rejected, naming the offending keys as
 * the caller wrote them (once each, in that order). `headers` without
 * `headerNames` is rejected too.
 */
export function assertHeadersAllowed(observations: readonly Observation[]): void {
  for (const obs of observations) {
    const response = obs.response;
    if (response === undefined || response.headers === undefined) continue;
    if (response.headerNames === undefined) {
      throw new Error(`response.headers requires response.headerNames (observation ${obs.id})`);
    }
    // lowercased identity -> the caller's first spelling of that name
    const offending = new Map<string, string>();
    for (const key of Object.keys(response.headers)) {
      const name = headerName(key);
      if (!ALLOWED.has(name) && !offending.has(name)) offending.set(name, key);
    }
    if (offending.size > 0) {
      throw new Error(
        `response header values are never stored — remove these keys (send their names in headerNames instead): ${[...offending.values()].join(", ")}`,
      );
    }
  }
}

export interface SanitizedResponse {
  readonly status: number;
  /** MIME only. */
  readonly contentType?: string;
  /** undefined when the caller did not report header names — "unknown", not "none". */
  readonly headerNames?: string[];
  /** Allowlisted names only, lowercased. */
  readonly headers: Record<string, string>;
  readonly setCookies: SetCookieFacts[];
  readonly reflected: { readonly body: string[]; readonly location: string[] };
}

/** The storable view of one response: allowlisted header values only (location cut
 *  to origin + path), cookie attributes only, MIME only, header names lowercased. */
export function sanitizeResponse(response: NonNullable<Observation["response"]>): SanitizedResponse {
  const headers: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(response.headers ?? {})) {
    const name = headerName(rawName);
    if (ALLOWED.has(name)) headers[name] = name === "location" ? stripToOriginPath(rawValue.trim()) : rawValue.trim();
  }
  const contentType = mimeOf(response.contentType);
  return {
    status: response.status,
    ...(contentType !== undefined ? { contentType } : {}),
    ...(response.headerNames === undefined ? {} : { headerNames: sortedUnique(response.headerNames.map(headerName)) }),
    headers,
    setCookies: (response.setCookies ?? []).map(cookieFacts),
    reflected: { body: [...(response.reflected?.body ?? [])], location: [...(response.reflected?.location ?? [])] },
  };
}

export function emptyResponseSeen(): ResponseSeen {
  return {
    contentTypes: [],
    headerNames: [],
    headerValues: {},
    setCookies: [],
    reflectedBody: [],
    reflectedLocation: [],
    headerReportingCount: 0,
  };
}

/** The facts of one sanitized response, as a stored observation keeps them. */
export function responseSeenOf(resp: SanitizedResponse | undefined): ResponseSeen {
  if (resp === undefined) return emptyResponseSeen();
  return {
    contentTypes: resp.contentType !== undefined ? [resp.contentType] : [],
    headerNames: sortedUnique(resp.headerNames ?? []),
    headerValues: Object.fromEntries(Object.entries(resp.headers).map(([name, value]): [string, string[]] => [name, [value]])),
    setCookies: resp.setCookies.map(cookieFacts),
    reflectedBody: sortedUnique(resp.reflected.body),
    reflectedLocation: sortedUnique(resp.reflected.location),
    headerReportingCount: resp.headerNames !== undefined ? 1 : 0,
  };
}

/** Per header, the values of both lists in first-seen order, capped; keys sorted. */
function mergeHeaderValues(
  a: Record<string, string[]>,
  b: Record<string, string[]>,
): Record<string, string[]> {
  const merged = new Map<string, string[]>();
  for (const [name, values] of [...Object.entries(a), ...Object.entries(b)]) {
    merged.set(name, [...new Set([...(merged.get(name) ?? []), ...values])].slice(0, HEADER_VALUES_CAP));
  }
  return sortedRecord(Object.fromEntries(merged));
}

/** By cookie name, sorted — the merged list does not depend on which observation came first. Where both lists carry a name, the later list's facts win. */
function mergeSetCookies(a: readonly SetCookieFacts[], b: readonly SetCookieFacts[]): SetCookieFacts[] {
  const byName = new Map<string, SetCookieFacts>();
  for (const cookie of a) byName.set(cookie.name, cookie);
  for (const cookie of b) byName.set(cookie.name, cookie);
  return [...byName.values()].sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
}

/** Facts of a merged observation: the union of everything seen, counting every
 *  merged observation once. */
export function mergeResponseSeen(a: ResponseSeen, b: ResponseSeen): ResponseSeen {
  return {
    contentTypes: sortedUnique(a.contentTypes, b.contentTypes),
    headerNames: sortedUnique(a.headerNames, b.headerNames),
    headerValues: mergeHeaderValues(a.headerValues, b.headerValues),
    setCookies: mergeSetCookies(a.setCookies, b.setCookies),
    reflectedBody: sortedUnique(a.reflectedBody, b.reflectedBody),
    reflectedLocation: sortedUnique(a.reflectedLocation, b.reflectedLocation),
    headerReportingCount: a.headerReportingCount + b.headerReportingCount,
  };
}

export interface EndpointFacts {
  readonly contentTypes: string[];
  readonly requestContentTypes: string[];
  readonly headerNames: string[];
  /** Observations that reported `headerNames` — the denominator of headerPresence. */
  readonly headerReportingCount: number;
  /** How many header-reporting observations carried each header name. */
  readonly headerPresence: Record<string, number>;
  readonly headerValues: Record<string, string[]>;
  readonly setCookieFlags: Record<string, { httponly: boolean; secure: boolean; samesite?: string }>;
  readonly reflectedBody: string[];
  readonly reflectedLocation: string[];
  /** Responses with a 5xx status. */
  readonly serverErrorCount: number;
}

type SetCookieFlags = EndpointFacts["setCookieFlags"][string];

/** The response facts recorded on an Endpoint node's attrs, with empty defaults for
 *  every key the node does not carry — a node stored before the facts existed
 *  reads as "never reported". */
export function endpointFacts(attrs: Record<string, unknown>): EndpointFacts {
  return {
    contentTypes: stringList(attrs.contentTypeSeen),
    requestContentTypes: stringList(attrs.requestContentTypeSeen),
    headerNames: stringList(attrs.headerNamesSeen),
    headerReportingCount: countOf(attrs.headerReportingCount),
    headerPresence: recordOf(attrs.headerPresence) as Record<string, number>,
    headerValues: recordOf(attrs.headerValuesSeen) as Record<string, string[]>,
    setCookieFlags: recordOf(attrs.setCookieFlags) as Record<string, SetCookieFlags>,
    reflectedBody: stringList(attrs.reflectedBody),
    reflectedLocation: stringList(attrs.reflectedLocation),
    serverErrorCount: countOf(attrs.serverErrorCount),
  };
}

/**
 * The attrs one observation hands to upsertNode for its Endpoint: the array
 * attrs carry THIS observation's values (the store unions them with the node's);
 * the counts and records carry existing + this observation (the store overwrites).
 * `existing` is the node's attrs, `{}` when the node is new.
 */
export function endpointFactsAttrs(
  existing: Record<string, unknown>,
  resp: SanitizedResponse | undefined,
  requestContentType: string | undefined,
): Record<string, unknown> {
  const facts = endpointFacts(existing);
  const seen = responseSeenOf(resp);
  const requestMime = mimeOf(requestContentType);
  const headerPresence = { ...facts.headerPresence };
  for (const name of seen.headerNames) headerPresence[name] = (headerPresence[name] ?? 0) + 1;
  const setCookieFlags: Record<string, SetCookieFlags> = { ...facts.setCookieFlags };
  for (const cookie of seen.setCookies) {
    const flags: SetCookieFlags = { httponly: cookie.httponly === true, secure: cookie.secure === true };
    if (cookie.samesite !== undefined) flags.samesite = cookie.samesite;
    setCookieFlags[cookie.name] = flags;
  }
  const serverError = resp !== undefined && resp.status >= 500 && resp.status < 600;
  // the two records are rebuilt in sorted key order: an older node's insertion order is not carried forward
  return {
    contentTypeSeen: seen.contentTypes,
    requestContentTypeSeen: requestMime !== undefined ? [requestMime] : [],
    headerNamesSeen: seen.headerNames,
    headerReportingCount: facts.headerReportingCount + seen.headerReportingCount,
    headerPresence: sortedRecord(headerPresence),
    headerValuesSeen: mergeHeaderValues(facts.headerValues, seen.headerValues),
    setCookieFlags: sortedRecord(setCookieFlags),
    reflectedBody: seen.reflectedBody,
    reflectedLocation: seen.reflectedLocation,
    serverErrorCount: facts.serverErrorCount + (serverError ? 1 : 0),
  };
}
