import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';
import { listConversations, normalizeLimit, requireClaudeIdentity } from './history-api.js';
import { CLAUDE_DOMAIN } from './utils.js';

cli({
    site: 'claude',
    name: 'conversations',
    access: 'read',
    description: 'List every Claude conversation in the account through claude.ai\'s own API',
    example: 'opencli claude conversations --limit 0 -f json',
    domain: CLAUDE_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: false,
    siteSession: 'persistent',
    args: [
        {
            name: 'limit',
            type: 'int',
            default: 0,
            help: 'Max conversations, in claude.ai list order; 0 lists all',
        },
    ],
    columns: [
        'index', 'id', 'title', 'created_at', 'updated_at',
        'project_uuid', 'starred', 'temporary', 'url', 'extras',
    ],
    func: async (page, kwargs) => {
        const limit = normalizeLimit(kwargs?.limit);
        const identity = await requireClaudeIdentity(page);
        const conversations = await listConversations(page, {
            orgUuid: identity.org_uuid,
            limit,
        });
        if (!conversations.length) {
            throw new EmptyResultError(
                'claude conversations',
                'The signed-in account has no Claude conversations.',
            );
        }
        return conversations;
    },
});
