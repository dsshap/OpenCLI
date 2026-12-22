import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';
import { listConversations, listConversationsRaw, normalizeConversationRow, normalizeLimit } from './history-api.js';
import { GROK_DOMAIN, ensureOnGrok } from './utils.js';

cli({
    site: 'grok',
    name: 'conversations',
    access: 'read',
    description: 'List every Grok chat in the account through grok.com\'s own API',
    example: 'opencli grok conversations -f json',
    domain: GROK_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: false,
    siteSession: 'persistent',
    args: [
        { name: 'limit', type: 'int', default: 0, help: 'Max conversations, in the order grok.com lists them; 0 lists all' },
        { name: 'raw', type: 'bool', default: false, help: 'Return untouched provider list pages in data ({pages}; -f json/jsonl exact; -f plain/yaml print all keys; -f table/md/csv not intended for raw; --limit bounds fetching but never slices raw pages)' },
    ],
    columns: ['index', 'id', 'title', 'created_at', 'updated_at', 'starred', 'temporary', 'url'],
    func: async (page, kwargs) => {
        const limit = normalizeLimit(kwargs?.limit);
        const rawMode = kwargs?.raw === true;
        await ensureOnGrok(page);
        if (rawMode) {
            const { pages } = await listConversationsRaw(page, { limit });
            const total = pages.reduce((sum, pageBody) => sum + pageBody.conversations.length, 0);
            if (total === 0) {
                throw new EmptyResultError('grok conversations', 'The signed-in account has no Grok chats.');
            }
            // Intentional exemption from the columns-cover-all-keys convention: raw mode
            // returns the untouched provider list pages wrapper, not normalized row shapes.
            // -f json / -f jsonl preserve the raw payload verbatim; -f plain / -f yaml
            // print all keys; -f table / -f md / -f csv are not intended for raw payloads
            // (wrapper keys render as JSON cells, or overlapping columns project).
            return { pages };
        }
        const conversations = await listConversations(page, { limit });
        if (!conversations.length) {
            throw new EmptyResultError('grok conversations', 'The signed-in account has no Grok chats.');
        }
        return conversations.map(normalizeConversationRow);
    },
});
