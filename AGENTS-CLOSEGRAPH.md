# AGENTS-CLOSEGRAPH.md — steering for coding agents

When the closegraph plugin is installed in an OpenCode session, the `closegraph_*`
tools answer structural questions deterministically (parsed with ts-morph's type
checker, not guessed). Copy the block below into the repo's `AGENTS.md` so agents
prefer the graph over grep and whole-file reads.

---

## closegraph plugin — query the code graph before grepping or reading files

This repo's OpenCode session has the `closegraph_*` tools over a code graph
(files, functions, classes, call edges). Use them instead of grep or reading
whole files to understand structure or impact.

| Tool | Use it for |
|---|---|
| `closegraph_report` | Orientation: file/function/class/edge counts, call-resolution rate, top fan-in hubs with risk buckets, entry points. Call it first in a fresh session. |
| `closegraph_query` | Facts for 1–10 symbols per call: kind, file, signature, exported flag, direct callers and callees. Batch the refs you care about. |
| `closegraph_blast_radius` | Impact: everything that can break when a symbol changes — transitive callers (`direction callers`, default), depth-bounded callees (`callees`), or both. |
| `closegraph_subgraph` | The bounded ego graph around 1–5 seeds: nodes grouped by file, edge list, `depth` and `limit` caps. |
| `closegraph_surface_ingest` | Black-box surface: store RAW observations for one target — exactly as observed, tagged `source` and `as: { role }`: method, url, params, cookies, status, content types, response header names (allowlisted values in `headers`), Set-Cookie attributes, reflected params. Takes `roles`, `scope` and four kinds of claims — functionalities, wiring, access, verdicts — citing observation ids from this call or stored ones. |
| `closegraph_surface_query` | One surface node by ref: functionality `page-url :: name`, page url, endpoint `METHOD /path`, or bare path (disambiguates). Facts: provenance, params, cookies, auth evidence, calling functionalities; an endpoint's roles line; a functionality's role matrix and intended-for line; a tips block for both. |
| `closegraph_surface_report` | Surface orientation: every target with counts, or one target's scope, freshness, counts by kind and method, auth-gated endpoints, roles, leads in tip order, tested counts, never-exercised endpoints, out-of-scope discoveries, unmapped endpoints. |

**Ref format:** `src/lib/util.ts#formatName` (qualifiedName). Bare symbol names
(`formatName`, `Calculator.add`) and file paths (`src/lib/util.ts`) also resolve —
in that order. Any ref-taking tool accepts any of the three; `closegraph_report`
takes no input at all.

**Query before grep:** before grepping, tracing call sites, or opening a file to
understand who calls what, call the matching `closegraph_*` tool. Fall back to
grep only when the graph says `not found` or a result needs line-level context
the graph does not carry.

**Freshness:** the graph is built once per project and reused across calls. If an
output carries a freshness note (`graph freshness unknown (no git HEAD)`), numbers
may lag recent edits — re-verify critical facts by reading the named file. Long
lists are capped on purpose (`… +N more`): narrow the query, or raise `limit`
(max 200) on `closegraph_blast_radius` / `closegraph_subgraph`.

## Black-box surface workflow (web targets)

The `closegraph_surface_*` tools map a running target's attack surface from raw
observations — no fetching by the plugin, the agent collects. Four steps:

1. **Collect** — puppeteer: open the scope URLs, click through the target's
   functionalities (login, add-to-cart, settings…), note every XHR/fetch it
   fires. Or burp: `get_proxy_http_history` / `get_proxy_websocket_history` /
   `get_organizer_items`. For each observation record: method, url (origin +
   path — closegraph drops query strings and fragments when it stores them),
   the request's content type, params (names, with location), cookie names,
   the role the request was sent as, the response status and content type,
   every response header name (and the values of the allowlisted ones),
   Set-Cookie attributes (flags, never the value), the names of params whose
   value reappeared in the body or a redirect (`reflected`), and the page url
   you were on for document-driven requests.
2. **Ingest** — `closegraph_surface_ingest` with the RAW observations, each
   tagged `source` (`puppeteer`, `burp-proxy`, `burp-request`, `openapi`,
   `manual`) and `as: { role }`. State the analyst's roles in `roles`. Then
   attach semantics as claims, each citing observation ids from this call or
   stored ones: functionalities (`name`, `pageUrl`, `description`, `evidence`),
   wiring (`from`/`to` functionality names, `description`, `evidence`), access
   — which roles a functionality is intended for (`name`, `pageUrl`, `roles`,
   `because`, `provenance`, `evidence`) — and verdicts on a lead (`ref`,
   `ruleId`, `outcome`, `note`, `evidence`). `scope` (url-prefix rules)
   REPLACES the target's scope and is echoed back — set it from the user's
   words only. A call the plugin rejects stores nothing: the target keeps the
   state it had. A claim it cannot apply is rejected on its own and listed
   under `rejected claims:` in the summary; the rest of the call is stored.
3. **Orient** — `closegraph_surface_report` (no target lists all targets; with
   target: scope, freshness, method mix, auth-gated endpoints, out-of-scope
   discoveries, unmapped endpoints). Drill with `closegraph_surface_query`. An
   index that cannot be read is reported as unreadable — never as "no targets".
4. **Verify** — test one lead at a time, and only one the analyst picked: in
   the TUI, `t` hands it over as a prompt. The prompt carries the rules: stay
   in scope (with no scope rules recorded, confirm the scope with the analyst
   first), read-only unless told otherwise, stop and ask before anything
   state-changing, never touch an out-of-scope node, SSRF and race techniques
   need an explicit go-ahead, nothing destructive. burp `send_http1_request` /
   `send_http2_request` to confirm a hypothesis about an endpoint; hand
   interesting requests to the user via `create_repeater_tab` /
   `send_to_intruder`. Scope is the user's — never widen it silently;
   out-of-scope discoveries stay flagged, not merged. When done, close the
   loop: ingest the raw observations with `closegraph_surface_ingest`, tagging
   each with `as: { role }`, and post a verdict on the lead's subject for its
   rule, citing their ids ("After a test, close the loop" below).

Observations are the ground truth: record what you saw, not what you assume.
Ids are stable across sessions (stored, deduped by signature — method, path,
params, status, role, scheme and request content type, so `http://x/a` and
`https://x/a`, or a JSON and an XML body on one route, are two observations) —
later claims may cite earlier evidence.

## Surface rules (roles, tips, testing)

The surface tools map what a site does and who can do it; they never send a
request. Their **tips** are leads to verify, never confirmed bugs, and none for
an out-of-scope node. Tips are computed on every read from the stored
observations and claims, and are never stored themselves — a per-store
in-memory cache is all that holds them. A **role gap** is a role that reached
an endpoint although the functionality is not intended for it — unless ranks
excuse it: a role ranked at or above the lowest-ranked intended role is
allowed, and no gap is reported for it. Markers: `!!!` an open role gap or a
confirmed verdict · `!!` evidence-backed · `!` name-only. Rules for the agent
that feeds them:

- **Tag every observation with `as: { role }`** — `anonymous` for traffic with
  no credentials. One tag per role, never per account (`editor`, not
  `editor-bob`). A role no declaration names is created as agent-created; at
  most 20 roles per target, and a 21st rejects the whole call before anything
  is stored.
- **Urls are stored as origin + path.** Query strings and fragments are dropped
  when an observation's url, a page url or a `location` value is stored; send
  params in `params`, never in the url. A scope rule containing `?` or `#` — or
  credentials (`https://user:pass@host/`, which would be stored and echoed
  whole) — is rejected. A rule already stored with `?` or `#` matches
  nothing, since stored urls have neither: the report and the ingest summary
  flag it on their `scope:` lines — replace it. A request's `contentType` is
  stored as its MIME type alone; parameters are dropped.
- **Response headers: names and allowed values only.** Send every header name
  in `response.headerNames`. `response.headers` carries values for a fixed
  allowlist of 27 names — anything else rejects the whole call, as does
  `headers` without `headerNames`: `content-type`, `location`, `server`,
  `x-powered-by`, `x-aspnet-version`, `x-aspnetmvc-version`, `via`,
  `access-control-allow-origin`, `access-control-allow-credentials`,
  `access-control-allow-methods`, `access-control-allow-headers`,
  `access-control-max-age`, `cache-control`, `expires`, `pragma`,
  `strict-transport-security`, `content-security-policy`,
  `content-security-policy-report-only`, `x-frame-options`,
  `x-content-type-options`, `x-xss-protection`, `referrer-policy`,
  `permissions-policy`, `cross-origin-opener-policy`,
  `cross-origin-resource-policy`, `cross-origin-embedder-policy`,
  `x-permitted-cross-domain-policies`. Never send a cookie value, a token, or
  the value of any other header.
- **Only the documented observation fields are kept** — closegraph stores what
  the tool's schema names and nothing else; a field it does not name is
  dropped, not stored. Send only those.
- **Declare the roles the analyst gave** in `roles` (`origin: "given"`, with
  `rank` for a privilege order). Create accounts only where the site has
  public sign-up, say what you created, never pay, and never invent a rank — a
  `rank` on any other role, or one that is not a finite number, rejects the
  whole call. The ingest summary lists new roles by origin
  (`agent-created:` / `given:`).
- **Replay read-only requests freely** (GET/HEAD/OPTIONS) under every role;
  list state-changing ones and wait for a go-ahead.
- **Access claims are guesses unless relayed**: an access claim
  (`claims.access`) says which roles a functionality is intended for — post
  `provenance: "declared"` only for what the analyst said. An agent's guess
  never overwrites a declaration. The claim's name resolves within its
  `pageUrl` when it sends one — the same functionality name on two pages is
  two functionalities; without a `pageUrl` the name must be unique, or the
  claim is rejected as ambiguous.
- **A tip is tested only when the analyst picks it.** The prompt tells you the
  rules: stay in scope (with no scope rules recorded, confirm the scope with
  the analyst first), read-only unless told otherwise, stop and ask before
  anything state-changing, never touch an out-of-scope node, SSRF and race
  techniques need an explicit go-ahead, nothing destructive. It also names
  what it is testing: the lead's subject (`Subject:`), its rule (`Rule:`),
  what to try (`Try:`), the CWE when the rule has one, and the scope rules —
  flagging any that match nothing.
- **After a test, close the loop**: ingest the raw observations (tagged with
  `as`) and post a verdict in `claims.verdicts` — `{ ref, ruleId, outcome,
  note?, evidence }` with the outcome `confirmed`, `not-exploitable` or
  `inconclusive`; it is stored per subject and rule, the latest verdict
  winning. The `ref` is the lead's **subject** — the one the prompt names as
  `Subject:`, printed on the lead line (`METHOD /path` for an endpoint,
  `<page-url> :: <name>` for a functionality; a rolled-up line names it with
  `[on <ref>]`). The `ruleId` is the tip's rule id: the one the query tool
  prints at the end of the tip line (`[rule: xss-reflected-html]`), the rule
  named in parentheses at the end of the lead line in
  `closegraph_surface_report`
  (`GET /search — try XSS (xss-reflected-html)`); the prompt names it too, on
  its `Rule:` line. A verdict under any other id is stored all the same — the
  analyst's record — but sits on no tip and ticks nothing; the ingest summary
  names each one with the tips on its subject. A verdict without a `ref` or a
  `ruleId` rejects the whole
  call; one whose `ref` resolves to nothing, or to several nodes, is rejected
  on its own (`unknown ref` / `ambiguous ref` under `rejected claims:`). Its
  `evidence` cites the observation ids of the same call or the stored ids of
  earlier ingests (`batch:<n>/<id>`). What a verdict does to
  the lead: `not-exploitable` takes it out of the leads; `confirmed` keeps it
  listed, first, and the TUI's `t` never offers it for testing again — it
  only says the lead was tested; `inconclusive` leaves it open, and the next
  prompt for it carries that verdict (`Tested before:`).
- **Surface snapshots are format v2**; an older one is converted in memory
  when it is read and saved as v2 at the next save. A target whose snapshot
  was written by a newer closegraph opens read-only: the surface tools and
  `/surface` show the notice `snapshot written by a newer closegraph —
  upgrade` and no data, and ingest refuses rather than replace the snapshot —
  upgrade, do not re-ingest.

## CLI: export a committable graph.json + post-commit freshness

The repo-root CLI works without OpenCode:

```sh
bun run src/cli.ts <repo> --export graph.json   # snapshot JSON, every edge tagged
                                               # provenance: resolved|unresolved|external
bun run src/cli.ts <repo> hook install          # post-commit hook re-indexes and refreshes
bun run src/cli.ts <repo> hook uninstall        # removes only closegraph's own hook
```

`graph.json` uses the same snapshot format the plugin restores, so it round-trips
through the CLI: `bun run src/cli.ts <repo> --snapshot graph.json` reuses it
instead of re-indexing. A stale graph.json is re-indexed and rewritten in place —
expect and commit the diff, or keep graph.json uncommitted. The CLI is
graph.json's consumer — the plugin's own tools read their cached snapshot from
plugin storage, never from repo files. `hook install` refuses to overwrite an
existing post-commit hook; when the target repo does not already ignore
`closegraph.snapshot.json`, install adds it to `.git/info/exclude` itself (local
only — the worktree stays clean) and says so, warning instead when that is not
possible. The hook refreshes the snapshot in the background right after every
commit (the first index of a large repo takes seconds — it never blocks the
commit itself), keeping staleness detectable on the next CLI run.

