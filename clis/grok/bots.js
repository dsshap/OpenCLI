import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { normalizeBotRow, requireGrokUserId, runBotRelay } from './history-api.js';
import { GROK_DOMAIN, ensureOnGrok } from './utils.js';

cli({
    site: 'grok',
    name: 'bots',
    access: 'read',
    description: 'List the account\'s Grok bots (grok.com/bot/<id>)',
    example: 'opencli grok bots -f json',
    domain: GROK_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: false,
    siteSession: 'persistent',
    args: [
        { name: 'raw', type: 'bool', default: false, help: 'Return untouched provider agent list in data ({agents} = raw listAgents array, item validation skipped; -f json/jsonl exact; -f plain/yaml print all keys; -f table/md/csv not intended for raw)' },
    ],
    columns: ['index', 'id', 'name', 'description', 'is_group', 'created_at', 'updated_at', 'last_activity_at', 'url'],
    func: async (page, kwargs) => {
        await ensureOnGrok(page);
        const userId = await requireGrokUserId(page);
        const { agents } = await runBotRelay(page, userId, { type: 'agents' }, 'grok bots');
        if (!Array.isArray(agents)) {
            throw new CommandExecutionError('grok bots returned a malformed payload', 'Expected listAgents to return an array.');
        }
        if (!agents.length) {
            throw new EmptyResultError('grok bots', 'The signed-in account has no Grok bots.');
        }
        if (kwargs?.raw === true) {
            // Intentional exemption from the columns-cover-all-keys convention: raw mode
            // returns the untouched provider payload wrapper, not normalized row shapes.
            // -f json / -f jsonl preserve the raw payload verbatim; -f plain / -f yaml
            // print all keys; -f table / -f md / -f csv are not intended for raw payloads
            // (wrapper keys render as JSON cells, or overlapping columns project).
            return { agents };
        }
        return agents.map(normalizeBotRow);
    },
});
