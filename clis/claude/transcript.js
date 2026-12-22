import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';
import {
    fetchConversationTranscript,
    fetchConversationTranscriptRaw,
    parseClaudeConversationId,
    requireClaudeIdentity,
} from './history-api.js';
import { CLAUDE_DOMAIN } from './utils.js';

cli({
    site: 'claude',
    name: 'transcript',
    access: 'read',
    description: 'Read a full Claude conversation through claude.ai\'s own API, including branches, active leaf, content blocks and attachments',
    example: 'opencli claude transcript 123e4567-e89b-12d3-a456-426614174000 -f json',
    domain: CLAUDE_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: false,
    siteSession: 'persistent',
    args: [
        {
            name: 'id',
            positional: true,
            required: true,
            help: 'Conversation ID (UUID) or https://claude.ai/chat/<uuid> URL',
        },
        {
            name: 'raw',
            type: 'bool',
            default: false,
            help: 'Return the untouched provider transcript JSON in data (exact provider payload, including empty conversations; -f json/jsonl preserve raw, -f plain/yaml print all keys, -f table/md/csv project normalized columns)',
        },
    ],
    columns: [
        'conversation_id', 'index', 'id', 'parent_id', 'role', 'sender', 'text', 'blocks',
        'attachments', 'files', 'model', 'created_at', 'updated_at', 'on_active_path',
        'is_current_leaf', 'current_leaf_message_uuid', 'extras',
    ],
    func: async (page, kwargs) => {
        const conversationId = parseClaudeConversationId(kwargs?.id);
        const rawMode = kwargs?.raw === true;
        const identity = await requireClaudeIdentity(page);
        if (rawMode) {
            const raw = await fetchConversationTranscriptRaw(page, {
                orgUuid: identity.org_uuid,
                conversationId,
            });
            // Intentional raw-vs-normalized difference: normalized mode raises
            // EmptyResultError for zero-message transcripts because it emits flat
            // message rows, while raw mode returns the untouched provider payload
            // (including `chat_messages: []` with absent/null leaf) for raw
            // snapshots/backfill. Also an intentional exemption from the
            // columns-cover-all-keys convention: raw mode returns the provider
            // object, not normalized rows.
            // -f json / -f jsonl preserve the raw provider payload verbatim.
            // -f plain / -f yaml print every raw key (unstructured, not exact JSON).
            // -f table / -f md / -f csv apply the declared normalized-mode columns and
            // omit raw keys not in `columns` (e.g. chat_messages, name, platform_metadata)
            // because the raw object overlaps normalized column names (model,
            // created_at, updated_at, current_leaf_message_uuid).
            return raw;
        }
        const normalized = await fetchConversationTranscript(page, {
            orgUuid: identity.org_uuid,
            conversationId,
        });
        // Normalized mode emits per-message rows, so a zero-message transcript has
        // no row to emit and intentionally raises EmptyResultError (unlike raw mode).
        if (normalized.messages.length === 0) {
            throw new EmptyResultError(
                'claude transcript',
                `Conversation ${conversationId} has no messages.`,
            );
        }
        return normalized.messages.map((message) => ({
            conversation_id: normalized.id,
            ...message,
            is_current_leaf: message.id === normalized.current_leaf_message_uuid,
            current_leaf_message_uuid: normalized.current_leaf_message_uuid,
        }));
    },
});
