# Claude

**Mode**: Browser · **Domain**: `claude.ai`

## Commands

| Command | Description |
|---------|-------------|
| `opencli claude ask <prompt>` | Send a prompt and get the response |
| `opencli claude send <prompt>` | Send a prompt without waiting for the response |
| `opencli claude new` | Start a new conversation |
| `opencli claude status` | Check login state and page availability |
| `opencli claude read` | Read the current conversation |
| `opencli claude history` | List recent conversations from `/recents` |
| `opencli claude conversations` | List every Claude conversation through claude.ai's own API (`--limit 0` lists all) |
| `opencli claude transcript <id>` | Read a full Claude conversation through claude.ai's own API, including branches, active leaf, content blocks and attachments |
| `opencli claude detail <id>` | Open a conversation by ID and read its messages |

## Usage Examples

```bash
# Ask a question
opencli claude ask "explain quicksort in 3 sentences"

# Start a new chat before asking
opencli claude ask "hello" --new

# Pick the model (default: sonnet; opus is paid-tier)
opencli claude ask "quick summary" --model haiku

# Enable Adaptive thinking
opencli claude ask "prove that sqrt(2) is irrational" --think

# Attach a file (image / PDF / text, up to ~1 MB raw)
opencli claude ask "describe this image" --file ./photo.png

# Combine modes
opencli claude ask "what does this PDF cover?" --file ./paper.pdf --think --new

# Custom timeout (default: 120s)
opencli claude ask "write a long essay" --timeout 240

# JSON output
opencli claude ask "hello" -f json

# API-backed history (JSON recommended)
opencli claude conversations --limit 0 -f json
opencli claude transcript <uuid> -f json
opencli claude transcript https://claude.ai/chat/<uuid> --raw true -f json
```

### Options (ask)

| Option | Description |
|--------|-------------|
| `<prompt>` | The message to send (required, positional) |
| `--timeout` | Wait timeout in seconds (default: 120) |
| `--new` | Start a new chat before sending (default: false) |
| `--model` | Model to use: `sonnet`, `opus`, or `haiku` (default: sonnet) |
| `--think` | Enable Adaptive thinking (default: false) |
| `--file` | Attach a file (image, PDF, text) with the prompt |

### Options (conversations)

| Option | Description |
|--------|-------------|
| `--limit` | Max conversations, in claude.ai list order; `0` lists all (default: 0) |

### Options (transcript)

| Option | Description |
|--------|-------------|
| `<id>` | Conversation UUID or `https://claude.ai/chat/<uuid>` URL (required, positional) |
| `--raw` | Return untouched provider transcript JSON in `data`; `-f json`/`-f jsonl` preserve raw verbatim, `-f plain`/`-f yaml` print all raw keys (unstructured), `-f table`/`-f md`/`-f csv` apply declared normalized-mode columns and omit raw keys not in `columns` (e.g. `chat_messages`, `name`, `platform_metadata`) (default: false) |

## API-backed history commands

- `conversations` and `transcript` use claude.ai's same-origin JSON API through the same authenticated browser session. They do not fall back to DOM extraction.
- `conversations` returns normalized summary rows (`index`, `id`, `title`, `created_at`, `updated_at`, `project_uuid`, `starred`, `temporary`, `url`, `extras`). Its `--limit` default of `0` means unbounded; DOM `claude history` remains unchanged with default limit 20.
- `transcript` normalized mode returns flat per-message rows preserving the full tree via `id`/`parent_id`, `on_active_path`, `is_current_leaf`, and `current_leaf_message_uuid`, plus `blocks`, `attachments`, `files`, `model`, timestamps, and `extras`. Rows carry `conversation_id`, `current_leaf_message_uuid`, `is_current_leaf`, `on_active_path`, and per-message `model` (falling back to conversation model), but do not repeat conversation-level metadata (`title`/provider `name`, conversation `created_at`/`updated_at`, `project_uuid`, `starred`, `temporary`, conversation-level `extras` such as `platform_metadata`). Use `opencli claude conversations` or `opencli claude transcript --raw true` for those.
- `transcript --raw true` returns untouched provider transcript JSON directly in `data` with no extra wrapper keys. `-f json` / `-f jsonl` preserve the raw provider payload verbatim; `-f plain` / `-f yaml` print every raw key (key/value lines / YAML, not the exact JSON document); `-f table` / `-f md` / `-f csv` apply declared normalized-mode columns to the raw object and omit raw keys not in `columns` (e.g. `chat_messages`, `name`, `platform_metadata`) because raw keys overlap columns (`model`, `created_at`, `updated_at`, `current_leaf_message_uuid`).
- Empty conversation lists and normalized zero-message transcripts raise `EmptyResultError`. `transcript --raw true` returns the untouched provider payload for a structurally valid empty transcript (`chat_messages: []` with absent/null `current_leaf_message_uuid`); a non-null leaf remains malformed. Transcript responses over 25 MiB raise a typed `CommandExecutionError` size-limit error instead of truncating. Size enforcement uses a bounded streaming read: overstated `Content-Length` headers reject early; understated or missing headers are caught by the streaming byte counter; HTML-wall and non-2xx statuses still take precedence over size errors, including chunk-split challenge bodies. Bodies with more than ~8192 leading chars/bytes before an HTML marker may fall back to the bounded-prefix exception and yield short/empty previews; early returns near the prefix/cap bound can return fewer than 100 preview chars.
- Null optional fields (`name`, `model`, `project_uuid`, `attachments`, `files`, `index`, `is_error`, `signature`) are tolerated as unset by normalized mode; raw mode preserves provider `null` values.
- Live-shape compatibility: conversation flags resolve `starred` → `is_starred` and `temporary` → `is_temporary` (canonical wins; all present values validated as booleans), and `project_uuid` → nested `project.uuid` (top-level wins; invalid project shape fails). Messages may omit `content` (or set it to `null`) and use string `text`; normalized `blocks` is then `[]` and `text` falls back to provider `text`. Unknown fields such as `project`, `settings`, `summary`, `truncated`, `stop_reason`, and `sync_sources` stay in `extras`; raw mode returns the provider JSON untouched. These variants are fixture-backed synthetic shapes, not live-captured data.
- The DOM-based `history`, `detail`, and `read` commands remain available for interactive browsing.

## Prerequisites

- Chrome running with [Browser Bridge extension](/guide/browser-bridge) installed
- Logged in to [claude.ai](https://claude.ai)

## Caveats

- Interactive commands (`ask`, `send`, `new`, `read`, `history`, `detail`) drive the Claude web UI; `conversations` and `transcript` use claude.ai's same-origin JSON API through the same browser session
- Claude commands default to persistent site sessions, so consecutive `claude ask` / `claude read` / `claude detail` invocations continue in the same Claude page. Pass `--site-session ephemeral` for a one-shot tab.
- `--model opus` requires a paid Claude plan; on a free-tier account the adapter surfaces a usage error rather than silently falling back
- The default Sonnet 4.6 model uses Adaptive thinking by default; `--think` is the explicit switch but Claude may still invoke thinking for complex prompts even when not requested
- Adaptive-thinking and file-thumbnail widgets render duplicated label paragraphs (`Thought process` / `View uploaded image`) at the top of the response; these are stripped automatically so the row value is the actual answer
- File upload is constrained by the daemon HTTP body limit (1 MB; `src/daemon.ts:152`); files up to ~700 KB raw work reliably, larger files (e.g. high-res images) may fail with `ECONNRESET`
- Long responses (code, essays) may need a higher `--timeout`
