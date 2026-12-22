# Claude API fixtures — synthetic placeholders

Every file in this directory is **hand-authored and synthetic**. None of it was
captured from a real Claude account, and no live authenticated verification has
been performed for Phase 1.1.

## Observation sources used

- The high-level design doc and implementation plan (endpoint list, required
  fields, preservation and error-handling requirements).
- `clis/claude/auth.js` (observed repository code for the `/api/account` and
  `/api/organizations` probes, identity fallbacks, and active-organization
  selection).
- rpeck/claude-explorer conventions for Claude's same-origin web JSON surfaces.
- `src/browser/base-page.ts` (`page.fetchJson` behavior for non-2xx responses,
  non-JSON bodies, and empty 2xx bodies).

Everything else — especially the conversation-list envelope/pagination and
message-tree field names — is an **unverified-live assumption**. See
`docs/design/claude-history-api-contract.md` for the field-by-field confidence
labels and the pending read-only verification checklist.

## ID scheme

All identifiers are deterministic synthetic UUIDs:

- Account primary: `aaaaaaaa-0000-4000-8000-000000000001`
- Account `user_id` fallback: `aaaaaaaa-0000-4000-8000-000000000002`
- Account nested `user.uuid` fallback: `aaaaaaaa-0000-4000-8000-000000000003`
- Organizations: `bbbbbbbb-0000-4000-8000-000000000001` (Personal),
  `bbbbbbbb-0000-4000-8000-000000000002` (Team Workspace)
- Active-org cookie value (`cookies.json`): `bbbbbbbb-0000-4000-8000-000000000002`
  (Team Workspace, the second organization)
- Conversations: `c0000000-0000-4000-8000-000000000001` … `0005`. Page-1
  ordering is explicit: position 1 is `c…0002` (the project conversation),
  position 2 is `c…0001`, position 3 is `c…0003` (empty `name`). Page 2 holds
  `c…0004` and `c…0005`. Live-shape fixtures add `c…0010` and `c…0011`;
  the empty live-shape transcript uses `c…0012`.
- Projects: `d1000000-0000-4000-8000-000000000001` … `0002`; live-shape
  nested `project.uuid` is `d…0010`.
- Messages: `e0000000-0000-4000-8000-000000000001` … `0007`; live-shape
  transcript adds `e…0011` … `e…0014`.
- Attachment/file: `f0000000-0000-4000-8000-000000000001`; live-shape
  transcript adds `f…0010`.
- Root parent sentinel: `00000000-0000-4000-8000-000000000000`

The first item on page 1 (uuid `c0000000-0000-4000-8000-000000000002`) and
`transcript-tree.json` share that conversation UUID so listing-to-transcript
round-tripping is testable offline. `conversations-live-shape-page.json` and
`transcript-live-shape.json` likewise share conversation UUID `c…0010` and
nested project UUID `d…0010`.

## Transcript turn sequence

`transcript-tree.json` represents this branched conversation tree:

- `m1` human → `m2` assistant (thinking + text + `tool_use`) → `m3` human
  (`tool_result`).
- At `m3` the tree branches:
  - `m4` assistant — abandoned/inactive leaf.
  - `m5` assistant (edited alternative) → `m6` human (follow-up prompt) →
    `m7` assistant — active leaf, referenced by `current_leaf_message_uuid`.
- Non-branch parent→child edges alternate `human`/`assistant`. Sibling branch
  nodes `m4` and `m5` share parent `m3` and both have sender `assistant`.

## Live-shape fixtures (synthetic, not live captures)

`conversations-live-shape-page.json`, `transcript-live-shape.json`, and
`transcript-empty.json` model reported Claude web API shapes (bare list page
with `is_starred`/`is_temporary` and nested `project`/`project: null`;
transcript messages with string `text` and no `content` array, plus
`truncated`/`stop_reason`/`sync_sources` extras; and a valid empty transcript
with `chat_messages: []` and no `current_leaf_message_uuid` key).
The live-shape transcript root message (`e…0011`) omits `parent_message_uuid`
rather than sending the root sentinel; `transcript-tree.json` keeps the
explicit sentinel for comparison. All fields use only hand-authored synthetic
content and deterministic IDs. They were
not captured from a live account, and no live authenticated request has been
performed; see the contract doc's pending live verification checklist.

## Cookies and active organization

`cookies.json` contains only the synthetic non-HttpOnly `lastActiveOrg` cookie,
whose value is Team Workspace's organization UUID (`…0002`, the second org).
The cookie-match path selects organization #2, while a missing or mismatched
cookie falls back to the first organization (Personal, `…0001`). Both the
cookie-match path (selects Team Workspace) and the absent/mismatched-cookie
fallback (selects Personal) are asserted by `clis/claude/fixtures.test.js`.

The Claude session cookie is intentionally never present in fixtures; tests
that need a session cookie synthesize a placeholder inline. No real cookies or
credentials belong in this directory.

## Files

- `account.json` — assumed `/api/account` response with primary `uuid`.
- `account-missing-id.json` — `/api/account` response with no usable ID.
- `account-user-id-fallback.json` — `user_id` fallback shape.
- `account-user-nested-fallback.json` — nested `user.uuid` fallback shape.
- `organizations.json` — two organizations so `lastActiveOrg` selection and
  first-organization fallback can both be exercised.
- `organizations-empty.json` — valid empty array (`[]`).
- `organizations-non-array.json` — envelope-shaped wrong response.
- `cookies.json` — synthetic `lastActiveOrg` cookie selecting the second org.
- `conversations-page-1.json` — assumed first page (3 items, ordered
  newest-`updated_at` first under the working assumption).
- `conversations-page-2.json` — assumed second page (2 older items, disjoint
  UUIDs).
- `conversations-page-empty.json` — valid empty page (`[]`).
- `transcript-tree.json` — complete conversation tree with an inactive/abandoned
  branch, an edited alternative, tool use/result, thinking block, attachment
  metadata, and unknown fields/content blocks for preservation tests.
- `conversations-live-shape-page.json` — synthetic bare-array list page using
  `is_starred`/`is_temporary` aliases, nested `project.uuid`, and `project: null`
  (no required top-level `project_uuid`/`starred`/`temporary`).
- `transcript-live-shape.json` — synthetic transcript sharing `c…0010` with a
  live-shape list item; messages use string `text` without a `content` array,
  include `truncated`/`stop_reason`/`sync_sources` extras, attachment/file
  metadata, one inactive branch, and an active leaf. Its root message omits
  `parent_message_uuid` (live-shape root-parent behavior).
- `transcript-empty.json` — synthetic live-shape empty transcript (`c…0012`)
  with valid metadata, `chat_messages: []`, and no `current_leaf_message_uuid`
  key (structurally valid zero-message conversation).
- `error-responses.json` — synthetic transport scenarios keyed by lowercase
  kebab-case name, using `body` (JSON value), `bodyText`, `bodyFile`, or
  `transportError`. Its `_meta` documents the scenario schema, lowercase header
  names with case-insensitive lookup, and challenge detection. Includes the
  `transport-network-error` scenario and the `challenge-200-html-bom` scenario.
  HTML-wall detection follows the repo helpers in `src/utils.ts`: after
  `trimStart()`, a case-insensitive match on leading `<!doctype`, `<html>`,
  `<head>`, `<body>`, or `<title>` markers, regardless of content type;
  `LoginWallError.bodyPreview` is the first 100 chars of the trimmed raw body
  (distinct from `fetchJson`'s 300-char whitespace-collapsed hint). See
  `docs/design/claude-history-api-contract.md`.
- `challenge-page.html` — minimal synthetic HTML challenge page used by the
  `challenge-*` scenarios, including the `application/json` content-type
  variants.
- `challenge-page-lowercase.html` — minimal synthetic page with leading
  whitespace and lowercase `<!doctype html>`, for trimmed case-insensitive
  detection tests.
- `challenge-page-bom.html` — minimal synthetic page starting with a leading
  UTF-8 BOM immediately followed by uppercase `<!DOCTYPE html>`, for
  `trimStart()`/BOM detection tests.

## Refresh procedure

Replace or refresh these files **only** from captures that are proven to come
from a read-only request to an authenticated account, with all session
credentials, account identifiers, and conversation content sanitized. When that
is done:

1. Record the capture date and the sanitization steps in this README.
2. Diff each capture against the synthetic fixture and update
   `docs/design/claude-history-api-contract.md` confidence labels.
3. Keep deterministic placeholder IDs in fixtures (do not commit real UUIDs,
   emails, names, cookies, or message content).
