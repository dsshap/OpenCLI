import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import {
    mergeBotEntries,
    normalizeBotEntryRow,
    parseGrokBotId,
    requireGrokUserId,
    runBotRelay,
} from './history-api.js';
import { GROK_DOMAIN, ensureOnGrok } from './utils.js';

cli({
    site: 'grok',
    name: 'bot-transcript',
    access: 'read',
    description: 'Read a Grok bot\'s whole transcript, including archived history',
    example: 'opencli grok bot-transcript 0e3b9a52-6d4f-4c1e-8a27-93f5b1c0d6e4 -f json',
    domain: GROK_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: false,
    siteSession: 'persistent',
    args: [
        { name: 'id', positional: true, required: true, help: 'Bot ID (UUID) or full https://grok.com/bot/<id> URL' },
        { name: 'timeout', type: 'int', default: 300, help: 'Max seconds for the whole read' },
        { name: 'raw', type: 'bool', default: false, help: 'Return untouched relay payload in data ({agentId, tail, archivePages, archiveWirePages}; -f json/jsonl exact; -f plain/yaml print all keys; -f table/md/csv not intended for raw)' },
    ],
    columns: ['index', 'id', 'kind', 'type', 'role', 'text', 'created_at', 'request_id', 'entry_version', 'reply_to', 'extras'],
    func: async (page, kwargs) => {
        const agentId = parseGrokBotId(kwargs.id);
        const rawMode = kwargs?.raw === true;
        await ensureOnGrok(page);
        const userId = await requireGrokUserId(page);
        const { tail, archivePages, archiveWirePages } = await runBotRelay(page, userId, { type: 'transcript', agentId }, 'grok bot-transcript');
        if (rawMode) {
            if (
                !Array.isArray(tail)
                || !Array.isArray(archivePages)
                || archivePages.some((page) => !Array.isArray(page))
                || !Array.isArray(archiveWirePages)
                || archiveWirePages.some((page) => !page || typeof page !== 'object' || Array.isArray(page))
            ) {
                throw new CommandExecutionError(
                    'grok bot-transcript returned a malformed payload',
                    'Expected tail, archivePages, and archiveWirePages arrays from the bot relay.',
                );
            }
            const total = tail.length + archivePages.reduce((sum, page) => sum + page.length, 0);
            if (total === 0) {
                throw new EmptyResultError('grok bot-transcript', `Bot ${agentId} has no transcript entries.`);
            }
            // Intentional exemption from the columns-cover-all-keys convention: raw mode
            // returns the untouched relay payload wrapper, not normalized row shapes.
            // -f json / -f jsonl preserve the raw payload verbatim; -f plain / -f yaml
            // print all keys; -f table / -f md / -f csv are not intended for raw payloads
            // (wrapper keys render as JSON cells, or overlapping columns project).
            return { agentId, tail, archivePages, archiveWirePages };
        }
        const entries = mergeBotEntries(tail, archivePages);
        if (!entries.length) {
            throw new EmptyResultError('grok bot-transcript', `Bot ${agentId} has no transcript entries.`);
        }
        return entries.map(normalizeBotEntryRow);
    },
});
