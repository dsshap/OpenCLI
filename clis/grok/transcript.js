import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';
import { loadConversation, loadConversationRaw, normalizeTranscriptRows } from './history-api.js';
import { GROK_DOMAIN, ensureOnGrok, parseGrokSessionId } from './utils.js';

cli({
    site: 'grok',
    name: 'transcript',
    access: 'read',
    description: 'Read a full Grok chat, including edit branches, reasoning steps and tool calls',
    example: 'opencli grok transcript 7c4197f2-10a1-4ebb-a84a-fea89f4f1d06 -f json',
    domain: GROK_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: false,
    siteSession: 'persistent',
    args: [
        { name: 'id', positional: true, required: true, help: 'Conversation ID (UUID) or full https://grok.com/c/<id> URL' },
        { name: 'timeout', type: 'int', default: 120, help: 'Max seconds for the whole read' },
        { name: 'raw', type: 'bool', default: false, help: 'Return untouched endpoint payloads in data ({conversationId, responseTree, responseBatches}; -f json/jsonl exact; -f plain/yaml print all keys; -f table/md/csv not intended for raw)' },
    ],
    columns: [
        'index', 'id', 'parent_id', 'role', 'text', 'model', 'effort', 'created_at', 'partial',
        'thinking_start_time', 'thinking_end_time', 'steps', 'attachments',
    ],
    func: async (page, kwargs) => {
        const conversationId = parseGrokSessionId(kwargs.id);
        const rawMode = kwargs?.raw === true;
        await ensureOnGrok(page);
        if (rawMode) {
            const raw = await loadConversationRaw(page, conversationId);
            if (raw.responseTree.responseNodes.length === 0) {
                throw new EmptyResultError('grok transcript', `Conversation ${conversationId} has no turns.`);
            }
            // Intentional exemption from the columns-cover-all-keys convention: raw mode
            // returns the untouched endpoint payload wrapper, not normalized row shapes.
            // -f json / -f jsonl preserve the raw payload verbatim; -f plain / -f yaml
            // print all keys; -f table / -f md / -f csv are not intended for raw payloads
            // (wrapper keys render as JSON cells, or overlapping columns project).
            return { conversationId, ...raw };
        }
        const { nodes, responses } = await loadConversation(page, conversationId);
        if (!responses.length) {
            throw new EmptyResultError('grok transcript', `Conversation ${conversationId} has no turns.`);
        }
        return normalizeTranscriptRows(nodes, responses);
    },
});
