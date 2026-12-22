import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CliError, CommandExecutionError, EmptyResultError, LoginWallError, TimeoutError } from '@jackwener/opencli/errors';
import {
    BOT_ARCHIVE_TOP_CURSOR,
    grokFetchJson,
    listConversations,
    listConversationsRaw,
    loadConversation,
    loadConversationRaw,
    mergeBotEntries,
    normalizeBotEntryRow,
    normalizeBotRow,
    normalizeConversationRow,
    normalizeLimit,
    normalizeSteps,
    normalizeTranscriptRows,
    parseGrokBotId,
    relayError,
    requireGrokUserId,
    runBotRelayInPage,
} from './history-api.js';
import './conversations.js';
import './transcript.js';
import './bots.js';
import './bot-transcript.js';

const BOT = '0e3b9a52-6d4f-4c1e-8a27-93f5b1c0d6e4';
const CONV = '7c4197f2-10a1-4ebb-a84a-fea89f4f1d06';

// page.fetchJson's failure shape: the status leads the message, the body preview is the hint.
function httpError(status, hint) {
    return new CliError('FETCH_ERROR', `HTTP ${status} Error from https://grok.com/x`, hint);
}

describe('grok history argument parsing', () => {
    it('accepts a bot UUID or bot URL', () => {
        expect(parseGrokBotId(BOT.toUpperCase())).toBe(BOT);
        expect(parseGrokBotId(`https://grok.com/bot/${BOT}`)).toBe(BOT);
        expect(parseGrokBotId(`https://grok.com/bot/${BOT}/`)).toBe(BOT);
    });

    it('rejects chat URLs, foreign hosts and malformed ids', () => {
        expect(() => parseGrokBotId(`https://grok.com/c/${BOT}`)).toThrow(ArgumentError);
        expect(() => parseGrokBotId(`https://evil.com/bot/${BOT}`)).toThrow(ArgumentError);
        expect(() => parseGrokBotId('tbs0')).toThrow(ArgumentError);
        expect(() => parseGrokBotId('')).toThrow(ArgumentError);
    });

    it('validates limit without clamping', () => {
        expect(normalizeLimit(undefined)).toBe(0);
        expect(normalizeLimit(5)).toBe(5);
        expect(() => normalizeLimit(-1)).toThrow(ArgumentError);
        expect(() => normalizeLimit(1.5)).toThrow(ArgumentError);
    });
});

describe('grokFetchJson', () => {
    it('maps 401/403 to AuthRequiredError and 404 to the caller error', async () => {
        const page = { fetchJson: vi.fn() };
        page.fetchJson.mockRejectedValueOnce(httpError(401));
        await expect(grokFetchJson(page, '/x')).rejects.toBeInstanceOf(AuthRequiredError);
        page.fetchJson.mockRejectedValueOnce(httpError(404));
        await expect(grokFetchJson(page, '/x', {}, { onNotFound: () => new EmptyResultError('t', 'gone') }))
            .rejects.toBeInstanceOf(EmptyResultError);
        page.fetchJson.mockRejectedValueOnce(httpError(500));
        await expect(grokFetchJson(page, '/x')).rejects.toBeInstanceOf(CommandExecutionError);
    });

    it('reports a Cloudflare HTML page as a login wall, not as signed out', async () => {
        const page = { fetchJson: vi.fn() };
        page.fetchJson.mockRejectedValueOnce(httpError(403, 'Response preview: <!DOCTYPE html> <!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US">'));
        const blocked = await grokFetchJson(page, '/api/auth/session').catch(error => error);
        expect(blocked).toBeInstanceOf(LoginWallError);
        expect(blocked).toMatchObject({ code: 'LOGIN_WALL', status: 403, url: '/api/auth/session' });
        expect(blocked.bodyPreview).toMatch(/^<!DOCTYPE html>/);
        page.fetchJson.mockRejectedValueOnce(httpError(403, 'Response preview: {"error":{"code":7,"message":"forbidden"}}'));
        await expect(grokFetchJson(page, '/x')).rejects.toBeInstanceOf(AuthRequiredError);
    });
});

describe('requireGrokUserId', () => {
    it('supports both current session.userId and older next-auth user.id shapes', async () => {
        const page = { fetchJson: vi.fn() };
        page.fetchJson.mockResolvedValueOnce({ status: 'authenticated', session: { userId: 'u-current' } });
        await expect(requireGrokUserId(page)).resolves.toBe('u-current');

        page.fetchJson.mockResolvedValueOnce({ user: { id: 'u-legacy', name: 'Old' } });
        await expect(requireGrokUserId(page)).resolves.toBe('u-legacy');

        page.fetchJson.mockResolvedValueOnce({ session: { userId: '' }, user: { id: 'u-fallback' } });
        await expect(requireGrokUserId(page)).resolves.toBe('u-fallback');
    });

    it('throws AuthRequiredError when session has no user id', async () => {
        const page = { fetchJson: vi.fn().mockResolvedValueOnce({}) };
        await expect(requireGrokUserId(page)).rejects.toBeInstanceOf(AuthRequiredError);
    });
});

describe('grok chat history', () => {
    it('follows page tokens until the list ends', async () => {
        const page = {
            fetchJson: vi.fn()
                .mockResolvedValueOnce({ conversations: [{ conversationId: CONV }], nextPageToken: 't1' })
                .mockResolvedValueOnce({ conversations: [{ conversationId: CONV.replace('7c', '8c') }] }),
        };
        const rows = await listConversations(page);
        expect(rows).toHaveLength(2);
        expect(page.fetchJson.mock.calls[1][0]).toContain('pageToken=t1');
    });

    it('stops paginating once limit rows are collected', async () => {
        const page = {
            fetchJson: vi.fn()
                .mockResolvedValueOnce({
                    conversations: [
                        { conversationId: CONV },
                        { conversationId: CONV.replace('7c', '8c') },
                        { conversationId: CONV.replace('7c', '9c') },
                    ],
                    nextPageToken: 't1',
                })
                .mockResolvedValueOnce({ conversations: [{ conversationId: CONV.replace('7c', 'ac') }] }),
        };
        const rows = await listConversations(page, { limit: 2 });
        expect(rows).toHaveLength(2);
        expect(rows.map((r) => r.conversationId)).toEqual([CONV, CONV.replace('7c', '8c')]);
        expect(page.fetchJson).toHaveBeenCalledTimes(1);
    });

    it('fails instead of looping on a repeated page token', async () => {
        const page = { fetchJson: vi.fn().mockResolvedValue({ conversations: [], nextPageToken: 'same' }) };
        await expect(listConversations(page)).rejects.toBeInstanceOf(CommandExecutionError);
    });

    it('normalizes a conversation row and rejects rows without an id', () => {
        expect(normalizeConversationRow({
            conversationId: CONV.toUpperCase(), title: 'Hi', createTime: '2026-10-01T00:00:00Z', modifyTime: '2026-10-02T00:00:00Z', starred: true,
        }, 0)).toEqual({
            index: 1, id: CONV, title: 'Hi', created_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-02T00:00:00.000Z',
            starred: true, temporary: false, url: `https://grok.com/c/${CONV}`,
        });
        expect(() => normalizeConversationRow({ title: 'x' }, 0)).toThrow(CommandExecutionError);
    });

    it('loads response bodies in batches and refuses a partial transcript', async () => {
        const nodes = Array.from({ length: 12 }, (_, i) => ({ responseId: `r${i}`, sender: i % 2 ? 'assistant' : 'human' }));
        const page = {
            fetchJson: vi.fn(async (url, opts) => {
                if (url.endsWith('/response-node')) return { responseNodes: nodes };
                return { responses: opts.body.responseIds.map((responseId) => ({ responseId })) };
            }),
        };
        const { responses } = await loadConversation(page, CONV);
        expect(responses.map((r) => r.responseId)).toEqual(nodes.map((n) => n.responseId));
        expect(page.fetchJson).toHaveBeenCalledTimes(3);

        page.fetchJson = vi.fn(async (url) => (url.endsWith('/response-node') ? { responseNodes: nodes } : { responses: [] }));
        await expect(loadConversation(page, CONV)).rejects.toBeInstanceOf(CommandExecutionError);
    });

    it('keeps tool calls, results and unknown step fields', () => {
        expect(normalizeSteps([{
            tags: ['tool_usage_card'],
            text: ['searching'],
            toolUsageCards: [{ toolUsageCardId: 'c1', webSearch: { args: { query: 'q' } } }],
            toolUsageResults: [{ toolUsageCardId: 'c1', webSearchResults: { results: [{ url: 'https://a' }] } }],
            xposts: [{ id: 1 }],
            ragResults: [],
        }])).toEqual([{
            tags: ['tool_usage_card'],
            text: ['searching'],
            tool_calls: [{ id: 'c1', name: 'webSearch', input: { query: 'q' } }],
            tool_results: [{ tool_call_id: 'c1', kind: 'webSearchResults', content: { results: [{ url: 'https://a' }] } }],
            extras: { xposts: [{ id: 1 }] },
        }]);
    });

    it('maps turns to rows without dropping empty messages or inventing role sentinels', () => {
        const rows = normalizeTranscriptRows(
            [{ responseId: 'a' }, { responseId: 'b' }, { responseId: 'c' }],
            [
                { responseId: 'a', sender: 'human', message: 'hi', createTime: '2026-10-01T00:00:00Z', parentResponseId: 'outside', model: '' },
                { responseId: 'b', sender: 'assistant', message: '', parentResponseId: 'a', model: 'grok-4', partial: true,
                    thinkingStartTime: '2026-10-01T00:00:01Z', thinkingEndTime: '2026-10-01T00:00:02Z',
                    metadata: { request_metadata: { effort: 'high' } }, cardAttachmentsJson: ['{}'], imageAttachments: [] },
                { responseId: 'c', message: 'no sender' },
            ],
        );
        expect(rows[0]).toMatchObject({ index: 1, id: 'a', parent_id: 'outside', role: 'user', text: 'hi', model: null, attachments: null });
        expect(rows[1]).toMatchObject({
            index: 2, id: 'b', parent_id: 'a', role: 'assistant', text: null, model: 'grok-4', effort: 'high',
            partial: true, thinking_start_time: '2026-10-01T00:00:01.000Z', thinking_end_time: '2026-10-01T00:00:02.000Z',
            attachments: { cardAttachmentsJson: ['{}'] },
        });
        expect(rows[2].role).toBeNull();
    });
});

describe('grok raw history helpers', () => {
    it('collects untouched conversation pages without slicing at limit', async () => {
        const rawA = { conversationId: CONV, title: 'A', custom: { keep: true } };
        const rawB = { conversationId: CONV.replace('7c', '8c'), title: 'B' };
        const rawC = { conversationId: CONV.replace('7c', '9c'), title: 'C' };
        const page1 = { conversations: [rawA, rawB], nextPageToken: 't1', extraPageField: { keep: true } };
        const page2 = { conversations: [rawC], custom: 1 };
        const page = { fetchJson: vi.fn().mockResolvedValueOnce(page1).mockResolvedValueOnce(page2) };
        const result = await listConversationsRaw(page);
        expect(result).toEqual({ pages: [page1, page2] });
        expect(result).not.toHaveProperty('conversations');
        expect(result.pages[0]).toBe(page1);
        expect(result.pages[0].conversations[0]).toBe(rawA);
        expect(page.fetchJson).toHaveBeenCalledTimes(2);
        expect(page.fetchJson.mock.calls[1][0]).toContain('pageToken=t1');

        const limitedItems = [
            { conversationId: CONV },
            { conversationId: CONV.replace('7c', '8c') },
            { conversationId: CONV.replace('7c', '9c') },
        ];
        const limitedPageBody = { conversations: limitedItems, nextPageToken: 't1' };
        const limitedPage = { fetchJson: vi.fn().mockResolvedValue(limitedPageBody) };
        const limitedRaw = await listConversationsRaw(limitedPage, { limit: 2 });
        expect(limitedPage.fetchJson).toHaveBeenCalledTimes(1);
        expect(limitedRaw).toEqual({ pages: [limitedPageBody] });
        expect(limitedRaw.pages[0]).toBe(limitedPageBody);
        expect(limitedRaw.pages[0].conversations).toHaveLength(3);

        const normalizedPage = { fetchJson: vi.fn().mockResolvedValue(limitedPageBody) };
        const normalized = await listConversations(normalizedPage, { limit: 2 });
        expect(normalized).toHaveLength(2);
        expect(normalized.map((item) => item.conversationId)).toEqual([CONV, CONV.replace('7c', '8c')]);
    });

    it('preserves raw conversation list errors', async () => {
        const repeated = { fetchJson: vi.fn().mockResolvedValue({ conversations: [], nextPageToken: 'same' }) };
        await expect(listConversationsRaw(repeated)).rejects.toBeInstanceOf(CommandExecutionError);
        const malformedPage = { fetchJson: vi.fn().mockResolvedValue({ conversations: {} }) };
        await expect(listConversationsRaw(malformedPage)).rejects.toBeInstanceOf(CommandExecutionError);
    });

    it('loadConversationRaw preserves raw tree and batch bodies while normalized output stays node-ordered', async () => {
        const rawNodes = Array.from({ length: 12 }, (_, i) => ({
            responseId: `r${i}`,
            sender: i % 2 ? 'assistant' : 'human',
            nodeExtra: { i },
        }));
        const responsesById = new Map(rawNodes.map((node, i) => [node.responseId, {
            responseId: node.responseId,
            message: `raw ${i}`,
            sender: i % 2 ? 'assistant' : 'human',
            customField: { i },
        }]));
        const treeBody = { responseNodes: rawNodes, extraTreeField: { keep: true } };
        const batchBodies = [];
        const createPage = () => ({
            fetchJson: vi.fn(async (url, opts) => {
                if (url.endsWith('/response-node')) return treeBody;
                const body = {
                    responses: opts.body.responseIds.map((id) => responsesById.get(id)).reverse(),
                    batchExtra: { ids: opts.body.responseIds },
                };
                batchBodies.push(body);
                return body;
            }),
        });
        const raw = await loadConversationRaw(createPage(), CONV);
        expect(raw.responseTree).toBe(treeBody);
        expect(raw.responseTree.responseNodes).toEqual(rawNodes);
        expect(raw.responseTree.extraTreeField).toEqual({ keep: true });
        expect(raw.responseBatches).toHaveLength(2);
        expect(raw.responseBatches[0]).toBe(batchBodies[0]);
        expect(raw.responseBatches[1]).toBe(batchBodies[1]);
        expect(raw.responseBatches[0].responses.map((r) => r.responseId))
            .toEqual(rawNodes.slice(0, 10).map((n) => n.responseId).reverse());
        expect(raw.responseBatches[1].responses.map((r) => r.responseId))
            .toEqual(rawNodes.slice(10).map((n) => n.responseId).reverse());
        expect(raw.responseBatches[0].responses[0]).toBe(responsesById.get(rawNodes[9].responseId));

        const normalized = await loadConversation(createPage(), CONV);
        expect(normalized.nodes).toBe(treeBody.responseNodes);
        expect(normalized.responses.map((r) => r.responseId)).toEqual(rawNodes.map((n) => n.responseId));
        expect(normalized.responses[0]).toBe(responsesById.get('r0'));
    });
});

describe('grok bot rows', () => {
    it('normalizes a bot', () => {
        expect(normalizeBotRow({ id: BOT, name: 'Trip Planner', createdAt: 0, updatedAt: 1000, lastActivityAt: 2000, isGroup: false }, 0)).toMatchObject({
            index: 1, id: BOT, name: 'Trip Planner', description: null, is_group: false,
            created_at: '1970-01-01T00:00:00.000Z', updated_at: '1970-01-01T00:00:01.000Z', last_activity_at: '1970-01-01T00:00:02.000Z',
            url: `https://grok.com/bot/${BOT}`,
        });
        expect(() => normalizeBotRow({ name: 'x' }, 0)).toThrow(CommandExecutionError);
    });

    it('extracts text and role per entry kind and keeps the rest as extras', () => {
        const rows = [
            { kind: 'message', id: 't0u', role: 'user', content: 'hello', richText: '<p>hello</p>', timestampMs: 0, requestId: 'q', entryVersion: 3, replyTo: 'r0' },
            { kind: 'send-message', id: 't0s0', message: { type: 'text', content: 'reply' }, requestId: 'q', entryVersion: 4 },
            { kind: 'send-message', id: 't0s1', message: { type: 'widget', widget: { prompt: 'pick', options: [] } }, respondedValue: 'A' },
            { kind: 'send-message', id: 't0s2', message: { type: 'auto-review-approval', approval: { summary: 'ok?' } } },
            { kind: 'event', id: 'e1', event: { type: 'name-changed', from: 'a', to: 'b' } },
            { kind: 'user-attachment', id: 'f1', file_name: 'x.png' },
        ].map(normalizeBotEntryRow);
        expect(rows.map((r) => [r.role, r.type, r.text])).toEqual([
            ['user', null, 'hello'],
            ['assistant', 'text', 'reply'],
            ['assistant', 'widget', 'pick'],
            ['assistant', 'auto-review-approval', 'ok?'],
            ['system', 'name-changed', null],
            ['user', null, null],
        ]);
        expect(rows[0]).toMatchObject({
            created_at: '1970-01-01T00:00:00.000Z',
            request_id: 'q',
            entry_version: 3,
            reply_to: 'r0',
        });
        expect(rows[0].extras).toEqual({ content: 'hello', richText: '<p>hello</p>' });
        expect(rows[2].extras).toMatchObject({ respondedValue: 'A' });
        expect(rows[5].extras).toEqual({ file_name: 'x.png' });
        expect(() => normalizeBotEntryRow({ kind: 'message' }, 0)).toThrow(CommandExecutionError);
    });
});

describe('mergeBotEntries', () => {
    const archived = (id, seq, updatedSeq, extra = {}) => ({ seq: String(seq), updatedSeq: String(updatedSeq), entry: { id, kind: 'message', ...extra } });

    it('orders the archive by creation seq across newest-first pages', () => {
        const pages = [
            [archived('c', 9, 9), archived('b', 2, 6)],
            [archived('a', 1, 1)],
        ];
        const merged = mergeBotEntries([], pages);
        expect(merged.map((e) => [e.id, e.entryVersion])).toEqual([['a', 1], ['b', 6], ['c', 9]]);
    });

    it('prefers the archive on a version tie, a newer tail copy otherwise, and appends tail-only entries', () => {
        const pages = [[archived('b', 2, 5, { content: 'archive b' }), archived('a', 1, 1, { content: 'archive a' })]];
        const tail = [
            { id: 'a', kind: 'message', content: 'tail a', entryVersion: 1 },
            { id: 'b', kind: 'message', content: 'tail b', entryVersion: 7 },
            { id: 'n', kind: 'message', content: 'tail n', entryVersion: 8 },
        ];
        expect(mergeBotEntries(tail, pages).map((e) => e.content)).toEqual(['archive a', 'tail b', 'tail n']);
    });

    it('rejects archived entries without an id or seq', () => {
        expect(() => mergeBotEntries([], [[{ seq: '1', entry: { kind: 'message' } }]])).toThrow(CommandExecutionError);
        expect(() => mergeBotEntries([], [[{ seq: 'x', entry: { id: 'a' } }]])).toThrow(CommandExecutionError);
    });
});

describe('relayError', () => {
    it('maps relay failures to typed errors without unknown sentinels', () => {
        expect(relayError({ code: 'TIMEOUT', method: 'bot.command' }, 'grok bots')).toBeInstanceOf(TimeoutError);
        expect(relayError({ code: 'RPC', method: 'bot.command', error: { code: -32000 } }, 'grok bots')).toBeInstanceOf(CommandExecutionError);
        expect(relayError({ code: 'CLOSED', closeCode: 4409 }, 'grok bots').message).toContain('4409');
        const closedNoCode = relayError({ code: 'CLOSED' }, 'grok bots');
        expect(closedNoCode).toBeInstanceOf(CommandExecutionError);
        expect(closedNoCode.message).not.toContain('unknown');
        const decodeNoId = relayError({ code: 'DECODE' }, 'grok bots');
        expect(decodeNoId).toBeInstanceOf(CommandExecutionError);
        expect(decodeNoId.hint).not.toContain('unknown');
        expect(relayError({ code: 'PAGE_LIMIT', pages: 3 }, 'grok bots')).toBeInstanceOf(CommandExecutionError);
    });
});

describe('runBotRelayInPage', () => {
    let handlers;
    let sockets;

    class FakeSocket {
        constructor(url) {
            this.url = url;
            this.sent = [];
            sockets.push(this);
            queueMicrotask(() => this.onopen?.());
        }

        send(data) {
            const frame = JSON.parse(data);
            this.sent.push(frame);
            queueMicrotask(() => handlers.onFrame(this, frame));
        }

        close() {
            this.closed = true;
        }

        deliver(frame) {
            this.onmessage?.({ data: JSON.stringify(frame) });
        }
    }

    const hello = { connection_id: 'c1', user_id: 'u1', supported_protocol_versions: ['1.0.0'], capabilities: [] };
    const encode = (entry) => Buffer.from(JSON.stringify(entry)).toString('base64');
    const task = (extra) => ({ requestTimeoutMs: 1000, maxPages: 10, tailSize: 200, topCursor: BOT_ARCHIVE_TOP_CURSOR, ...extra });

    function serve(rpc, helloFrame = hello) {
        handlers.onFrame = (socket, frame) => {
            if (frame.kind === 'bot_client') {
                socket.deliver(helloFrame);
                socket.deliver({ method: 'ping', ts_ms: 7 });
                return;
            }
            if (frame.jsonrpc) {
                const reply = rpc(frame);
                socket.deliver({ jsonrpc: '2.0', id: frame.id, ...reply });
            }
        };
    }

    beforeEach(() => {
        sockets = [];
        handlers = { onFrame: () => {} };
        vi.stubGlobal('WebSocket', FakeSocket);
        vi.stubGlobal('location', { host: 'sub.grok.com' });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('pins the relay host to grok.com, says hello, answers pings and lists agents', async () => {
        serve(() => ({ result: [{ id: BOT }] }));
        const result = await runBotRelayInPage('u 1', task({ type: 'agents' }));
        expect(result).toEqual({ ok: true, agents: [{ id: BOT }] });
        const [socket] = sockets;
        expect(socket.url).toBe('wss://grok.com/ws/bot/?uid=u%201');
        expect(socket.sent[0]).toEqual({ protocol_version: '1.0.0', kind: 'bot_client' });
        expect(socket.sent).toContainEqual({ method: 'pong', ts_ms: 7 });
        expect(socket.sent.find((f) => f.jsonrpc).params).toEqual({ agentId: '', name: 'listAgents', args: {} });
        expect(socket.closed).toBe(true);
    });

    it('reads the tail and pages the archive from the top until an empty page', async () => {
        const cursors = [];
        const firstPageResult = {
            entries: [{
                seq: '2',
                updatedSeq: '3',
                entryId: 'wire-b',
                body: encode({ id: 'b', kind: 'message', content: 'decoded', extra: {} }),
                wireEntryExtra: true,
            }],
            nextCursor: '0:1',
            pageExtra: { x: 1 },
        };
        const terminalPageResult = { entries: [], terminalExtra: true };
        serve((frame) => {
            if (frame.method === 'bot.command') return { result: { entries: [{ id: 'b' }] } };
            cursors.push(frame.params.cursor);
            if (frame.params.cursor === BOT_ARCHIVE_TOP_CURSOR) {
                return { result: firstPageResult };
            }
            return { result: terminalPageResult };
        });
        const result = await runBotRelayInPage('u', task({ type: 'transcript', agentId: BOT }));
        expect(result.ok).toBe(true);
        expect(result.tail).toEqual([{ id: 'b' }]);
        expect(result.archivePages).toEqual([[
            { seq: '2', updatedSeq: '3', entry: { id: 'b', kind: 'message', content: 'decoded', extra: {} } },
        ]]);
        expect(result.archiveWirePages).toEqual([firstPageResult, terminalPageResult]);
        expect(result.archiveWirePages[0]).toMatchObject({
            nextCursor: '0:1',
            pageExtra: { x: 1 },
        });
        expect(result.archiveWirePages[0].entries[0]).toMatchObject({
            seq: '2', updatedSeq: '3', entryId: 'wire-b', wireEntryExtra: true,
        });
        expect(result.archiveWirePages[1]).toEqual(terminalPageResult);
        expect(cursors).toEqual([BOT_ARCHIVE_TOP_CURSOR, '0:1']);
    });

    it('stops on a repeated archive cursor', async () => {
        serve((frame) => (frame.method === 'bot.command'
            ? { result: { entries: [] } }
            : { result: { entries: [{ seq: '1', body: encode({ id: 'a' }) }], nextCursor: BOT_ARCHIVE_TOP_CURSOR } }));
        const result = await runBotRelayInPage('u', task({ type: 'transcript', agentId: BOT }));
        expect(result).toMatchObject({ ok: false, code: 'CURSOR_REPEAT' });
    });

    it('reports RPC errors, protocol changes and early closes', async () => {
        serve(() => ({ error: { code: -32601, message: 'no' } }));
        expect(await runBotRelayInPage('u', task({ type: 'agents' }))).toMatchObject({ ok: false, code: 'RPC', method: 'bot.command' });

        serve(() => ({ result: [] }), { ...hello, supported_protocol_versions: ['2.0.0'] });
        expect(await runBotRelayInPage('u', task({ type: 'agents' }))).toMatchObject({ ok: false, code: 'PROTOCOL' });

        handlers.onFrame = (socket) => socket.onclose?.({ code: 4409, reason: 'replaced' });
        expect(await runBotRelayInPage('u', task({ type: 'agents' }))).toEqual({ ok: false, code: 'CLOSED', closeCode: 4409, reason: 'replaced' });
    });
});

describe('grok history CLI commands', () => {
    function getCommand(name) {
        const cmd = getRegistry().get(`grok/${name}`);
        expect(cmd?.func).toBeTypeOf('function');
        return cmd;
    }

    function createGrokPage({ fetchJson = vi.fn(), evaluate = vi.fn() } = {}) {
        return {
            fetchJson,
            goto: vi.fn(async () => {}),
            wait: vi.fn(async () => {}),
            evaluate: vi.fn(async (arg, ...rest) => {
                if (arg === 'window.location.href') return 'https://grok.com/';
                return evaluate(arg, ...rest);
            }),
        };
    }

    it('declares strictly snake_case columns for all four commands', () => {
        for (const name of ['conversations', 'transcript', 'bots', 'bot-transcript']) {
            const cmd = getCommand(name);
            expect(cmd.columns.length).toBeGreaterThan(0);
            for (const col of cmd.columns) {
                expect(col).toMatch(/^[a-z][a-z0-9_]*$/);
            }
            const rawArg = cmd.args.find((arg) => arg.name === 'raw');
            expect(rawArg).toMatchObject({ type: 'bool', default: false });
            expect(rawArg.help).toContain('-f json');
            expect(rawArg.help).toContain('jsonl');
            expect(rawArg.help).toContain('plain');
            expect(rawArg.help).toContain('yaml');
            expect(rawArg.help).toContain('table/md/csv');
        }
    });

    it('conversations returns snake_case rows matching declared columns and stops at limit', async () => {
        const cmd = getCommand('conversations');
        const page = createGrokPage({
            fetchJson: vi.fn()
                .mockResolvedValueOnce({
                    conversations: [
                        { conversationId: CONV, title: 'First', createTime: '2026-10-01T00:00:00Z', modifyTime: '2026-10-02T00:00:00Z', starred: true },
                        { conversationId: CONV.replace('7c', '8c'), title: 'Second' },
                    ],
                    nextPageToken: 'next-page',
                }),
        });
        const rows = await cmd.func(page, { limit: 1 });
        expect(rows).toHaveLength(1);
        expect(page.fetchJson).toHaveBeenCalledTimes(1);
        expect(Object.keys(rows[0]).sort()).toEqual([...cmd.columns].sort());
        expect(rows[0]).toMatchObject({
            index: 1, id: CONV, title: 'First', created_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-02T00:00:00.000Z', starred: true, temporary: false,
        });

        const emptyPage = createGrokPage({ fetchJson: vi.fn().mockResolvedValueOnce({ conversations: [] }) });
        await expect(cmd.func(emptyPage, { limit: 0 })).rejects.toBeInstanceOf(EmptyResultError);
    });

    it('transcript returns snake_case rows matching declared columns and rejects empty conversations', async () => {
        const cmd = getCommand('transcript');
        const page = createGrokPage({
            fetchJson: vi.fn(async (url) => {
                if (url.endsWith('/response-node')) {
                    return { responseNodes: [{ responseId: 'r1', sender: 'human' }] };
                }
                return {
                    responses: [{
                        responseId: 'r1',
                        parentResponseId: 'p0',
                        sender: 'human',
                        message: 'hello',
                        model: 'grok-4',
                        createTime: '2026-10-01T00:00:00Z',
                    }],
                };
            }),
        });
        const rows = await cmd.func(page, { id: `https://grok.com/c/${CONV}` });
        expect(rows).toHaveLength(1);
        expect(Object.keys(rows[0]).sort()).toEqual([...cmd.columns].sort());
        expect(rows[0]).toMatchObject({ index: 1, id: 'r1', parent_id: 'p0', role: 'user', text: 'hello' });

        const emptyPage = createGrokPage({
            fetchJson: vi.fn(async () => ({ responseNodes: [] })),
        });
        await expect(cmd.func(emptyPage, { id: CONV })).rejects.toBeInstanceOf(EmptyResultError);
    });

    it('bots returns snake_case rows matching declared columns and handles legacy session shape', async () => {
        const cmd = getCommand('bots');
        const page = createGrokPage({
            fetchJson: vi.fn().mockResolvedValueOnce({ user: { id: 'u-legacy' } }),
            evaluate: vi.fn().mockResolvedValueOnce({
                ok: true,
                agents: [{ id: BOT, name: 'Helper', isGroup: true, createdAt: 0, updatedAt: 1000, lastActivityAt: 2000 }],
            }),
        });
        const rows = await cmd.func(page, {});
        expect(rows).toHaveLength(1);
        expect(Object.keys(rows[0]).sort()).toEqual([...cmd.columns].sort());
        expect(rows[0]).toMatchObject({
            index: 1, id: BOT, name: 'Helper', is_group: true,
            created_at: '1970-01-01T00:00:00.000Z', updated_at: '1970-01-01T00:00:01.000Z', last_activity_at: '1970-01-01T00:00:02.000Z',
        });

        const emptyPage = createGrokPage({
            fetchJson: vi.fn().mockResolvedValueOnce({ session: { userId: 'u-1' } }),
            evaluate: vi.fn().mockResolvedValueOnce({ ok: true, agents: [] }),
        });
        await expect(cmd.func(emptyPage, {})).rejects.toBeInstanceOf(EmptyResultError);

        const badShapePage = createGrokPage({
            fetchJson: vi.fn().mockResolvedValueOnce({ session: { userId: 'u-1' } }),
            evaluate: vi.fn().mockResolvedValueOnce({ ok: true, agents: { not: 'an-array' } }),
        });
        await expect(cmd.func(badShapePage, {})).rejects.toBeInstanceOf(CommandExecutionError);
    });

    it('conversations raw returns untouched page bodies and preserves fetched pages at limit', async () => {
        const cmd = getCommand('conversations');
        const rawA = { conversationId: CONV, title: 'Raw A', unknown: { keep: true } };
        const rawB = { conversationId: CONV.replace('7c', '8c'), title: 'Raw B' };
        const rawC = { conversationId: CONV.replace('7c', '9c'), title: 'Raw C' };
        const page1 = { conversations: [rawA, rawB], nextPageToken: 't1', extraPageField: { keep: true } };
        const page2 = { conversations: [rawC], custom: 1 };
        const page = createGrokPage({ fetchJson: vi.fn().mockResolvedValueOnce(page1).mockResolvedValueOnce(page2) });
        const result = await cmd.func(page, { limit: 0, raw: true });
        expect(result).toEqual({ pages: [page1, page2] });
        expect(result).not.toHaveProperty('conversations');
        expect(result.pages[0]).toBe(page1);
        expect(result.pages[0].conversations[0]).toBe(rawA);
        expect(result.pages[0].nextPageToken).toBe('t1');
        expect(result.pages[0].extraPageField).toEqual({ keep: true });
        expect(page.fetchJson).toHaveBeenCalledTimes(2);
        for (const key of ['index', 'id', 'created_at', 'url']) {
            expect(result.pages[0].conversations[0]).not.toHaveProperty(key);
        }

        const limitedItems = [
            { conversationId: CONV },
            { conversationId: CONV.replace('7c', '8c') },
            { conversationId: CONV.replace('7c', '9c') },
        ];
        const limitedPageBody = { conversations: limitedItems, nextPageToken: 't1' };
        const limitedPage = createGrokPage({ fetchJson: vi.fn().mockResolvedValue(limitedPageBody) });
        const limited = await cmd.func(limitedPage, { limit: 2, raw: true });
        expect(limitedPage.fetchJson).toHaveBeenCalledTimes(1);
        expect(limited).toEqual({ pages: [limitedPageBody] });
        expect(limited.pages[0]).toBe(limitedPageBody);
        expect(limited.pages[0].conversations).toHaveLength(3);

        const emptyPage = createGrokPage({ fetchJson: vi.fn().mockResolvedValueOnce({ conversations: [] }) });
        await expect(cmd.func(emptyPage, { limit: 0, raw: true })).rejects.toBeInstanceOf(EmptyResultError);
        const repeatedPage = createGrokPage({ fetchJson: vi.fn().mockResolvedValue({ conversations: [], nextPageToken: 'same' }) });
        await expect(cmd.func(repeatedPage, { limit: 0, raw: true })).rejects.toBeInstanceOf(CommandExecutionError);
        const malformedPage = createGrokPage({ fetchJson: vi.fn().mockResolvedValue({ conversations: {} }) });
        await expect(cmd.func(malformedPage, { limit: 0, raw: true })).rejects.toBeInstanceOf(CommandExecutionError);
    });

    it('transcript raw returns untouched endpoint payloads without reordering responses', async () => {
        const cmd = getCommand('transcript');
        const rawNodes = Array.from({ length: 12 }, (_, i) => ({
            responseId: `r${i}`,
            sender: i % 2 ? 'assistant' : 'human',
            nodeExtra: { i },
        }));
        const responsesById = new Map(rawNodes.map((node, i) => [node.responseId, {
            responseId: node.responseId,
            message: `raw ${i}`,
            sender: i % 2 ? 'assistant' : 'human',
            customField: { i },
        }]));
        const treeBody = { responseNodes: rawNodes, extraTreeField: { keep: true } };
        const batchBodies = [];
        const page = createGrokPage({
            fetchJson: vi.fn(async (url, opts) => {
                if (url.endsWith('/response-node')) return treeBody;
                const batchBody = {
                    responses: opts.body.responseIds.map((id) => responsesById.get(id)).reverse(),
                    batchExtra: { ids: opts.body.responseIds },
                };
                batchBodies.push(batchBody);
                return batchBody;
            }),
        });
        const result = await cmd.func(page, { id: CONV, raw: true });
        expect(result).toEqual({
            conversationId: CONV,
            responseTree: treeBody,
            responseBatches: batchBodies,
        });
        expect(result.responseTree).toBe(treeBody);
        expect(result.responseTree.extraTreeField).toEqual({ keep: true });
        expect(result.responseBatches[0]).toBe(batchBodies[0]);
        expect(result.responseBatches[1]).toBe(batchBodies[1]);
        expect(result.responseBatches[0].responses.map((r) => r.responseId))
            .toEqual(rawNodes.slice(0, 10).map((n) => n.responseId).reverse());
        expect(result.responseBatches[1].responses.map((r) => r.responseId))
            .toEqual(rawNodes.slice(10).map((n) => n.responseId).reverse());
        expect(result.responseBatches[0].batchExtra).toEqual({
            ids: rawNodes.slice(0, 10).map((n) => n.responseId),
        });
        for (const key of ['steps', 'role', 'effort']) {
            expect(result.responseBatches[0].responses[0]).not.toHaveProperty(key);
        }
        expect(page.fetchJson).toHaveBeenCalledTimes(3);
        expect(page.fetchJson.mock.calls[1][1].body.responseIds)
            .toEqual(rawNodes.slice(0, 10).map((n) => n.responseId));
        expect(page.fetchJson.mock.calls[2][1].body.responseIds)
            .toEqual(rawNodes.slice(10).map((n) => n.responseId));

        const emptyPage = createGrokPage({ fetchJson: vi.fn(async () => ({ responseNodes: [] })) });
        await expect(cmd.func(emptyPage, { id: CONV, raw: true })).rejects.toBeInstanceOf(EmptyResultError);

        const missingPage = createGrokPage({
            fetchJson: vi.fn(async (url) => {
                if (url.endsWith('/response-node')) return { responseNodes: [{ responseId: 'r1' }, { responseId: 'r2' }] };
                return { responses: [{ responseId: 'r1' }] };
            }),
        });
        await expect(cmd.func(missingPage, { id: CONV, raw: true })).rejects.toBeInstanceOf(CommandExecutionError);

        const badNodePage = createGrokPage({ fetchJson: vi.fn(async () => ({ responseNodes: [{ sender: 'human' }] })) });
        await expect(cmd.func(badNodePage, { id: CONV, raw: true })).rejects.toBeInstanceOf(CommandExecutionError);

        const badBatchPage = createGrokPage({
            fetchJson: vi.fn(async (url) => {
                if (url.endsWith('/response-node')) return { responseNodes: [{ responseId: 'r1' }] };
                return { responses: {} };
            }),
        });
        await expect(cmd.func(badBatchPage, { id: CONV, raw: true })).rejects.toBeInstanceOf(CommandExecutionError);
    });

    it('bots raw returns untouched agent list without item-level validation', async () => {
        const cmd = getCommand('bots');
        const rawAgent = {
            id: BOT,
            name: 'Helper',
            description: 'Desc',
            isGroup: true,
            createdAt: 0,
            updatedAt: 1000,
            lastActivityAt: 2000,
            unknownField: { keep: true },
        };
        const page = createGrokPage({
            fetchJson: vi.fn().mockResolvedValueOnce({ session: { userId: 'u-1' } }),
            evaluate: vi.fn().mockResolvedValueOnce({ ok: true, agents: [rawAgent] }),
        });
        const result = await cmd.func(page, { raw: true });
        expect(result).toEqual({ agents: [rawAgent] });
        expect(result.agents[0]).toBe(rawAgent);
        expect(result.agents[0].createdAt).toBe(0);
        expect(result.agents[0].updatedAt).toBe(1000);
        for (const key of ['index', 'is_group', 'url']) {
            expect(result.agents[0]).not.toHaveProperty(key);
        }

        const oddAgent = { id: 'not-a-uuid', name: 'Raw only', createdAt: 0 };
        const oddPage = createGrokPage({
            fetchJson: vi.fn().mockResolvedValueOnce({ session: { userId: 'u-1' } }),
            evaluate: vi.fn().mockResolvedValueOnce({ ok: true, agents: [oddAgent] }),
        });
        const oddResult = await cmd.func(oddPage, { raw: true });
        expect(oddResult).toEqual({ agents: [oddAgent] });

        const emptyPage = createGrokPage({
            fetchJson: vi.fn().mockResolvedValueOnce({ session: { userId: 'u-1' } }),
            evaluate: vi.fn().mockResolvedValueOnce({ ok: true, agents: [] }),
        });
        await expect(cmd.func(emptyPage, { raw: true })).rejects.toBeInstanceOf(EmptyResultError);
    });

    it('bot-transcript raw returns untouched relay payload including wire pages', async () => {
        const cmd = getCommand('bot-transcript');
        const rawTail = { id: 'e2', kind: 'send-message', content: 'raw tail', customField: { x: 1 } };
        const rawArchiveEntry = {
            seq: '1',
            updatedSeq: '3',
            entry: { id: 'e1', kind: 'message', content: 'raw', customField: { x: 1 } },
        };
        const rawArchivePages = [[rawArchiveEntry]];
        const rawWireEntry = {
            seq: '1',
            updatedSeq: '3',
            entryId: 'wire-e1',
            body: 'YmFzZTY0',
            wireEntryExtra: true,
        };
        const rawWirePages = [
            { entries: [rawWireEntry], nextCursor: '0:1', pageExtra: { x: 1 } },
            { entries: [], terminalExtra: true },
        ];
        const page = createGrokPage({
            fetchJson: vi.fn().mockResolvedValueOnce({ session: { userId: 'u-1' } }),
            evaluate: vi.fn().mockResolvedValueOnce({
                ok: true,
                tail: [rawTail],
                archivePages: rawArchivePages,
                archiveWirePages: rawWirePages,
            }),
        });
        const result = await cmd.func(page, { id: BOT, raw: true });
        expect(result).toEqual({
            agentId: BOT,
            tail: [rawTail],
            archivePages: rawArchivePages,
            archiveWirePages: rawWirePages,
        });
        expect(result.tail[0]).toBe(rawTail);
        expect(result.archivePages[0][0].entry).toBe(rawArchiveEntry.entry);
        expect(result.archiveWirePages[0]).toBe(rawWirePages[0]);
        expect(result.archiveWirePages[0].entries[0]).toBe(rawWireEntry);
        expect(result.archiveWirePages[0]).toMatchObject({
            nextCursor: '0:1',
            pageExtra: { x: 1 },
        });
        expect(result.archiveWirePages[1]).toEqual({ entries: [], terminalExtra: true });
        for (const key of ['role', 'text', 'request_id', 'extras', 'index']) {
            expect(result.tail[0]).not.toHaveProperty(key);
        }

        const dupTail = { id: 'dup', kind: 'message', content: 'tail', entryVersion: 1 };
        const dupArchive = { seq: '1', updatedSeq: '1', entry: { id: 'dup', kind: 'message', content: 'archive' } };
        const dupWirePage = { entries: [], dupPage: true };
        const dupPage = createGrokPage({
            fetchJson: vi.fn().mockResolvedValueOnce({ session: { userId: 'u-1' } }),
            evaluate: vi.fn().mockResolvedValueOnce({
                ok: true,
                tail: [dupTail],
                archivePages: [[dupArchive]],
                archiveWirePages: [dupWirePage],
            }),
        });
        const dupResult = await cmd.func(dupPage, { id: BOT, raw: true });
        expect(dupResult).toEqual({
            agentId: BOT,
            tail: [dupTail],
            archivePages: [[dupArchive]],
            archiveWirePages: [dupWirePage],
        });

        const emptyPage = createGrokPage({
            fetchJson: vi.fn().mockResolvedValueOnce({ session: { userId: 'u-1' } }),
            evaluate: vi.fn().mockResolvedValueOnce({
                ok: true,
                tail: [],
                archivePages: [],
                archiveWirePages: [{ entries: [] }],
            }),
        });
        await expect(cmd.func(emptyPage, { id: BOT, raw: true })).rejects.toBeInstanceOf(EmptyResultError);

        for (const malformed of [
            { ok: true, tail: {}, archivePages: [], archiveWirePages: [] },
            { ok: true, tail: [], archivePages: {}, archiveWirePages: [] },
            { ok: true, tail: [], archivePages: [{}], archiveWirePages: [] },
            { ok: true, tail: [], archivePages: [], archiveWirePages: undefined },
            { ok: true, tail: [], archivePages: [], archiveWirePages: {} },
            { ok: true, tail: [], archivePages: [], archiveWirePages: [null] },
            { ok: true, tail: [], archivePages: [], archiveWirePages: ['not-object'] },
            { ok: true, tail: [], archivePages: [], archiveWirePages: [[]] },
        ]) {
            const badPage = createGrokPage({
                fetchJson: vi.fn().mockResolvedValueOnce({ session: { userId: 'u-1' } }),
                evaluate: vi.fn().mockResolvedValueOnce(malformed),
            });
            await expect(cmd.func(badPage, { id: BOT, raw: true })).rejects.toBeInstanceOf(CommandExecutionError);
        }
    });

    it('documents raw mode for all four API-backed Grok commands', () => {
        const docs = readFileSync(new URL('../../docs/adapters/browser/grok.md', import.meta.url), 'utf8');
        for (const example of [
            'opencli grok conversations --raw true -f json',
            'opencli grok transcript 7c4197f2-10a1-4ebb-a84a-fea89f4f1d06 --raw true -f json',
            'opencli grok bots --raw true -f json',
            'opencli grok bot-transcript 0e3b9a52-6d4f-4c1e-8a27-93f5b1c0d6e4 --raw true -f json',
        ]) {
            expect(docs).toContain(example);
        }
        for (const shape of [
            '{pages}',
            '{conversationId, responseTree, responseBatches}',
            '{agents}',
            '{agentId, tail, archivePages, archiveWirePages}',
        ]) {
            expect(docs).toContain(shape);
        }
        for (const field of ['responseTree', 'responseBatches', 'archiveWirePages', 'entryId', 'nextCursor', 'body']) {
            expect(docs).toContain(field);
        }
        expect(docs).not.toContain('{conversations, pages}');
        expect(docs).not.toContain('{conversationId, nodes, responses}');
        expect(docs).not.toContain('wire-level base64 envelopes and `nextCursor` are not exposed');
        expect(docs).toMatch(/preserve the raw payload verbatim/i);
        expect(docs).toMatch(/-f plain` \/ `-f yaml` print all keys/i);
        expect(docs).toMatch(/-f table` \/ `-f md` \/ `-f csv` are not intended for raw payloads/i);
        expect(docs).toMatch(/never slices raw pages/i);
        expect(docs).toMatch(/item-level.*validation is skipped/i);
        expect(docs).toMatch(/untruncated/i);
        expect(docs).toMatch(/empty-result errors still apply/i);
        expect(docs).toMatch(/columns-cover-all-keys convention/i);
    });

    it('bot-transcript returns snake_case rows matching declared columns and rejects empty transcripts', async () => {
        const cmd = getCommand('bot-transcript');
        const page = createGrokPage({
            fetchJson: vi.fn().mockResolvedValueOnce({ session: { userId: 'u-1' } }),
            evaluate: vi.fn().mockResolvedValueOnce({
                ok: true,
                tail: [{ id: 'e2', kind: 'send-message', message: { type: 'text', content: 'hi' }, timestampMs: 1000, requestId: 'req1', entryVersion: 2, replyTo: 'e1' }],
                archivePages: [[{ seq: '1', updatedSeq: '1', entry: { id: 'e1', kind: 'message', role: 'user', content: 'yo', timestampMs: 0 } }]],
            }),
        });
        const rows = await cmd.func(page, { id: `https://grok.com/bot/${BOT}` });
        expect(rows).toHaveLength(2);
        expect(Object.keys(rows[0]).sort()).toEqual([...cmd.columns].sort());
        expect(Object.keys(rows[1]).sort()).toEqual([...cmd.columns].sort());
        expect(rows[1]).toMatchObject({
            index: 2, id: 'e2', kind: 'send-message', type: 'text', role: 'assistant', text: 'hi',
            request_id: 'req1', entry_version: 2, reply_to: 'e1',
        });

        const emptyPage = createGrokPage({
            fetchJson: vi.fn().mockResolvedValueOnce({ session: { userId: 'u-1' } }),
            evaluate: vi.fn().mockResolvedValueOnce({ ok: true, tail: [], archivePages: [] }),
        });
        await expect(cmd.func(emptyPage, { id: BOT })).rejects.toBeInstanceOf(EmptyResultError);
    });
});
