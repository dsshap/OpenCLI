import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEvaluateExpression } from '@jackwener/opencli/browser/utils';
import { getRegistry, Strategy } from '@jackwener/opencli/registry';
import {
  ArgumentError,
  AuthRequiredError,
  CommandExecutionError,
  EmptyResultError,
  LoginWallError,
} from '@jackwener/opencli/errors';
import {
  CLAUDE_LOGIN_HINT,
  MAX_TRANSCRIPT_RESPONSE_BYTES,
  ROOT_PARENT_SENTINEL,
  normalizeTranscriptRows,
} from './history-api.js';
import './conversations.js';
import './transcript.js';

const fixtureUrl = (name) => new URL(`./__fixtures__/${name}`, import.meta.url);
const readFixture = (name) => readFileSync(fixtureUrl(name), 'utf8');
const readJson = (name) => JSON.parse(readFixture(name));

const organizations = readJson('organizations.json');
const orgUuid = organizations[1].uuid;
const account = readJson('account.json');
const cookies = readJson('cookies.json');
const page1 = readJson('conversations-page-1.json');
const page2 = readJson('conversations-page-2.json');
const emptyPage = readJson('conversations-page-empty.json');
const transcriptFixture = readJson('transcript-tree.json');
const liveListFixture = readJson('conversations-live-shape-page.json');
const liveTranscriptFixture = readJson('transcript-live-shape.json');
const emptyTranscriptFixture = readJson('transcript-empty.json');
const challengeHtml = readFixture('challenge-page.html');

const conversationsCommand = () => getRegistry().get('claude/conversations');
const transcriptCommand = () => getRegistry().get('claude/transcript');
const listPath = (offset) => `/api/organizations/${orgUuid}/chat_conversations?limit=50&offset=${offset}`;
const transcriptPath = (id = transcriptFixture.uuid) => `/api/organizations/${orgUuid}/chat_conversations/${id}`;

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function chunkedTextResponse(
  text,
  { chunkSize = 5, status = 403, contentType = 'application/json', contentLength = 100000 } = {},
) {
  const encoder = new TextEncoder();
  const encoded = encoder.encode(text);
  const chunks = [];
  for (let i = 0; i < encoded.length; i += chunkSize) {
    chunks.push(encoded.slice(i, i + chunkSize));
  }
  let index = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(chunks[index++]);
      else controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: {
      'content-type': contentType,
      'content-length': String(contentLength),
    },
  });
}

function stubFetch(handler) {
  const fn = vi.fn(handler);
  vi.stubGlobal('fetch', fn);
  return fn;
}

function stubClaudeRoute({
  orgsResponse = () => jsonResponse(organizations),
  accountResponse = () => jsonResponse(account),
  listResponse = null,
  transcriptResponse = null,
} = {}) {
  const urls = [];
  const fetchFn = stubFetch((input) => {
    const url = String(input);
    urls.push(url);
    if (url === '/api/organizations') return orgsResponse(url);
    if (url === '/api/account') return accountResponse(url);
    if (url.startsWith(`/api/organizations/${orgUuid}/chat_conversations?`)) {
      if (listResponse) return listResponse(url);
      if (url === listPath(0)) return jsonResponse(page1);
      if (url === listPath(3)) return jsonResponse(page2);
      if (url === listPath(5)) return jsonResponse(emptyPage);
      throw new Error(`unexpected list url ${url}`);
    }
    if (url === transcriptPath()) {
      if (transcriptResponse) return transcriptResponse(url);
      return jsonResponse(transcriptFixture);
    }
    if (url === transcriptPath(liveTranscriptFixture.uuid)) {
      if (transcriptResponse) return transcriptResponse(url);
      return jsonResponse(liveTranscriptFixture);
    }
    if (url === transcriptPath(emptyTranscriptFixture.uuid)) {
      if (transcriptResponse) return transcriptResponse(url);
      return jsonResponse(emptyTranscriptFixture);
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  return { fetchFn, urls };
}

function makePage({ origin = 'https://claude.ai', cookiesData = cookies, evaluateImpl } = {}) {
  const calls = { evaluate: [], goto: [], wait: [], getCookies: [] };
  return {
    calls,
    async evaluate(fnOrString, ...args) {
      calls.evaluate.push({ fnOrString, args });
      if (evaluateImpl) return evaluateImpl(fnOrString, ...args);
      if (fnOrString === 'location.origin') return origin;
      if (typeof fnOrString === 'function') {
        const expr = buildEvaluateExpression(fnOrString, args);
        return new Function(`return (${expr});`)();
      }
      throw new Error(`unexpected evaluate input: ${String(fnOrString)}`);
    },
    async goto(url) {
      calls.goto.push(url);
    },
    async wait(seconds) {
      calls.wait.push(seconds);
    },
    async getCookies(opts) {
      calls.getCookies.push(opts);
      return cookiesData;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('claude API-backed history commands', () => {
  it('registers conversations and transcript with expected metadata and columns', () => {
    const conversations = conversationsCommand();
    const transcript = transcriptCommand();
    expect(conversations).toBeTruthy();
    expect(transcript).toBeTruthy();

    for (const [command, name] of [[conversations, 'conversations'], [transcript, 'transcript']]) {
      expect(command.site).toBe('claude');
      expect(command.name).toBe(name);
      expect(command.access).toBe('read');
      expect(command.strategy).toBe(Strategy.COOKIE);
      expect(command.browser).toBe(true);
      expect(command.siteSession).toBe('persistent');
      expect(command.navigateBefore).toBe(false);
      expect(command.description).toBeTruthy();
      expect(command.example).toBeTruthy();
      for (const column of command.columns) {
        expect(column).toMatch(/^[a-z][a-z0-9_]*$/);
      }
    }

    expect(conversations.args.find((arg) => arg.name === 'limit')).toMatchObject({
      type: 'int',
      default: 0,
    });
    expect(transcript.args.find((arg) => arg.name === 'id')).toMatchObject({
      positional: true,
      required: true,
    });
    expect(transcript.args.find((arg) => arg.name === 'raw')).toMatchObject({
      type: 'bool',
      default: false,
    });
    expect([...conversations.columns].sort()).toEqual([
      'created_at', 'extras', 'id', 'index', 'project_uuid', 'starred',
      'temporary', 'title', 'updated_at', 'url',
    ]);
    expect([...transcript.columns].sort()).toEqual([
      'attachments', 'blocks', 'conversation_id', 'created_at',
      'current_leaf_message_uuid', 'extras', 'files', 'id', 'index',
      'is_current_leaf', 'model', 'on_active_path', 'parent_id', 'role',
      'sender', 'text', 'updated_at',
    ]);
  });

  it('lists conversations from fixtures and respects limits and defaults', async () => {
    const { urls } = stubClaudeRoute();
    const page = makePage();
    const rows = await conversationsCommand().func(page, { limit: 0 });
    expect(urls).toEqual([
      '/api/organizations',
      '/api/account',
      listPath(0),
      listPath(3),
      listPath(5),
    ]);
    expect(rows).toHaveLength(5);
    expect(rows.map((row) => row.id)).toEqual([...page1, ...page2].map((item) => item.uuid));
    expect(rows[0]).toMatchObject({
      index: 1,
      id: page1[0].uuid,
      title: 'Synthetic project conversation',
      project_uuid: 'd1000000-0000-4000-8000-000000000001',
      starred: true,
      temporary: false,
      url: `https://claude.ai/chat/${page1[0].uuid}`,
      extras: { platform: 'web' },
    });
    expect(rows[1].extras).toEqual({ is_archived: false });
    expect(rows[2]).toMatchObject({ title: null, temporary: true, extras: null });
    expect([...conversationsCommand().columns].sort()).toEqual(Object.keys(rows[0]).sort());

    const { urls: limitUrls } = stubClaudeRoute();
    const limited = await conversationsCommand().func(makePage(), { limit: 2 });
    expect(limited).toHaveLength(2);
    expect(limitUrls.filter((url) => url.includes('/chat_conversations?'))).toEqual([listPath(0)]);

    const { urls: fourUrls } = stubClaudeRoute();
    const fourRows = await conversationsCommand().func(makePage(), { limit: 4 });
    expect(fourRows).toHaveLength(4);
    expect(fourUrls.filter((url) => url.includes('/chat_conversations?'))).toEqual([
      listPath(0), listPath(3),
    ]);
    expect(fourUrls).not.toContain(listPath(5));
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual([...conversationsCommand().columns].sort());
    }
    for (const row of fourRows) {
      expect(Object.keys(row).sort()).toEqual([...conversationsCommand().columns].sort());
    }

    const { urls: defaultUrls } = stubClaudeRoute();
    const defaulted = await conversationsCommand().func(makePage(), {});
    expect(defaulted).toHaveLength(5);
    expect(defaultUrls.filter((url) => url.includes('/chat_conversations?'))).toEqual([
      listPath(0), listPath(3), listPath(5),
    ]);

    for (const bad of [-1, '   ', true]) {
      const { fetchFn } = stubClaudeRoute();
      const error = await conversationsCommand().func(makePage(), { limit: bad }).catch((err) => err);
      expect(error).toBeInstanceOf(ArgumentError);
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });

  it('maps conversations auth, challenge, empty, malformed, and rate-limit errors', async () => {
    for (const status of [401, 403]) {
      stubClaudeRoute({ accountResponse: () => jsonResponse({ error: 'auth' }, status) });
      const error = await conversationsCommand().func(makePage(), { limit: 1 }).catch((err) => err);
      expect(error).toBeInstanceOf(AuthRequiredError);
      expect(error.hint).toBe(CLAUDE_LOGIN_HINT);
    }
    for (const status of [401, 403]) {
      stubClaudeRoute({ listResponse: () => jsonResponse({ error: 'auth' }, status) });
      const error = await conversationsCommand().func(makePage(), { limit: 1 }).catch((err) => err);
      expect(error).toBeInstanceOf(AuthRequiredError);
      expect(error.hint).toBe(CLAUDE_LOGIN_HINT);
    }

    stubClaudeRoute({
      accountResponse: () => new Response(challengeHtml, {
        status: 403,
        headers: { 'content-type': 'text/html' },
      }),
    });
    let error = await conversationsCommand().func(makePage(), { limit: 1 }).catch((err) => err);
    expect(error).toBeInstanceOf(LoginWallError);

    stubClaudeRoute({
      listResponse: () => new Response(challengeHtml, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    });
    error = await conversationsCommand().func(makePage(), { limit: 1 }).catch((err) => err);
    expect(error).toBeInstanceOf(LoginWallError);

    stubClaudeRoute({
      listResponse: () => new Response(challengeHtml, {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
    });
    error = await conversationsCommand().func(makePage(), { limit: 1 }).catch((err) => err);
    expect(error).toBeInstanceOf(LoginWallError);

    for (const badAccount of [[], 'str', null]) {
      stubClaudeRoute({ accountResponse: () => jsonResponse(badAccount) });
      error = await conversationsCommand().func(makePage(), { limit: 1 }).catch((err) => err);
      expect(error).toBeInstanceOf(CommandExecutionError);
      expect(error.message).toContain('malformed payload');
    }

    stubClaudeRoute({ listResponse: () => jsonResponse(emptyPage) });
    error = await conversationsCommand().func(makePage(), { limit: 1 }).catch((err) => err);
    expect(error).toBeInstanceOf(EmptyResultError);

    stubClaudeRoute({ listResponse: () => jsonResponse({ detail: 'not a list' }) });
    error = await conversationsCommand().func(makePage(), { limit: 1 }).catch((err) => err);
    expect(error).toBeInstanceOf(CommandExecutionError);
    expect(error.message).toContain('malformed payload');

    stubClaudeRoute({
      listResponse: () => new Response(JSON.stringify({ error: 'slow down' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '30' },
      }),
    });
    error = await conversationsCommand().func(makePage(), { limit: 1 }).catch((err) => err);
    expect(error).toBeInstanceOf(CommandExecutionError);
    expect(error.retryAfter).toBe('30');
  });

  it('returns normalized transcript rows preserving branches, blocks, and leaf markers', async () => {
    const { urls } = stubClaudeRoute();
    const rows = await transcriptCommand().func(makePage(), { id: transcriptFixture.uuid });
    expect(urls).toEqual([
      '/api/organizations',
      '/api/account',
      transcriptPath(),
    ]);
    expect(rows).toHaveLength(7);
    expect(rows.map((row) => row.id))
      .toEqual(transcriptFixture.chat_messages.map((message) => message.uuid));
    expect(rows.map((row) => row.parent_id))
      .toEqual(transcriptFixture.chat_messages.map((message) => message.parent_message_uuid));
    expect(rows.map((row) => row.role))
      .toEqual(['user', 'assistant', 'user', 'assistant', 'assistant', 'user', 'assistant']);
    expect(rows.map((row) => row.on_active_path))
      .toEqual([true, true, true, false, true, true, true]);
    expect(rows.map((row) => row.is_current_leaf))
      .toEqual([false, false, false, false, false, false, true]);
    expect(rows.every((row) => row.current_leaf_message_uuid === transcriptFixture.current_leaf_message_uuid))
      .toBe(true);
    expect(rows.every((row) => row.conversation_id === transcriptFixture.uuid)).toBe(true);
    expect(rows[3].on_active_path).toBe(false);

    expect(rows[1].blocks[0]).toMatchObject({
      type: 'thinking',
      thinking: 'Synthetic reasoning step.',
      signature: 'synthetic-signature-0001',
    });
    expect(rows[1].blocks[1]).toMatchObject({ type: 'text' });
    expect(rows[1].blocks[2]).toMatchObject({
      type: 'tool_use',
      id: 'toolu_synthetic_0001',
      name: 'web_search',
      input: { query: 'synthetic' },
    });
    expect(rows[2].blocks[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'toolu_synthetic_0001',
      is_error: false,
    });
    expect(rows[6].blocks[1]).toEqual({
      type: 'synthetic_extension',
      extras: { payload: { note: 'unknown content block type' } },
    });
    expect(rows[0].attachments).toEqual(transcriptFixture.chat_messages[0].attachments);
    expect(rows[0].files).toEqual(transcriptFixture.chat_messages[0].files);
    expect(rows[0].extras).toEqual({ x_client_version: 'synthetic-1.0' });
    expect(rows[6].extras).toEqual({ x_provider_flag: true });
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual([...transcriptCommand().columns].sort());
    }
    const inactiveRow = rows.find((row) => row.id === 'e0000000-0000-4000-8000-000000000004');
    expect(inactiveRow).toMatchObject({
      parent_id: 'e0000000-0000-4000-8000-000000000003',
      on_active_path: false,
      is_current_leaf: false,
    });
    const leafRow = rows.find((row) => row.id === transcriptFixture.current_leaf_message_uuid);
    expect(leafRow.is_current_leaf).toBe(true);
    for (const key of ['title', 'project_uuid', 'starred', 'temporary', 'platform_metadata']) {
      expect(rows[0]).not.toHaveProperty(key);
    }
    expect([...transcriptCommand().columns].sort()).toEqual(Object.keys(rows[0]).sort());
    const moduleRows = normalizeTranscriptRows(transcriptFixture);
    expect(rows.map((row) => {
      const { conversation_id, is_current_leaf, current_leaf_message_uuid, ...rest } = row;
      return rest;
    })).toEqual(moduleRows);

    const { urls: urlUrls } = stubClaudeRoute();
    const urlRows = await transcriptCommand().func(makePage(), {
      id: `https://claude.ai/chat/${transcriptFixture.uuid}`,
    });
    expect(urlUrls).toEqual(['/api/organizations', '/api/account', transcriptPath()]);
    expect(urlRows).toEqual(rows);

    for (const bad of [
      `https://www.claude.ai/chat/${transcriptFixture.uuid}`,
      `https://claude.ai:443/chat/${transcriptFixture.uuid}`,
      `https://claude.ai/chat/${transcriptFixture.uuid}?x=1`,
      `https://example.com/chat/${transcriptFixture.uuid}`,
    ]) {
      const { fetchFn } = stubClaudeRoute();
      const error = await transcriptCommand().func(makePage(), { id: bad }).catch((err) => err);
      expect(error).toBeInstanceOf(ArgumentError);
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });

  it('returns untouched provider JSON in raw transcript mode, returns empty raw transcripts, and rejects malformed transcripts', async () => {
    const { urls } = stubClaudeRoute();
    const raw = await transcriptCommand().func(makePage(), {
      id: transcriptFixture.uuid,
      raw: true,
    });
    expect(raw).toEqual(transcriptFixture);
    expect(Object.keys(raw).sort()).toEqual(Object.keys(transcriptFixture).sort());
    expect(raw).not.toHaveProperty('messages');
    expect(raw).toMatchObject({
      uuid: transcriptFixture.uuid,
      name: transcriptFixture.name,
      platform_metadata: transcriptFixture.platform_metadata,
    });
    expect(raw).toHaveProperty('chat_messages');
    expect(raw.chat_messages[0].x_client_version).toBe('synthetic-1.0');
    expect(raw.chat_messages[6].x_provider_flag).toBe(true);
    expect(raw.chat_messages[6].content).toContainEqual({
      type: 'synthetic_extension',
      payload: { note: 'unknown content block type' },
    });
    for (const key of [
      'conversation_id', 'index', 'blocks', 'is_current_leaf', 'on_active_path', 'extras',
    ]) {
      expect(raw).not.toHaveProperty(key);
    }
    expect(JSON.parse(JSON.stringify(raw))).toEqual(transcriptFixture);
    expect(urls).toEqual(['/api/organizations', '/api/account', transcriptPath()]);

    const { urls: emptyRawUrls } = stubClaudeRoute();
    const emptyRaw = await transcriptCommand().func(makePage(), {
      id: emptyTranscriptFixture.uuid,
      raw: true,
    });
    expect(emptyRaw).toEqual(emptyTranscriptFixture);
    expect(Object.keys(emptyRaw).sort()).toEqual(Object.keys(emptyTranscriptFixture).sort());
    expect(emptyRaw).not.toHaveProperty('messages');
    expect(emptyRaw.chat_messages).toEqual([]);
    expect(Object.hasOwn(emptyRaw, 'current_leaf_message_uuid')).toBe(false);
    expect(emptyRaw).not.toHaveProperty('current_leaf_message_uuid');
    expect(JSON.parse(JSON.stringify(emptyRaw))).toEqual(emptyTranscriptFixture);
    expect(emptyRawUrls).toEqual([
      '/api/organizations',
      '/api/account',
      transcriptPath(emptyTranscriptFixture.uuid),
    ]);

    const nullLeafEmpty = {
      ...structuredClone(emptyTranscriptFixture),
      current_leaf_message_uuid: null,
    };
    stubClaudeRoute({ transcriptResponse: () => jsonResponse(nullLeafEmpty) });
    const nullLeafRaw = await transcriptCommand().func(makePage(), {
      id: emptyTranscriptFixture.uuid,
      raw: true,
    });
    expect(nullLeafRaw).toEqual(nullLeafEmpty);
    expect(nullLeafRaw.chat_messages).toEqual([]);
    expect(nullLeafRaw.current_leaf_message_uuid).toBeNull();

    for (const empty of [emptyTranscriptFixture, nullLeafEmpty]) {
      for (const rawMode of [false, true]) {
        stubClaudeRoute({ transcriptResponse: () => jsonResponse(empty) });
        const result = await transcriptCommand().func(makePage(), {
          id: emptyTranscriptFixture.uuid,
          raw: rawMode,
        }).catch((err) => err);
        if (rawMode) {
          expect(result).toEqual(empty);
        } else {
          expect(result).toBeInstanceOf(EmptyResultError);
        }
      }
    }

    const malformedCases = [
      { ...transcriptFixture, chat_messages: {} },
      { ...emptyTranscriptFixture, current_leaf_message_uuid: 'e0000000-0000-4000-8000-000000000001' },
    ];
    for (const malformed of malformedCases) {
      for (const rawMode of [false, true]) {
        stubClaudeRoute({ transcriptResponse: () => jsonResponse(malformed) });
        const error = await transcriptCommand().func(makePage(), {
          id: malformed === malformedCases[0] ? transcriptFixture.uuid : emptyTranscriptFixture.uuid,
          raw: rawMode,
        }).catch((err) => err);
        expect(error).toBeInstanceOf(CommandExecutionError);
      }
    }
  });

  it('maps transcript errors and oversized responses to typed errors', async () => {
    stubClaudeRoute({ transcriptResponse: () => jsonResponse({ error: 'not found' }, 404) });
    let error = await transcriptCommand().func(makePage(), {
      id: transcriptFixture.uuid,
    }).catch((err) => err);
    expect(error).toBeInstanceOf(EmptyResultError);
    expect(error.hint).toContain(transcriptFixture.uuid);

    for (const status of [401, 403]) {
      stubClaudeRoute({ transcriptResponse: () => jsonResponse({ error: 'auth' }, status) });
      error = await transcriptCommand().func(makePage(), {
        id: transcriptFixture.uuid,
      }).catch((err) => err);
      expect(error).toBeInstanceOf(AuthRequiredError);
      expect(error.hint).toBe(CLAUDE_LOGIN_HINT);
    }

    stubClaudeRoute({
      transcriptResponse: () => new Response(challengeHtml, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    });
    error = await transcriptCommand().func(makePage(), {
      id: transcriptFixture.uuid,
    }).catch((err) => err);
    expect(error).toBeInstanceOf(LoginWallError);

    stubClaudeRoute({
      transcriptResponse: () => new Response(challengeHtml, {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
    });
    error = await transcriptCommand().func(makePage(), {
      id: transcriptFixture.uuid,
    }).catch((err) => err);
    expect(error).toBeInstanceOf(LoginWallError);

    stubClaudeRoute({
      transcriptResponse: () => new Response(JSON.stringify({ error: 'slow down' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '30' },
      }),
    });
    error = await transcriptCommand().func(makePage(), {
      id: transcriptFixture.uuid,
    }).catch((err) => err);
    expect(error).toBeInstanceOf(CommandExecutionError);
    expect(error.retryAfter).toBe('30');

    stubClaudeRoute();
    const tooLargePage = makePage({
      evaluateImpl: (fnOrString, ...args) => {
        if (fnOrString === 'location.origin') return 'https://claude.ai';
        if (args[0] === transcriptPath()) {
          return {
            kind: 'too-large',
            status: 200,
            url: args[0],
            contentType: 'application/json',
            bytes: 30,
            maxBytes: MAX_TRANSCRIPT_RESPONSE_BYTES,
          };
        }
        const expr = buildEvaluateExpression(fnOrString, args);
        return new Function(`return (${expr});`)();
      },
    });
    error = await transcriptCommand().func(tooLargePage, {
      id: transcriptFixture.uuid,
    }).catch((err) => err);
    expect(error).toBeInstanceOf(CommandExecutionError);
    expect(`${error.message} ${error.hint}`).toMatch(/size limit|exceeds/i);

    const { fetchFn } = stubClaudeRoute();
    error = await transcriptCommand().func(makePage(), {}).catch((err) => err);
    expect(error).toBeInstanceOf(ArgumentError);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('classifies oversized transcript responses by HTML/HTTP precedence before the size cap', async () => {
    const hugeLength = String(MAX_TRANSCRIPT_RESPONSE_BYTES + 1);
    const oversized = (body, {
      status = 200,
      contentType = 'application/json',
      headers = {},
    } = {}) => new Response(body, {
      status,
      headers: {
        'content-type': contentType,
        'content-length': hugeLength,
        ...headers,
      },
    });

    stubClaudeRoute({
      transcriptResponse: () => oversized(JSON.stringify(transcriptFixture)),
    });
    let error = await transcriptCommand().func(makePage(), {
      id: transcriptFixture.uuid,
    }).catch((err) => err);
    expect(error).toBeInstanceOf(CommandExecutionError);
    expect(`${error.message} ${error.hint}`).toMatch(/size limit|exceeds/i);

    stubClaudeRoute({
      transcriptResponse: () => oversized(JSON.stringify(transcriptFixture)),
    });
    error = await transcriptCommand().func(makePage(), {
      id: transcriptFixture.uuid,
      raw: true,
    }).catch((err) => err);
    expect(error).toBeInstanceOf(CommandExecutionError);
    expect(`${error.message} ${error.hint}`).toMatch(/size limit|exceeds/i);

    for (const status of [401, 403]) {
      stubClaudeRoute({
        transcriptResponse: () => oversized(JSON.stringify({ error: 'auth' }), { status }),
      });
      error = await transcriptCommand().func(makePage(), {
        id: transcriptFixture.uuid,
      }).catch((err) => err);
      expect(error).toBeInstanceOf(AuthRequiredError);
      expect(error.hint).toBe(CLAUDE_LOGIN_HINT);
    }

    for (const contentType of ['text/html', 'application/json']) {
      stubClaudeRoute({
        transcriptResponse: () => oversized(challengeHtml, { status: 403, contentType }),
      });
      error = await transcriptCommand().func(makePage(), {
        id: transcriptFixture.uuid,
      }).catch((err) => err);
      expect(error).toBeInstanceOf(LoginWallError);
    }
  });

  it('classifies chunk-split transcript challenge bodies as LoginWallError', async () => {
    const body = `${challengeHtml}${'x'.repeat(200)}`;
    stubClaudeRoute({
      transcriptResponse: () => chunkedTextResponse(body, {
        chunkSize: 5,
        status: 403,
        contentType: 'application/json',
        contentLength: 100000,
      }),
    });
    const error = await transcriptCommand().func(makePage(), {
      id: transcriptFixture.uuid,
    }).catch((err) => err);
    expect(error).toBeInstanceOf(LoginWallError);
    expect(error.bodyPreview).toBe(body.trimStart().slice(0, 100));
  });

  it('documents raw-mode format limits and the normalized metadata boundary', () => {
    const rawArg = transcriptCommand().args.find((arg) => arg.name === 'raw');
    expect(rawArg.help).toContain('-f json/jsonl');
    expect(rawArg.help).toContain('-f plain/yaml');
    expect(rawArg.help).toContain('all keys');
    expect(rawArg.help).toContain('-f table/md/csv');
    expect(rawArg.help).toContain('normalized columns');

    const contractText = readFileSync(
      new URL('../../docs/design/claude-history-api-contract.md', import.meta.url),
      'utf8',
    );
    const claudeDocText = readFileSync(
      new URL('../../docs/adapters/browser/claude.md', import.meta.url),
      'utf8',
    );
    for (const text of [contractText, claudeDocText]) {
      expect(text).toContain('-f json');
      expect(text).toContain('-f jsonl');
      expect(text).toContain('verbatim');
      expect(text).toContain('-f plain');
      expect(text).toContain('-f yaml');
      expect(text).toMatch(/all\s+raw keys|print every raw key/i);
      expect(text).toContain('-f table');
      expect(text).toContain('-f md');
      expect(text).toContain('-f csv');
      expect(text).toContain('omit raw keys not in `columns`');
      expect(text).toContain('chat_messages');
      expect(text).toMatch(/do not repeat\s+conversation-level metadata/i);
      expect(text).toMatch(/overstated/i);
      expect(text).toMatch(/understated/i);
      expect(text).toMatch(/streaming byte counter/i);
      expect(text).toMatch(/chunk-split/i);
    }
    expect(contractText).toMatch(/intentional\s+columns exemption[\s\S]*clis\/claude\/transcript\.js/i);
    expect(contractText).toMatch(/bounded-prefix exception/i);
    expect(contractText).toMatch(/8192/);
    expect(contractText).toMatch(/attachments/);
    expect(contractText).toMatch(/index/);
    expect(claudeDocText).toMatch(/bounded-prefix/i);
    expect(claudeDocText).toMatch(/attachments/);
  });

  it('normalizes live-shape conversation lists and preserves live transcript raw mode', async () => {
    const liveListRaw = structuredClone(liveListFixture);
    stubClaudeRoute({
      listResponse: (url) => {
        if (url === listPath(0)) return jsonResponse(liveListFixture);
        if (url === listPath(liveListFixture.length)) return jsonResponse(emptyPage);
        throw new Error(`unexpected list url ${url}`);
      },
    });
    const rows = await conversationsCommand().func(makePage(), { limit: 2 });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      index: 1,
      id: 'c0000000-0000-4000-8000-000000000010',
      title: 'Synthetic live-shape conversation',
      project_uuid: 'd1000000-0000-4000-8000-000000000010',
      starred: true,
      temporary: false,
      url: 'https://claude.ai/chat/c0000000-0000-4000-8000-000000000010',
    });
    expect(rows[0].extras).toMatchObject({
      project: liveListFixture[0].project,
      settings: { default_model: 'claude-sonnet-4-5' },
      summary: 'Synthetic live-shape summary.',
      platform: 'web',
      current_leaf_message_uuid: 'e0000000-0000-4000-8000-000000000014',
    });
    expect(rows[0].extras).not.toHaveProperty('is_starred');
    expect(rows[0].extras).not.toHaveProperty('is_temporary');
    expect(rows[1]).toMatchObject({
      project_uuid: null,
      starred: false,
      temporary: true,
      extras: {
        project: null,
        settings: {},
        summary: null,
        platform: 'web',
      },
    });
    expect(liveListFixture).toEqual(liveListRaw);

    const { urls: transcriptUrls } = stubClaudeRoute();
    const normalized = await transcriptCommand().func(makePage(), {
      id: liveTranscriptFixture.uuid,
    });
    expect(transcriptUrls).toEqual([
      '/api/organizations',
      '/api/account',
      transcriptPath(liveTranscriptFixture.uuid),
    ]);
    expect(normalized).toHaveLength(4);
    expect(normalized[0].parent_id).toBe(ROOT_PARENT_SENTINEL);
    expect(normalized.map((row) => row.parent_id)).toEqual([
      ROOT_PARENT_SENTINEL,
      'e0000000-0000-4000-8000-000000000011',
      'e0000000-0000-4000-8000-000000000011',
      'e0000000-0000-4000-8000-000000000013',
    ]);
    expect(normalized.map((row) => row.text)).toEqual([
      'Synthetic live-shape user prompt.',
      'Synthetic live-shape abandoned branch answer.',
      'Synthetic live-shape active branch answer.',
      'Synthetic live-shape follow-up user message.',
    ]);
    expect(normalized.map((row) => row.blocks)).toEqual([[], [], [], []]);
    expect(normalized.map((row) => row.on_active_path)).toEqual([true, false, true, true]);
    expect(normalized[0]).toMatchObject({
      conversation_id: liveTranscriptFixture.uuid,
      role: 'user',
      attachments: liveTranscriptFixture.chat_messages[0].attachments,
      files: liveTranscriptFixture.chat_messages[0].files,
      model: 'claude-sonnet-4-5',
      extras: {
        truncated: false,
        stop_reason: null,
        sync_sources: ['synthetic-live-shape'],
      },
    });
    expect(normalized[1]).toMatchObject({
      on_active_path: false,
      is_current_leaf: false,
      extras: {
        truncated: false,
        stop_reason: 'end_turn',
        sync_sources: ['synthetic-live-shape'],
        x_live_message_flag: true,
      },
    });
    expect(normalized[3].is_current_leaf).toBe(true);
    for (const row of normalized) {
      expect(Object.keys(row).sort()).toEqual([...transcriptCommand().columns].sort());
    }

    const { urls: rawUrls } = stubClaudeRoute();
    const raw = await transcriptCommand().func(makePage(), {
      id: liveTranscriptFixture.uuid,
      raw: true,
    });
    expect(raw).toEqual(liveTranscriptFixture);
    expect(Object.keys(raw).sort()).toEqual(Object.keys(liveTranscriptFixture).sort());
    expect(raw.chat_messages[0]).not.toHaveProperty('content');
    expect(Object.hasOwn(raw.chat_messages[0], 'parent_message_uuid')).toBe(false);
    expect(raw.chat_messages[1].x_live_message_flag).toBe(true);
    expect(raw.is_starred).toBe(true);
    expect(raw).not.toHaveProperty('project_uuid');
    expect(raw).not.toHaveProperty('starred');
    expect(rawUrls).toEqual([
      '/api/organizations',
      '/api/account',
      transcriptPath(liveTranscriptFixture.uuid),
    ]);

    const { urls: roundTripUrls } = stubClaudeRoute({
      listResponse: (url) => {
        if (url === listPath(0)) return jsonResponse(liveListFixture);
        if (url === listPath(liveListFixture.length)) return jsonResponse(emptyPage);
        throw new Error(`unexpected list url ${url}`);
      },
    });
    const listed = await conversationsCommand().func(makePage(), { limit: 1 });
    expect(listed[0].id).toBe(liveTranscriptFixture.uuid);
    const roundTripRows = await transcriptCommand().func(makePage(), {
      id: listed[0].id,
      raw: true,
    });
    expect(roundTripRows.uuid).toBe(listed[0].id);
    expect(roundTripUrls).toContain(transcriptPath(liveTranscriptFixture.uuid));
  });

  it('round-trips listing IDs into transcript in normalized, URL, and raw modes', async () => {
    const { urls: listUrls } = stubClaudeRoute();
    const rows = await conversationsCommand().func(makePage(), { limit: 2 });
    const listedId = rows[0].id;
    expect(listedId).toBe(transcriptFixture.uuid);
    expect(listUrls).toContain(listPath(0));

    const { urls: normalizedUrls } = stubClaudeRoute();
    const normalizedRows = await transcriptCommand().func(makePage(), { id: listedId });
    expect(normalizedRows.every((row) => row.conversation_id === listedId)).toBe(true);
    expect(normalizedUrls).toContain(transcriptPath(listedId));

    const { urls: urlUrls } = stubClaudeRoute();
    const urlRows = await transcriptCommand().func(makePage(), {
      id: `https://claude.ai/chat/${listedId}`,
    });
    expect(urlRows[0].conversation_id).toBe(listedId);
    expect(urlUrls).toContain(transcriptPath(listedId));

    const { urls: rawUrls } = stubClaudeRoute();
    const raw = await transcriptCommand().func(makePage(), { id: listedId, raw: true });
    expect(raw.uuid).toBe(listedId);
    expect(rawUrls).toContain(transcriptPath(listedId));
  });

  it('uses cookie-selected org identity and only evaluates origin/fetch functions', async () => {
    const { urls } = stubClaudeRoute();
    const page = makePage();
    await conversationsCommand().func(page, { limit: 1 });
    expect(urls).toContain('/api/organizations');
    expect(urls).toContain('/api/account');
    expect(urls).toContain(listPath(0));
    expect(page.calls.getCookies).toEqual([{ url: 'https://claude.ai' }]);
    expect(page.calls.goto).toEqual([]);
    expect(page.calls.evaluate.every(
      (call) => call.fnOrString === 'location.origin' || typeof call.fnOrString === 'function',
    )).toBe(true);

    const { urls: transcriptUrls } = stubClaudeRoute();
    const transcriptPage = makePage();
    await transcriptCommand().func(transcriptPage, {
      id: transcriptFixture.uuid,
      raw: true,
    });
    expect(transcriptUrls).toContain(transcriptPath());
    expect(transcriptPage.calls.getCookies).toEqual([{ url: 'https://claude.ai' }]);
    expect(transcriptPage.calls.goto).toEqual([]);
    expect(transcriptPage.calls.evaluate.every(
      (call) => call.fnOrString === 'location.origin' || typeof call.fnOrString === 'function',
    )).toBe(true);
  });
});
