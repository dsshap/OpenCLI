# Claude web API contract (Phase 1.1–1.4)

**Status:** fixture-backed working contract with the Phase 1.2 collector and
Phase 1.3 commands implemented; Phase 1.4 fixture-backed coverage and docs are
complete, including synthetic live-shape list/transcript fixtures, an empty
live-shape transcript fixture, and alias/content compatibility. No live
authenticated read-only verification has been performed yet (no live account
in this environment). Every shape statement
below is labeled **observed** (repository code / design doc),
**live-shape-reported** (synthetic fixture compatibility for reported live
payloads, not a live capture), or **unverified-live**.

Related fixtures live in `clis/claude/__fixtures__/` (see
`clis/claude/__fixtures__/README.md` for provenance and the synthetic ID
scheme).

## Sources of truth

- **Observed — repository/design doc**
  - Same-origin authenticated browser requests on `https://claude.ai`.
  - `/api/account` and `/api/organizations` probes, identity fallbacks, and
    active-organization selection in `clis/claude/auth.js`.
  - Endpoint list in the design doc: `/api/account`, `/api/organizations`,
    `/api/organizations/{org_id}/chat_conversations`,
    `/api/organizations/{org_id}/chat_conversations/{uuid}`.
  - `page.fetchJson` behavior (`src/browser/base-page.ts`): `credentials:
    'include'`, `Accept: application/json`; non-2xx throws `FETCH_ERROR` with
    the HTTP status and a 300-char whitespace-collapsed `Response preview:
    <...>` hint; non-JSON 2xx throws `Expected JSON from <url>
    (<content-type>)` with the same preview hint; empty 2xx returns `null`;
    transport failure throws `FETCH_ERROR` with `Browser fetch failed for
    <url>: <reason>`. It exposes **no response headers** on error (status and
    preview only).
  - Repo HTML-wall helpers (`parseJsonOrThrowLoginWall` /
    `BROWSER_JSON_SNIFF_FN` in `src/utils.ts`) define the HTML marker rule
    (`/^<(?:!doctype|html|head|body|title)(?:[\s>/]|$)/i` after `trimStart()`)
    and the `LoginWallError.bodyPreview` derivation
    (`trimStart().slice(0, 100)` of the raw body; `src/errors.ts:182-184`).
  - Typed OpenCLI errors available in `src/errors.ts` (`AuthRequiredError`,
    `LoginWallError`, `EmptyResultError`, `CommandExecutionError`, etc.); there
    is **no** rate-limit error class. `AuthRequiredError(domain, message?,
    hint?)` has a generic default hint, so callers must pass an explicit hint.
- **Observed — claude-explorer conventions**
  - Same-origin web JSON surface conventions for Claude; `/api/organizations`
    returns a bare array, and account identity comes from `/api/account`.
- **Unverified-live**
  - Conversation-list pagination parameter names, response envelope, ordering
    guarantee, and item field names/types.
  - Transcript message-tree field details (block types, attachment shapes,
    model field, `index` semantics); live-shape root-parent omission is
    fixture-backed, with explicit sentinel/multiple-root edge cases pending
    live confirmation.
  - Error response bodies, HTML challenge status/content type, and retry
    headers.

## Endpoints

The browser tab must be on `https://claude.ai` before relative requests (as in
`verifyClaudeIdentity`); all requests are same-origin with cookies included and
without exporting `sessionKey`.

### `GET /api/account` — observed, shape partly unverified-live

- Returns a JSON object. Required identity field: `uuid`; fallbacks
  `user_id`, then `user.uuid` (observed in `auth.js`).
- Fixture extras such as `full_name`, `email_address`, `created_at` are
  synthetic and must be ignored/preserved, not required.
- Dedicated fixtures cover the primary ID (`account.json`), missing ID
  (`account-missing-id.json`), `user_id` fallback
  (`account-user-id-fallback.json`), and nested `user.uuid` fallback
  (`account-user-nested-fallback.json`).

### `GET /api/organizations` — observed

- Returns a **non-empty JSON array** (observed probe behavior). Assumed
  organization fields are `uuid`, `name`, and unknown extras; validation that
  the selected organization carries a valid `uuid` and a `name` for display is
  a 1.2 implementation requirement (see 1.2 section).
- Empty array, non-array, 401/403 → auth required (observed). Fixtures:
  `organizations.json`, `organizations-empty.json`, `organizations-non-array.json`.
- Active-org selection: match the `lastActiveOrg` cookie value against
  `org.uuid`; otherwise take `d[0]` (observed).
- Fixture-only extras `capabilities`, `membership_role` are **unverified-live**.

### `GET /api/organizations/{org_id}/chat_conversations?limit=&offset=` — unverified-live shape, live-shape-reported aliases

- Working assumption: query parameters `limit` and `offset`; response is a
  **bare JSON array** of conversation summary items; provider order is assumed
  newest-`updated_at` first. The collector must not re-sort.
- Reported live-shape items use `is_starred` / `is_temporary` booleans and may
  carry nested `project: { uuid, ... }` (or `project: null`) instead of
  top-level `project_uuid`, `starred`, `temporary`; `settings`, `summary`,
  `platform`, `current_leaf_message_uuid`, and other unknown fields are extras.
  Synthetic fixture: `conversations-live-shape-page.json`.
- Canonical item fields: `uuid`, `name`, `created_at`, `updated_at`,
  `project_uuid` (nullable), `starred`, `temporary`; unknown extras preserved.
- **1.2 decision implemented:** validate the payload as a bare array; non-array
  payloads (including null/object envelopes) are malformed and fail explicitly.
  Envelope vs bare array remains a live-probe item, not a guessed fallback.
- Fixture-only unknown extras: `is_archived`, `platform`.
- No pagination cursor/`has_more` field is assumed; see pagination rules below.

### `GET /api/organizations/{org_id}/chat_conversations/{uuid}` — unverified-live shape, live-shape-reported message variants, observed endpoint

- Returns the complete conversation tree: conversation metadata plus
  `chat_messages[]`.
- Assumed conversation fields: `uuid`, `name`, `created_at`, `updated_at`,
  `current_leaf_message_uuid`, `chat_messages[]`, plus `model`, `project_uuid`,
  `is_starred`/`is_temporary` aliases and nested `project.uuid`, `starred`,
  `temporary`. Shape and field validation rules are listed under
  "1.2 implementation decisions".
- Reported live-shape messages may omit `content` (or send `content: null`)
  and carry string `text` directly; they may also include `truncated`,
  `stop_reason`, and `sync_sources`, which stay in message `extras`, and may
  omit `model`. Reported live-shape root messages may also omit
  `parent_message_uuid` rather than sending the explicit root sentinel.
  Synthetic fixture: `transcript-live-shape.json` (shares conversation UUID
  `c…0010` and nested project UUID `d…0010` with a live-shape list item; its
  root `e…0011` omits `parent_message_uuid`).
- Assumed message fields: `uuid`, `parent_message_uuid` (optional/nullable on
  the root), `content[]` (optional/nullable, array when present), `text`,
  `sender` (`human`/`assistant`), `index` (assumed 0-based and consistent with
  array order), `created_at`, `updated_at`, plus optional `attachments[]` /
  `files[]`.
- Observed live-shape empty conversations are valid 200 payloads with
  `chat_messages: []` and conversation metadata, with no
  `current_leaf_message_uuid` key (or an explicit `null` leaf). Synthetic
  fixture: `transcript-empty.json` (`c…0012`, no leaf key). Empty conversations
  are structurally valid; a non-null `current_leaf_message_uuid` with zero
  messages is malformed (`Empty conversations must not set
  current_leaf_message_uuid`).
- Assumed content block types: `text`, `tool_use`, `tool_result`, optional
  `thinking`. Unknown block types must be preserved, not dropped.
- Root-parent normalization (fixture-backed live-shape behavior): absent,
  `undefined`, or `null` `parent_message_uuid` maps to the root sentinel
  `00000000-0000-4000-8000-000000000000` for normalized `parent_id`. Any
  present non-null value must be a valid UUID (trimmed/lowercased); empty
  string, whitespace-only string, malformed UUID, and non-string values are
  malformed. Explicit sentinel values remain accepted (`transcript-tree.json`
  keeps that coverage). Raw snapshots preserve omission/null/undefined verbatim;
  normalization never synthesizes or mutates `parent_message_uuid` in raw.
- `current_leaf_message_uuid` marks the active leaf. Inactive/abandoned branches
  (e.g. fixture `e…0004`) must survive normalization.

## Required identity fields and account safety

- Account ID: `/api/account` `uuid` (fallbacks `user_id`, `user.uuid`);
  missing ID is an error, not an empty identity.
- Organization ID: the observed `auth.js` probe treats empty or non-array
  `/api/organizations` responses as auth failure; the 1.2 module preserves that
  mapping and validates the selected organization's `uuid`/`name`.
- Active organization: `lastActiveOrg` cookie match, else first organization.
- **Fail closed:** collectors compare the observed provider account ID against
  the configured expected account. On mismatch, stop before any database
  mutation and report an account-mismatch error; never merge accounts.
- Fixtures use synthetic identity values only (`user@example.invalid`).

### Cookie / active-organization notes

- `clis/claude/__fixtures__/cookies.json` contains only the synthetic
  non-HttpOnly `lastActiveOrg` cookie whose value is the **second** organization
  UUID (`bbbbbbbb-0000-4000-8000-000000000002`, Team Workspace). The cookie-match
  path therefore selects Team Workspace, distinguishing it from the `d[0]`
  fallback (Personal, `…0001`).
- If the cookie is absent or mismatches every organization, selection falls
  back to `d[0]` (Personal).
- The Claude session cookie is deliberately absent from all fixtures; tests
  that need a session cookie synthesize a placeholder inline. Never commit real
  cookies or credentials.
- `auth.js` reads `document.cookie` for `lastActiveOrg`, while
  `hasClaudeSessionCookie` uses `page.getCookies`. Phase 1.2 reads the same
  `lastActiveOrg` cookie via `page.getCookies({ url: 'https://claude.ai' })`
  and falls back to the first organization when the cookie is absent,
  mismatched, or the `page.getCookies` call fails with an **untyped** error.
  Typed browser/daemon `CliError`s (`BrowserConnectError`, `SessionBusyError`,
  `TimeoutError`, etc.) from `page.getCookies` propagate unchanged, consistent
  with the other browser calls. `BrowserCookie` has shape `name`, `value`,
  `domain`, optional `path`, `secure`, `httpOnly`, `expirationDate`.

## Message-tree and unknown-field preservation

- Preserve every message UUID, `parent_message_uuid`, branch relationship,
  `current_leaf_message_uuid`, content blocks (including unknown types),
  tool calls/results, attachments/files metadata, model, and timestamps.
- `content[]` is the canonical structured source. Normalized display text is
  the concatenation of `text`-type blocks in array order (fixture-consistent).
- Fall back to provider `text` only when `content[]` is missing/not an array,
  or when `content[]` yields no text and provider `text` is a non-empty string.
  The tool_result-only message `m3` yields `null`/empty (`text: ""`).
- Raw provider payloads (including provider `text` and original blocks) are
  returned untouched only by the raw passthrough helpers (`listConversationsRaw`,
  `fetchConversationTranscriptRaw`). Normalized output derives `text` per the
  documented precedence and keeps unknown fields/unknown block keys in
  `extras`, while known fields are normalized/validated and not duplicated in
  `extras`. Live verification must confirm whether provider `text` always
  mirrors the text-block concatenation.
- Preserve unknown provider fields at conversation, message, and content-block
  levels through an `extras`/raw-payload path. Fixture targets:
  conversation `platform_metadata`, list-item `is_archived`/`platform`,
  message `x_client_version`/`x_provider_flag`, and content block
  `synthetic_extension`. Unknown fields are preserved verbatim (including
  `false`/`null` values) in an always-present `extras` key (`object|null`) on
  normalized summary rows, transcript metadata, messages, and blocks.
- Raw passthrough helpers (`fetchClaudeAccountRaw`,
  `fetchClaudeOrganizationsRaw`, `listConversationsRaw`,
  `fetchConversationTranscriptRaw`) return untouched provider JSON; normalized
  returns do not duplicate the full raw payload.
- List-item `platform: "web"` and conversation-level
  `platform_metadata: { source: "synthetic" }` are unrelated provider extras.
  Preserve both in extras/raw; do not promote either to a normalized required
  field, do not use them for identity, and 1.2/2.2 must not collide them.
- Listing UUID `c0000000-0000-4000-8000-000000000002` must round-trip into the
  transcript for the same UUID.
- Do not reconstruct transcripts from DOM and do not drop inactive branches.

## Pagination and ordering assumptions

- Offset paging (`limit` + `offset`) over a bare array; the exact parameter
  names are unverified-live. Implementation assumes `CONVERSATION_PAGE_SIZE =
  50` and caps enumeration at `MAX_CONVERSATION_PAGES = 1000`.
- Empty page (`[]`) terminates pagination and is a valid response, not a
  malformed payload. An empty account/list returns `[]` from the module (1.3
  command layer raises `EmptyResultError` where appropriate).
- Guard against repeated pages, duplicate conversation UUIDs, and
  non-advancing offsets; fail malformed/ambiguous pagination rather than
  returning a partial list.
- Stop immediately once `--limit` is satisfied (`0` = unbounded).
- 1.2 decision: `--limit 0` means **unbounded** (the Grok API-command
  convention, not a Claude API fact; see `clis/grok/conversations.js` arg help
  '0 lists all' and `normalizeLimit`). Record the chosen rule in command docs
  when commands land.
- Treat provider array order as authoritative; never re-sort.
- Never infer deletion from partial pages, failed requests, or limited runs;
  deletion requires a successful complete reconciliation.

## 1.2 implementation decisions (implemented; shapes remain unverified-live)

Implementation lives in `clis/claude/history-api.js`.

- Transport is an in-module in-page fetch (`claudeFetchInPage`) returning raw
  body preview, status, content-type, and a lowercased header map; this gives
  exact `bodyPreview` and headers (including `Retry-After`) that
  `page.fetchJson` cannot expose.
- In-page request abort/timeout (`AbortError` or an aborted signal) maps to
  `TimeoutError` (default 30s, rounded to seconds) rather than
  `CommandExecutionError`.
- Typed browser/daemon `CliError`s (`BrowserConnectError`, `SessionBusyError`,
  `TimeoutError`, etc., including duck-typed `code`+`exitCode` copies)
  propagate unchanged; untyped browser/daemon errors are wrapped in
  `CommandExecutionError` with the original error attached as `cause`.
- Empty or whitespace-only 2xx response bodies are classified as empty and
  fail as malformed payloads (not parse errors and not empty results).
- Conversation list payloads must be arrays; non-array payloads (including
  null/object envelopes) are malformed `CommandExecutionError`s. No envelope
  guessing.
- Transcript payloads must be objects with `chat_messages` arrays.
- `uuid` must be present and a valid UUID for conversation/message/org IDs
  (normalized lowercase).
- Selected organization must have a valid UUID `uuid` and a `name` string for
  display. Empty array or non-array `/api/organizations` maps to
  `AuthRequiredError` matching the observed `auth.js` probe.
- `name` may be absent/null/empty; omitted/empty `name` normalizes to
  `title: null` (fixture `c…0003` is tolerated, not malformed). Non-string
  non-null `name` is malformed.
- Known-field types are strict rather than coerced: `starred`/`is_starred`,
  `temporary`/`is_temporary`, and `is_error` accept boolean, absent, or `null`
  (absent/`null` normalize to `false`); `thinking.signature` accepts string,
  absent, or `null` (absent/`null` normalize to `null`); other types
  (string/number/object for booleans, non-string for signature) are malformed.
  Raw provider `null` values remain untouched in raw passthrough payloads.
- Live-shape alias precedence: `starred` (when present/non-null) wins over
  `is_starred`; `temporary` wins over `is_temporary`; when the canonical field is
  absent/`null` the alias is used. Every present/non-null value on either alias
  is validated as a boolean, even when the canonical field wins, so
  `starred: true, is_starred: "yes"` is malformed. Absent/null on both aliases
  normalizes to `false`.
- Project resolution: top-level `project_uuid` (when present/non-null) wins
  over nested `project.uuid`; when top-level is absent/`null`, nested
  `project.uuid` is used. `project` may be absent/`null`; a present non-null
  `project` must be an object, and `project.uuid` when present/non-null must be
  a UUID. Nested `project` is validated even when top-level `project_uuid`
  wins; an invalid `project` shape or `project.uuid` is malformed. The whole
  `project` object remains in conversation/message extras verbatim (raw
  untouched); `is_starred`/`is_temporary` are recognized alias keys and are not
  duplicated in extras.
- Live-shape message content: `content` present/non-null must be an array with
  validated blocks as before (unknown block types preserved via `extras`).
  `content` absent or `null` is accepted when message `text` is a string or
  `null`; missing/invalid text types there are malformed (a message with neither
  usable content nor valid text fails). Missing/null `content` normalizes to
  `blocks: []`; the raw payload is untouched. Message `model` remains optional/
  nullable and falls back to the conversation model.
- Optional message/conversation fields tolerate `null` as unset: conversation
  `name`, `model`, and `project_uuid` may be absent or `null` (normalized
  `title`/`model`/`project_uuid` become `null`); message `attachments`/`files`
  may be absent or `null` (normalized `null`, raw preserved); `index` may be
  absent or `null` (treated as unset, raw preserved). Non-array
  attachments/files and non-integer non-null `index` remain malformed.
- `created_at`/`updated_at` are required parseable timestamps on list items,
  transcript metadata, and messages; missing/invalid values are malformed.
- Message UUIDs must be unique. Missing/`undefined`/`null` root parent values
  normalize to the root sentinel as described above; any non-null parent value
  must be a valid UUID, and non-root parent references must resolve to an
  existing message or the root sentinel. Omitted-root mapping counts toward the
  single-root invariant (a missing/null root coexisting with another
  missing/null/sentinel root fails with the existing "exactly one root"
  malformed error). Ancestor chains are validated once with memoization and
  must terminate without cycles. Non-empty trees must have exactly one root
  message; `current_leaf_message_uuid` must identify an existing message with
  no children (a leaf). Empty trees require a null/absent leaf.
- Known content block types (`text`, `thinking`, `tool_use`, `tool_result`) are
  validated by field; unknown block types are accepted verbatim.
- Unknown fields are preserved verbatim (including `false`/`null` values) in an
  always-present `extras` key (`object|null`) on normalized list rows,
  transcript metadata, messages, and blocks.
- Display text precedence: concatenate non-empty `text` blocks from `content[]`
  when `content[]` is present and yields text; otherwise fall back to a
  non-empty string provider `text`; otherwise `null`. Raw provider `text`/blocks
  remain in raw payloads; live verification must confirm the relationship.
- Cookie selection reads `lastActiveOrg` via
  `page.getCookies({ url: 'https://claude.ai' })` and falls back to the first
  organization when the cookie is absent, mismatched, or the `page.getCookies`
  call fails with an untyped error. Typed browser/daemon `CliError`s from
  `page.getCookies` propagate unchanged. This differs from `auth.js`'s
  in-page `document.cookie` read but observes the same cookie.
- Account ID extraction accepts the first non-empty string among `uuid`,
  `user_id`, `user.uuid` (trimmed; no UUID-format validation because live
  account ID format is unverified).
- `--limit 0` means unbounded (Grok API-command convention).
- `normalizeLimit` rejects booleans and blank/non-digit strings; it accepts
  absent/null (`0`), non-negative integers, and trimmed decimal digit strings.
- `parseClaudeConversationId` accepts raw UUIDs and raw URLs matched exactly
  against `^https://claude.ai/chat/<uuid>/?$` (case-insensitive scheme/host,
  optional trailing slash); explicit default `:443` ports and trailing/empty
  `?`/`#` markers are rejected rather than normalized away, as are subdomains,
  non-`https`, other ports, credentials, and extra paths.
- Transcript validation and normalization run through one `analyzeTranscript`
  pass, and list items are parsed once in `collectConversationEntries` before
  raw/row projection.
- Empty conversation lists and empty transcript `chat_messages` are
  structurally valid (`[]` / empty messages). A zero-message transcript requires
  `current_leaf_message_uuid` to be absent or `null`; non-null values are
  malformed. `conversations` and normalized `transcript` raise
  `EmptyResultError` for empty output, while `transcript --raw true` returns the
  untouched provider payload for a structurally valid zero-message transcript
  (including absent/null leaf) with no `EmptyResultError`, preserving it for
  raw snapshots/backfill.
- Raw passthrough helpers (`fetchClaudeAccountRaw`,
  `fetchClaudeOrganizationsRaw`, `listConversationsRaw`,
  `fetchConversationTranscriptRaw`) return untouched provider JSON; normalized
  returns do not duplicate the full raw payload.
- `CONVERSATION_PAGE_SIZE = 50` and `MAX_CONVERSATION_PAGES = 1000` are bounded
  defaults pending live verification.
- Retry-After is read case-insensitively from the in-page lowercased header map
  (`getHeader`/`getRetryAfter`) and exposed as `err.retryAfter` on 429 when
  present.

## Error behavior

Fixtures for these scenarios are in `clis/claude/__fixtures__/error-responses.json`
(its `_meta` documents the scenario schema, lowercase header names, and
challenge detection). Bodies are placeholders and only
status/content-type/preview are contract-relevant. Never fall back to DOM
extraction on any API error.

### HTML challenge detection and precedence (implemented)

- Detection trims leading whitespace/BOM with JS `trimStart()` (which strips
  leading whitespace and UTF-8 BOM) from the raw response body (or the
  `page.fetchJson` error's `Response preview: ...` hint where that transport is
  used), then matches **case-insensitively**
  with `/^<(?:!doctype|html|head|body|title)(?:[\s>/]|$)/i` — the
  `parseJsonOrThrowLoginWall` / `BROWSER_JSON_SNIFF_FN` marker set (leading
  `<!doctype`, `<html`, `<head`, `<body>`, `<title>`). This supersedes the
  narrower `<!doctype html|html` rule; the boundary `(?:[\s>/]|$)` rejects
  `<htmlish` / `<!doctypex`.
- **Do not rely on content type:** a challenge HTML body may arrive with
  `content-type: application/json`, and must still map to `LoginWallError`.
  A `text/html` content type also triggers HTML-wall classification, mirroring
  the helper's `contentType.toLowerCase().includes('text/html')` branch.
- Applies to both HTTP failure statuses and 2xx parse failures.
- **Precedence:** the challenge-from-preview check runs **before** the 401/403
  → `AuthRequiredError` branch. A 403 HTML page is a wall, not a missing login.
- **`bodyPreview` implementation:** `claudeFetchInPage` derives
  `trimStart().slice(0, 100)` from a bounded incremental classification prefix
  (up to 8192 stream chars including leading whitespace, accumulated across
  chunks without repeated full-body trimming; matching
  `src/utils.ts:145,157,191,201` and `src/errors.ts:182-184`), separate from
  `page.fetchJson`'s 300-char whitespace-collapsed hint. The mapper checks the
  HTML marker before 401/403 auth mapping and passes this preview to
  `LoginWallError`. For completed in-cap bodies the final classification uses
  the full `trimStart()`-ed body once at EOF.
- **Bounded-prefix exception:** bodies with more than ~8192 chars/bytes of
  leading whitespace before an HTML marker (or a marker split past the prefix
  budget) may not be classified as HTML and may yield an empty or short
  preview; early-return HTTP/HTML paths near the prefix/cap bound can return
  fewer than 100 preview chars. `content-type: text/html` still classifies as a
  wall even when the marker is beyond the prefix.

### Explicit error mapping

- JSON 401/403: `new AuthRequiredError('claude.ai', '<detail including
  status/endpoint>', 'Run `opencli claude login`, then retry.')`.
  `AuthRequiredError`'s default hint is generic, so the explicit hint is
  required.
- HTML challenge 403/200 (including BOM, lowercase markers, and JSON
  content-type cases): `LoginWallError` with status, URL, and `bodyPreview` =
  first 100 chars of the `trimStart()`-ed raw body (repo
  `LoginWallError.bodyPreview` standard, implemented by the in-page fetch).

| Scenario | Fixture key(s) | Intended typed error (for 1.2) |
| --- | --- | --- |
| 401 or 403 with JSON body | `unauthorized-401`, `forbidden-403` | `new AuthRequiredError('claude.ai', '<detail including status/endpoint>', 'Run `opencli claude login`, then retry.')` |
| HTML challenge, status 403 or 200 | `challenge-403-html`, `challenge-200-html` | `LoginWallError` with status, URL, and first 100 chars of the `trimStart()`-ed raw body (repo `LoginWallError.bodyPreview` standard; see derivation note) |
| HTML challenge with `application/json` content type | `challenge-200-html-json-content-type`, `challenge-403-html-json-content-type` | `LoginWallError`; preview detection runs before the 401/403 auth branch; `bodyPreview` = first 100 chars of the `trimStart()`-ed raw body (repo standard; see derivation note) |
| HTML challenge, lowercase doctype with leading whitespace | `challenge-200-html-lowercase` | `LoginWallError`; `trimStart()`-ed case-insensitive preview detection |
| HTML challenge with UTF-8 BOM | `challenge-200-html-bom` | `LoginWallError` (`trimStart()` handles BOM); `bodyPreview` = first 100 chars of the `trimStart()`-ed raw body (repo standard; see derivation note) |
| 404 | `not-found-404` | `EmptyResultError` when `onNotFound` maps it (transcript path includes the conversation id in the hint); otherwise `CommandExecutionError` HTTP 404 |
| 429 | `rate-limit-429` | `CommandExecutionError` with retry hint; no `RateLimitError` class exists. `Retry-After` is captured from in-page headers and looked up case-insensitively; `err.retryAfter` is set when present |
| 5xx | `server-error-500` | `CommandExecutionError` |
| Transport/network failure | `transport-network-error` | `CommandExecutionError` with retry hint; no status/preview available |
| Transcript response exceeds size cap | (no fixture; `too-large` envelope) | `CommandExecutionError` size-limit error (25 MiB cap, no truncation) |
| In-page request abort/timeout | (no fixture; abort/timeout envelope) | `TimeoutError` (`Claude <label>`, rounded seconds, default 30s) |
| Malformed JSON | `malformed-json-200` | `CommandExecutionError` ("malformed payload (invalid JSON)") from in-page parse-error classification |
| Empty or whitespace-only 2xx body (`null`) or non-array list payload | `empty-body-200`, `unexpected-shape-200` | `CommandExecutionError` ("malformed payload"), never treated as an empty account |
| Empty valid list page (`[]`) | `conversations-page-empty.json` | Valid empty result (commands raise `EmptyResultError` at the command layer when appropriate) |

The in-module fetch classifies HTML walls, non-2xx HTTP statuses, non-JSON 2xx
responses, empty 2xx bodies, and transport exceptions into the result shapes
handled by `throwClaudeFailure`. The mapper checks the HTML marker before
401/403 auth mapping and never falls back to DOM extraction.

## 1.3 commands (implemented)

- `opencli claude conversations [--limit N]` (`clis/claude/conversations.js`)
  lists conversations via identity resolution (`/api/organizations` →
  `lastActiveOrg` cookie → `/api/account`) then
  `/api/organizations/{org_uuid}/chat_conversations`. `--limit` defaults to `0`
  = unbounded (Grok API-command convention); DOM `claude history` remains
  unchanged with default limit 20.
- `opencli claude transcript <id> [--raw true]` (`clis/claude/transcript.js`)
  accepts a UUID or `https://claude.ai/chat/<uuid>` URL, resolves identity, then
  requests the transcript endpoint.
- Normalized transcript rows are flat per message and include
  `conversation_id`, `index`, `id`, `parent_id`, `role`, `sender`, `text`,
  `blocks`, `attachments`, `files`, `model`, `created_at`, `updated_at`,
  `on_active_path`, `is_current_leaf`, `current_leaf_message_uuid`, `extras`.
  They preserve all messages (including inactive branches) and mark the active
  leaf on every row. Rows carry `conversation_id`,
  `current_leaf_message_uuid`, `is_current_leaf`, `on_active_path`, and
  per-message `model` (falling back to conversation model), but do not repeat
  conversation-level metadata (`title`/provider `name`, conversation
  `created_at`/`updated_at`, `project_uuid`, `starred`, `temporary`,
  conversation-level `extras` such as `platform_metadata`). Those are available
  from `opencli claude conversations` (list-level `title`, timestamps,
  `project_uuid`, `starred`, `temporary`, list-item `extras`) or
  `opencli claude transcript --raw true` (complete provider conversation object
  including `name` and conversation `extras`).
- `--raw true` returns the untouched provider JSON object directly in output
  `data` with no wrapper keys (object-result pattern). `-f json` / `-f jsonl`
  preserve the raw provider payload verbatim; `-f plain` / `-f yaml` print all raw keys
  (key/value lines / YAML, not the exact JSON document); `-f table` /
  `-f md` / `-f csv` apply declared normalized-mode columns to the raw object
  and omit raw keys not in `columns` (e.g. `chat_messages`, `name`,
  `platform_metadata`) because raw keys overlap columns (`model`,
  `created_at`, `updated_at`, `current_leaf_message_uuid`).
  This intentional columns exemption is documented in `clis/claude/transcript.js`.
- `conversations` raises `EmptyResultError` for empty conversation lists.
  Normalized `transcript` raises `EmptyResultError` for zero-message transcripts
  (it emits flat message rows with no row to emit), while `transcript --raw
  true` returns the untouched provider payload for structurally valid empty
  conversations (`chat_messages: []`, absent/null leaf) with no wrapper or
  synthesized fields. Malformed empty transcripts (e.g. non-null leaf) still
  fail in both modes.
- Transcript response size enforcement reads bodies incrementally
  (`content-length` fast precheck, streaming byte counter, 8192-byte prefix
  budget). Overstated `Content-Length` headers (> cap) reject early as
  `too-large` (`limit_source: 'content-length'`) after bounded prefix
  classification; understated or missing headers pass the precheck and are
  caught when accumulated bytes exceed the cap (`limit_source: 'stream'`);
  fallback responses without streaming (`response.body` absent) enforce the
  cap after full read (`limit_source: 'fallback'`). The bounded classification
  prefix accumulates incrementally across chunks for HTML marker and 100-char
  preview collection (bounded by EOF, 8192-byte prefix, or cap) without
  repeated full-body trimming before HTML-wall or non-2xx returns; HTML-wall
  and non-2xx classification takes precedence over size errors, including
  chunk-split challenge bodies. The bounded-prefix exception above applies when
  early returns happen before EOF. Size-limit errors format
  sub-MiB caps in bytes and larger caps as MiB with exact bytes. Responses over
  `MAX_TRANSCRIPT_RESPONSE_BYTES = 25 MiB` raise `CommandExecutionError` without
  truncation; both raw and normalized transcript fetches share the cap.
- Commands perform no DOM extraction and no DOM login checks; identity/API calls
  map auth and challenge errors through `history-api.js`.

## Pending live read-only verification checklist

- [ ] Capture sanitized `/api/account` and confirm the stable ID field
      (`uuid` vs fallbacks).
- [ ] Capture sanitized `/api/organizations`; confirm array shape, non-emptiness
      requirement, and `lastActiveOrg` selection behavior.
- [ ] Capture sanitized page 1 and page 2 of the conversation list; confirm
      pagination parameter names, bare array vs envelope, ordering, and item
      field names/types (`uuid`, `name`, `updated_at`, `project_uuid`,
      `starred`, `temporary`, `is_starred`, `is_temporary`, nested `project`,
      `settings`, `summary`).
- [ ] Confirm whether the conversation list is a bare array or an envelope
      (`{data|conversations, ...}`).
- [ ] Capture one sanitized full transcript; confirm
      `current_leaf_message_uuid`, `sender`/`index` semantics, block types
      (`thinking`, `tool_use`, `tool_result`), attachment shapes, model field,
      and conversation/message-level extras. Omitted root `parent_message_uuid`
      is observed/reported and handled by synthetic live-shape fixtures; confirm
      whether explicit sentinel root parents still occur and whether malformed
      non-null values/multiple-root trees occur live.
- [ ] Confirm live transcripts have exactly one root message (explicit sentinel
      or omitted/null root) and a childless `current_leaf_message_uuid`.
      Reported empty transcripts (`chat_messages: []`, no
      `current_leaf_message_uuid` key, or `null` leaf) are observed/fixture-backed
      (`transcript-empty.json`) and must remain valid; confirm null-leaf and
      non-null-leaf rejection edge cases live.
- [ ] Confirm whether `name`, `model`, `project_uuid`, `attachments`, `files`,
      `index`, `is_error`, or `signature` can be `null` in live payloads and
      that `null` means unset (currently tolerated as absent; raw values
      preserved), and confirm attachment entries may be null/shape.
- [ ] Confirm whether provider `text` always equals the concatenated text
      blocks, and whether live content-free messages use string `text` with
      absent/`null` `content`, message `truncated`/`stop_reason`/`sync_sources`,
      and optional `model` (live-shape fixtures are synthetic until captured).
- [ ] Confirm whether an empty `name` (`""`) occurs on conversation list items.
- [ ] Capture sanitized status/body samples for 401, 403, 404, 429, and the
      HTML challenge; confirm whether the challenge returns 200 or 403.
- [ ] Confirm whether the HTML challenge ever arrives with
      `content-type: application/json`.
- [ ] Confirm whether real Claude challenge pages use markers beyond
      `<!doctype`/`<html` (`<head>`, `<body>`, `<title>`).
- [ ] Confirm whether `Retry-After` is present on 429 and what casing/format it
      uses (case-insensitive header capture is implemented; live presence and
      format remain unverified).
- [ ] Record capture date and sanitization steps in
      `clis/claude/__fixtures__/README.md`, diff against synthetic fixtures, and
      update this document's confidence labels.
