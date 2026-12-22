# Grok

Drive **Grok** (grok.com) chat from the terminal. All commands run through your existing browser session — no API key needed.

**Mode**: 🔐 Browser · **Domain**: `grok.com`

## Commands

| Command | Description | Access |
|---------|-------------|--------|
| `opencli grok status` | Page availability, login state, current model and session | read |
| `opencli grok history` | List recent conversations from the sidebar (requires login) | read |
| `opencli grok read` | Read messages in the current conversation | read |
| `opencli grok detail <id>` | Open a conversation by ID and read its messages | read |
| `opencli grok export` | Export visible conversation history metadata from the history dialog | read |
| `opencli grok export-all` | Export conversation metadata plus per-conversation transcript JSON | read |
| `opencli grok conversations` | List every chat in the account through grok.com's own API | read |
| `opencli grok transcript <id>` | Read a full chat, including edit branches, reasoning steps and tool calls | read |
| `opencli grok bots` | List the account's Grok bots (`grok.com/bot/<id>`) | read |
| `opencli grok bot-transcript <id>` | Read a bot's whole transcript, including archived history | read |
| `opencli grok ask <prompt>` | Send a prompt and wait for the assistant reply | write |
| `opencli grok send <prompt>` | Fire-and-forget: send a prompt without waiting | write |
| `opencli grok new` | Start a fresh conversation | write |
| `opencli grok image <prompt>` | Generate images via Grok and return their URLs | write |
| `opencli grok pin <id>` | Pin a conversation from the sidebar context menu | write |
| `opencli grok unpin <id>` | Unpin a conversation from the sidebar context menu | write |
| `opencli grok delete <id> --yes` | Delete a sidebar conversation after an explicit `--yes` confirmation | write |

## Usage Examples

```bash
# Sanity check
opencli grok status

# Recent conversations
opencli grok history --limit 10

# Read the active conversation as markdown
opencli grok read --markdown true

# Read a specific historical conversation by ID (or full URL)
opencli grok detail 7c4197f2-10a1-4ebb-a84a-fea89f4f1d06
opencli grok detail https://grok.com/c/7c4197f2-10a1-4ebb-a84a-fea89f4f1d06 --markdown true

# Export loaded history metadata, then export transcripts from that manifest
opencli grok export --limit 25 -f json > grok-history.json
opencli grok export-all --manifestPath grok-history.json --limit 25 -f json > grok-transcripts.json

# Full chat history through grok.com's own API: list, then read one chat as structured JSON
opencli grok conversations -f json
opencli grok transcript 7c4197f2-10a1-4ebb-a84a-fea89f4f1d06 -f json

# Raw provider-native payloads (JSON/JSONL recommended)
opencli grok conversations --raw true -f json
opencli grok transcript 7c4197f2-10a1-4ebb-a84a-fea89f4f1d06 --raw true -f json
opencli grok bots --raw true -f json
opencli grok bot-transcript 0e3b9a52-6d4f-4c1e-8a27-93f5b1c0d6e4 --raw true -f json

# Bots: list them, then read one bot's whole transcript
opencli grok bots
opencli grok bot-transcript https://grok.com/bot/0e3b9a52-6d4f-4c1e-8a27-93f5b1c0d6e4 -f json

# Ask a question and wait for the reply
opencli grok ask "Explain quantum computing in simple terms"

# Ask in a brand-new chat
opencli grok ask "Hello" --new true

# Fire-and-forget (don't wait for the reply)
opencli grok send "continue the previous answer"

# Start a new conversation
opencli grok new

# Generate an image
opencli grok image "a cyberpunk mechanical owl, neon purple and blue" --new true

# Pin or unpin a conversation by ID (or full https://grok.com/c/<id> URL)
opencli grok pin 7c4197f2-10a1-4ebb-a84a-fea89f4f1d06
opencli grok unpin https://grok.com/c/7c4197f2-10a1-4ebb-a84a-fea89f4f1d06

# Preview then explicitly delete a conversation
opencli grok delete 7c4197f2-10a1-4ebb-a84a-fea89f4f1d06
opencli grok delete 7c4197f2-10a1-4ebb-a84a-fea89f4f1d06 --yes true
```

## Options

### `ask` / `send`

| Option | Description |
|--------|-------------|
| `prompt` | Prompt to send (required positional) |
| `--new` | Start a new chat before sending (default: `false`) |
| `--timeout` | (`ask` only) Max seconds to wait for the reply (default: `120`) |

### `read`

| Option | Description |
|--------|-------------|
| `--markdown` | Emit assistant replies as markdown (default: `false`) |

### `detail`

| Option | Description |
|--------|-------------|
| `id` | Session ID (UUID) or full `https://grok.com/c/<id>` URL (required positional) |
| `--markdown` | Emit assistant replies as markdown (default: `false`) |

### `history`

| Option | Description |
|--------|-------------|
| `--limit` | Max conversations to list (default: `20`, max `100`) |

### `export`

| Option | Description |
|--------|-------------|
| `--limit` | Max conversations to export; `0` means all loaded history (default: `0`) |
| `--maxScrolls` | Max history-dialog scroll rounds (default: `80`, max `500`) |

### `export-all`

| Option | Description |
|--------|-------------|
| `--limit` | Max conversations to export; `0` means all loaded history or all manifest rows after offset |
| `--offset` | Skip this many conversations before exporting (default: `0`) |
| `--manifestPath` | Optional JSON output from `grok export`; when present, skips history discovery and visits listed `/c/<id>` pages |
| `--maxScrolls` | Max history-dialog scroll rounds when no manifest is provided (default: `80`, max `500`) |
| `--pageScrolls` | Max per-conversation scroll-to-bottom rounds (default: `30`, max `200`) |
| `--pageTimeoutMs` | Max wait for each conversation page to show messages (default: `30000`) |
| `--delayMinMs` | Minimum polite delay after a conversation page loads (default: `0`) |
| `--delayMaxMs` | Maximum polite delay after a conversation page loads (default: `5000`) |

### `conversations`

| Option | Description |
|--------|-------------|
| `--limit` | Max conversations, in the order grok.com lists them (most recently updated first); `0` lists all (default: `0`) |
| `--raw` | Return untouched provider list pages in `data` as `{pages}`: raw `/rest/app-chat/conversations` response bodies in fetch order (raw conversation items stay inside each page's `conversations` array in provider order; no flattened duplicate). `--limit N` bounds page fetching but never slices raw pages (all fetched raw page bodies are preserved); `--limit 0` fetches all pages. Raw page payloads are untruncated and may be large. `-f json` / `-f jsonl` preserve the raw payload verbatim; `-f plain` / `-f yaml` print all keys; `-f table` / `-f md` / `-f csv` are not intended for raw payloads (wrapper keys render as JSON cells or overlapping columns project) (default: `false`) |

### `transcript`

| Option | Description |
|--------|-------------|
| `id` | Conversation ID (UUID) or full `https://grok.com/c/<id>` URL (required positional) |
| `--timeout` | Max seconds for the whole read (default: `120`) |
| `--raw` | Return untouched endpoint payloads in `data` as `{conversationId, responseTree, responseBatches}`: `responseTree` is the raw `/response-node` body including `responseNodes` and top-level extras; `responseBatches` are raw `/load-responses` bodies in fetch order (consecutive batches of 10 node `responseId`s; response order inside each envelope is provider order and is never re-sorted; batch envelopes/extras are preserved). No normalization or reordering; structural/completeness checks (missing responses, empty conversation errors) still apply, while item-level normalization/validation is skipped. Raw batches are untruncated and may be large. `-f json` / `-f jsonl` preserve the raw payload verbatim; `-f plain` / `-f yaml` print all keys; `-f table` / `-f md` / `-f csv` are not intended for raw payloads (default: `false`) |

### `bots`

| Option | Description |
|--------|-------------|
| `--raw` | Return untouched provider agent list in `data` as `{agents}`: the raw `listAgents` array with `createdAt`/`updatedAt`/`isGroup`/unknown fields preserved. Structural array and non-empty checks are kept, while item-level `normalizeBotRow` validation is skipped. `-f json` / `-f jsonl` preserve the raw payload verbatim; `-f plain` / `-f yaml` print all keys; `-f table` / `-f md` / `-f csv` are not intended for raw payloads (default: `false`) |

### `bot-transcript`

| Option | Description |
|--------|-------------|
| `id` | Bot ID (UUID) or full `https://grok.com/bot/<id>` URL (required positional) |
| `--timeout` | Max seconds for the whole read (default: `300`) |
| `--raw` | Return untouched relay payload in `data` as `{agentId, tail, archivePages, archiveWirePages}`: `tail` is raw tail entries; `archivePages` are decoded pages `{seq, updatedSeq, entry}` with untouched decoded entry objects; `archiveWirePages` are raw `bot.transcript.offbox` JSON-RPC page results in fetch order including the terminal empty page, preserving `seq`, `updatedSeq`, `entryId`, base64 `body`, `nextCursor`, and unknown entry/page metadata. No merge, dedupe, or normalization; `mergeBotEntries` item-level validation is skipped. Both wire base64 bodies and decoded entries are included, so raw payloads are larger and untruncated. `-f json` / `-f jsonl` preserve the raw payload verbatim; `-f plain` / `-f yaml` print all keys; `-f table` / `-f md` / `-f csv` are not intended for raw payloads (default: `false`) |

### `pin` / `unpin` / `delete`

| Option | Description |
|--------|-------------|
| `id` | Session ID (UUID) or full `https://grok.com/c/<id>` URL (required positional) |
| `--yes` | (`delete` only) Actually delete the conversation; without it the command returns a dry-run row |

## Output Columns

| Command | Columns |
|---------|---------|
| `status` | `Status, Login, Model, SessionId, Url` |
| `history` | `Index, Title, Url` |
| `read` | `Role, Text` |
| `detail` | `Role, Text` |
| `export` | `index, id, title, date, url` |
| `export-all` | `index, id, title, date, url, status, messageCount, error, messagesJson` |
| `conversations` | `index, id, title, created_at, updated_at, starred, temporary, url` |
| `transcript` | `index, id, parent_id, role, text, model, effort, created_at, partial, thinking_start_time, thinking_end_time, steps, attachments` |
| `bots` | `index, id, name, description, is_group, created_at, updated_at, last_activity_at, url` |
| `bot-transcript` | `index, id, kind, type, role, text, created_at, request_id, entry_version, reply_to, extras` |
| `ask` | `response` |
| `send` | `Status, Prompt` |
| `new` | `Status` |
| `pin` | `status, id` |
| `unpin` | `status, id` |
| `delete` | `status, id` |

## Prerequisites

- Chrome is running
- You are already signed into [grok.com](https://grok.com)
- [Browser Bridge extension](/guide/browser-bridge) is installed

## Notes

- `read` works in the current tab even without an explicit ID; pair it with `status` to discover the active session ID first.
- Grok commands default to persistent site sessions, so consecutive `grok ask` / `grok read` / `grok detail` invocations continue in the same Grok page. Pass `--site-session ephemeral` for a one-shot tab.
- `ask` waits for the streaming reply to stabilize; `send` returns immediately after submission.
- `history` reads the visible sidebar — if Grok lazy-loads older conversations, scroll the sidebar in your browser before re-running, or use `detail <id>` directly.
- `export` opens the full history dialog and scrolls it to collect real `https://grok.com/c/<id>` conversation URLs. Malformed history rows are treated as selector drift, not silently dropped.
- `export-all` visits each conversation URL and records per-conversation `status`. A page with no visible transcript produces an `empty` row with an `error` message; malformed transcript rows produce a `failed` row; malformed history or manifest identity fails before export.
- `conversations` and `transcript` read the JSON endpoints the Grok web app itself uses (`/rest/app-chat/`), so text is the original markdown and IDs are Grok's own. `transcript` returns every turn in the conversation tree: an edited prompt appears as a sibling turn with the same `parent_id`, and Grok does not mark which branch is active. Each `steps` item keeps the step `tags` and `text`, the tool calls (`tool_calls[].id/name/input`) and their results (`tool_results[].tool_call_id/kind/content`); other non-empty step fields are kept under `extras`. A transcript is never returned with turns missing. Raw transcript mode returns raw endpoint bodies/batches in provider order without normalization or reordering.
- Bots have no REST endpoint. `bots` and `bot-transcript` open their own connection to the bot relay the page uses (`wss://grok.com/ws/bot/`, JSON-RPC 2.0), make only read calls, and close it. `bot-transcript` reads the archive whole and merges the newest entries from the live tail; for an entry present in both, the higher `entry_version` wins and the archive wins a tie. `text` is the user message, the bot's text reply, a widget prompt, or an approval summary; the remaining entry fields (the user's widget answer in `respondedValue`, reactions, attachment metadata, event details) are kept under `extras`. A bot transcript holds only what the bot sent, not its internal tool use. Raw bot-transcript mode preserves both decoded archive entries and raw wire pages without merge/dedupe/normalization.
- Raw mode for the four API-backed commands returns untouched provider surfaces/wrappers: `{pages}` (`conversations`, raw page bodies in fetch order; raw items stay in each page's `conversations` array), `{conversationId, responseTree, responseBatches}` (`transcript`), `{agents}` (`bots`), and `{agentId, tail, archivePages, archiveWirePages}` (`bot-transcript`). Raw output applies no normalization, merge, dedupe, or limit slicing; structural/envelope/completeness checks, typed errors, and empty-result errors still apply, while item-level normalization/validation is skipped. `bot-transcript` `archivePages` contain decoded entries `{seq, updatedSeq, entry}` for non-empty pages, and `archiveWirePages` contain raw `bot.transcript.offbox` page results in fetch order including the terminal empty page (preserving `entryId`, base64 `body`, `nextCursor`, and unknown metadata). Raw payloads are untruncated and larger (especially bot-transcript which includes both wire bodies and decoded entries). Raw mode is an intentional exemption from the columns-cover-all-keys convention (same convention as Claude raw transcript): `-f json` / `-f jsonl` preserve the raw payload verbatim, `-f plain` / `-f yaml` print all keys unstructured, and `-f table` / `-f md` / `-f csv` are not intended for raw payloads (wrapper keys render as JSON cells or overlapping declared columns project/omit raw keys).
- `pin`, `unpin`, and `delete` operate on conversations visible in the sidebar. `pin` / `unpin` verify the post-action context-menu state; `delete --yes` verifies the sidebar entry disappears before returning success.
- `status` returns `Model` / `SessionId` as `null` when they cannot be detected (e.g. page still loading) rather than a string sentinel — branch on `null` in agent code.
- DOM or product changes on Grok can break composer detection — `opencli grok status` is the quickest sanity check.
- `limit` is validated and rejected with `ArgumentError` if non-positive or above the documented max (`history` max 100); no silent clamp.
