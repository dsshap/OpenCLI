import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEvaluateExpression } from '@jackwener/opencli/browser/utils';
import {
  ArgumentError,
  AuthRequiredError,
  BrowserConnectError,
  CommandExecutionError,
  EmptyResultError,
  LoginWallError,
  SessionBusyError,
  TimeoutError,
} from '@jackwener/opencli/errors';
import {
  CLAUDE_LOGIN_HINT,
  CONVERSATION_PAGE_SIZE,
  MAX_TRANSCRIPT_RESPONSE_BYTES,
  ROOT_PARENT_SENTINEL,
  bodyPreviewOf,
  claudeFetchInPage,
  claudeFetchJson,
  ensureClaudeOrigin,
  extractClaudeAccountId,
  extractClaudeMessageText,
  fetchClaudeAccountRaw,
  fetchClaudeOrganizationsRaw,
  fetchConversationTranscriptRaw,
  getHeader,
  getRetryAfter,
  listConversations,
  listConversationsRaw,
  looksLikeHtmlText,
  normalizeConversationRow,
  normalizeLimit,
  normalizeTranscript,
  normalizeTranscriptRows,
  parseClaudeConversationId,
  readClaudeActiveOrgCookie,
  requireClaudeIdentity,
  selectClaudeOrganization,
  throwClaudeFailure,
  unwrapEvaluateResult,
  validateTranscriptPayload,
} from './history-api.js';

const fixtureUrl = (name) => new URL(`./__fixtures__/${name}`, import.meta.url);
const readFixture = (name) => readFileSync(fixtureUrl(name), 'utf8');
const readJson = (name) => JSON.parse(readFixture(name));

const errorsFixture = readJson('error-responses.json');
const liveListFixture = readJson('conversations-live-shape-page.json');
const liveTranscriptFixture = readJson('transcript-live-shape.json');
const PREFIX_BYTES = 8192;
const scenarios = Object.fromEntries(
  Object.entries(errorsFixture).filter(([key]) => key !== '_meta'),
);

function scenarioBody(name) {
  const scenario = scenarios[name];
  if ('bodyFile' in scenario) return readFixture(scenario.bodyFile);
  if ('bodyText' in scenario) return scenario.bodyText;
  return JSON.stringify(scenario.body);
}

function scenarioResponse(name, { headers = {} } = {}) {
  const scenario = scenarios[name];
  const mergedHeaders = { 'content-type': scenario.contentType };
  for (const [key, value] of Object.entries(scenario.headers ?? {})) mergedHeaders[key] = value;
  for (const [key, value] of Object.entries(headers)) {
    for (const existing of Object.keys(mergedHeaders)) {
      if (existing.toLowerCase() === key.toLowerCase()) delete mergedHeaders[existing];
    }
    mergedHeaders[key] = value;
  }
  return new Response(scenarioBody(name), { status: scenario.status, headers: mergedHeaders });
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function createStreamingResponse({
  chunks = [],
  infiniteChunk = null,
  contentType = 'application/json',
  status = 200,
  statusText = '',
  contentLength,
  extraHeaders = {},
} = {}) {
  const encoder = new TextEncoder();
  let pulls = 0;
  let cancelled = false;
  let pulledBytes = 0;
  const stream = new ReadableStream({
    pull(controller) {
      pulls += 1;
      let chunk;
      if (infiniteChunk !== null) chunk = infiniteChunk;
      else if (pulls <= chunks.length) chunk = chunks[pulls - 1];
      if (chunk === undefined) {
        controller.close();
        return;
      }
      const encoded = encoder.encode(chunk);
      pulledBytes += encoded.byteLength;
      controller.enqueue(encoded);
    },
    cancel() {
      cancelled = true;
    },
  });
  const headers = new Headers({ 'content-type': contentType, ...extraHeaders });
  if (contentLength !== undefined) headers.set('content-length', String(contentLength));
  const response = new Response(stream, { status, statusText, headers });
  return {
    response,
    stats: {
      get pulls() { return pulls; },
      get cancelled() { return cancelled; },
      get pulledBytes() { return pulledBytes; },
    },
  };
}

function createTextOnlyResponse({
  body,
  contentType = 'application/json',
  status = 200,
  statusText = '',
  contentLength,
  extraHeaders = {},
} = {}) {
  const headers = new Headers({ 'content-type': contentType, ...extraHeaders });
  if (contentLength !== undefined) headers.set('content-length', String(contentLength));
  return {
    status,
    ok: status >= 200 && status < 300,
    statusText,
    url: '',
    headers,
    body: null,
    text: async () => body,
  };
}

function splitChunks(text, size) {
  const chunks = [];
  for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size));
  return chunks;
}

function stubFetch(handler) {
  const fn = vi.fn(handler);
  vi.stubGlobal('fetch', fn);
  return fn;
}

function runSerializedEvaluate(fn, ...args) {
  const expr = buildEvaluateExpression(fn, args);
  return new Function(`return (${expr});`)();
}

function makePage({
  origin = 'https://claude.ai',
  cookies,
  getCookiesImpl,
  evaluateImpl,
  gotoImpl,
  waitImpl,
  wrapEvaluate = false,
} = {}) {
  const calls = { evaluate: [], goto: [], wait: [], getCookies: [] };
  const page = {
    calls,
    async evaluate(fnOrString, ...args) {
      calls.evaluate.push({ fnOrString, args });
      if (evaluateImpl) return evaluateImpl(fnOrString, ...args);
      if (fnOrString === 'location.origin') {
        return wrapEvaluate ? { session: 's', data: origin } : origin;
      }
      if (typeof fnOrString === 'function') {
        const value = await runSerializedEvaluate(fnOrString, ...args);
        return wrapEvaluate ? { session: 's', data: value } : value;
      }
      throw new Error('unexpected evaluate input');
    },
    async goto(url) {
      calls.goto.push(url);
      if (gotoImpl) return gotoImpl(url);
      return undefined;
    },
    async wait(seconds) {
      calls.wait.push(seconds);
      if (waitImpl) return waitImpl(seconds);
      return undefined;
    },
    async getCookies(opts) {
      calls.getCookies.push(opts);
      if (getCookiesImpl) return getCookiesImpl(opts);
      return cookies ?? readJson('cookies.json');
    },
  };
  return page;
}

async function fetchScenarioError(name, options = {}) {
  const scenario = scenarios[name];
  if ('transportError' in scenario) {
    stubFetch(() => Promise.reject(new TypeError(scenario.transportError)));
  } else {
    stubFetch(() => scenarioResponse(name, options));
  }
  const page = makePage();
  try {
    await claudeFetchJson(page, '/api/test', {
      label: 'test',
      ...(options.onNotFound ? { onNotFound: options.onNotFound } : {}),
    });
    throw new Error('expected claudeFetchJson to throw');
  } catch (error) {
    return error;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('claude history transport and error mapping', () => {
  it('maps JSON 401 and 403 to AuthRequiredError with the explicit login hint', async () => {
    for (const [name, status] of [['unauthorized-401', 401], ['forbidden-403', 403]]) {
      const error = await fetchScenarioError(name);
      expect(error).toBeInstanceOf(AuthRequiredError);
      expect(error.hint).toBe(CLAUDE_LOGIN_HINT);
      expect(error.message).toContain(`HTTP ${status}`);
    }
  });

  it('maps 404 with and without onNotFound', async () => {
    const plain = await fetchScenarioError('not-found-404');
    expect(plain).toBeInstanceOf(CommandExecutionError);
    expect(plain.message).toContain('HTTP 404');

    const mapped = await fetchScenarioError('not-found-404', {
      onNotFound: () => new EmptyResultError('claude transcript', 'Conversation missing'),
    });
    expect(mapped).toBeInstanceOf(EmptyResultError);
    expect(mapped.hint).toContain('Conversation missing');
  });

  it('maps 429 retry hints and exposes sanitized retryAfter', async () => {
    const lower = await fetchScenarioError('rate-limit-429');
    expect(lower).toBeInstanceOf(CommandExecutionError);
    expect(`${lower.message} ${lower.hint}`).toContain('30');
    expect(lower.retryAfter).toBe('30');

    for (const headerName of ['Retry-After', 'RETRY-AFTER']) {
      stubFetch(() => scenarioResponse('rate-limit-429', { headers: { [headerName]: ' 30 ' } }));
      const page = makePage();
      const error = await claudeFetchJson(page, '/api/test', { label: 'test' }).catch((err) => err);
      expect(error).toBeInstanceOf(CommandExecutionError);
      expect(error.retryAfter).toBe('30');
      expect(error.hint).toContain('30');
    }

    stubFetch(() => jsonResponse({ error: 'slow down' }, 429));
    const page = makePage();
    const noHeader = await claudeFetchJson(page, '/api/test', { label: 'test' }).catch((err) => err);
    expect(noHeader).toBeInstanceOf(CommandExecutionError);
    expect(noHeader.retryAfter).toBeUndefined();
    expect(noHeader.hint).toContain('wait before retrying');
  });

  it('maps 5xx, malformed JSON, empty body, and transport errors', async () => {
    const server = await fetchScenarioError('server-error-500');
    expect(server).toBeInstanceOf(CommandExecutionError);
    expect(server.message).toContain('HTTP 500');

    const malformed = await fetchScenarioError('malformed-json-200');
    expect(malformed).toBeInstanceOf(CommandExecutionError);
    expect(malformed.message).toContain('malformed payload (invalid JSON)');

    const empty = await fetchScenarioError('empty-body-200');
    expect(empty).toBeInstanceOf(CommandExecutionError);
    expect(empty.message).toContain('empty response body');

    const network = await fetchScenarioError('transport-network-error');
    expect(network).toBeInstanceOf(CommandExecutionError);
    expect(network).not.toBeInstanceOf(TimeoutError);
    expect(network.message).toContain('request failed');
    expect(network.hint).toContain('net::ERR_CONNECTION_RESET');
    expect(network.hint).not.toContain('at ');
  });

  it('treats whitespace-only 2xx bodies as empty malformed payloads', async () => {
    stubFetch(() => new Response('  \n\t ', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    const error = await claudeFetchJson(makePage(), '/api/test', { label: 'test' }).catch((err) => err);
    expect(error).toBeInstanceOf(CommandExecutionError);
    expect(error.message).toContain('empty response body');
  });

  it('maps aborted in-page timeouts to TimeoutError', async () => {
    stubFetch((input, init) => new Promise((resolve, reject) => {
      const abort = () => reject(new DOMException('The operation was aborted', 'AbortError'));
      if (init?.signal?.aborted) abort();
      else init?.signal?.addEventListener('abort', abort, { once: true });
    }));
    const envelope = await runSerializedEvaluate(claudeFetchInPage, '/api/slow', 10);
    expect(envelope).toMatchObject({
      kind: 'exception',
      url: '/api/slow',
      aborted: true,
      timeoutMs: 10,
    });
    const timeoutError = (() => {
      try {
        throwClaudeFailure(envelope, { label: 'test' });
      } catch (error) {
        return error;
      }
      return null;
    })();
    expect(timeoutError).toBeInstanceOf(TimeoutError);
    expect(timeoutError.message).toContain('Claude test timed out after 1s');

    const page = makePage({
      evaluateImpl: (fnOrString) => {
        if (fnOrString === 'location.origin') return 'https://claude.ai';
        return {
          kind: 'exception',
          url: '/api/test',
          message: 'aborted',
          aborted: true,
          timeoutMs: 30000,
        };
      },
    });
    const fromPage = await claudeFetchJson(page, '/api/test', { label: 'test' }).catch((err) => err);
    expect(fromPage).toBeInstanceOf(TimeoutError);
    expect(fromPage.message).toContain('30s');
  });

  it('enforces streaming caps, content-length prechecks, and precedence rules', async () => {
    const chunk = 'x'.repeat(16);
    const infinite = createStreamingResponse({ infiniteChunk: chunk });
    stubFetch(() => infinite.response);
    const streamed = await runSerializedEvaluate(claudeFetchInPage, '/api/big', 1000, 32);
    expect(streamed).toMatchObject({
      kind: 'too-large',
      status: 200,
      url: '/api/big',
      maxBytes: 32,
      limit_source: 'stream',
    });
    expect(infinite.stats.cancelled).toBe(true);
    expect(infinite.stats.pulledBytes).toBeLessThanOrEqual((chunk.length * 2) + 32);

    const precheck = createStreamingResponse({
      infiniteChunk: '{"ok":true}',
      contentLength: 1000,
    });
    stubFetch(() => precheck.response);
    const prechecked = await runSerializedEvaluate(claudeFetchInPage, '/api/big', 1000, 32);
    expect(prechecked).toMatchObject({
      kind: 'too-large',
      status: 200,
      bytes: 1000,
      maxBytes: 32,
      limit_source: 'content-length',
    });
    expect(precheck.stats.cancelled).toBe(true);
    expect(precheck.stats.pulls).toBeLessThanOrEqual(2);

    for (const contentType of ['text/html', 'application/json']) {
      const html = `<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>${'x'.repeat(1000)}`;
      const challenge = createStreamingResponse({
        infiniteChunk: html,
        contentType,
        status: 403,
        contentLength: html.length,
      });
      stubFetch(() => challenge.response);
      const envelope = await runSerializedEvaluate(claudeFetchInPage, '/api/challenge', 1000, 32);
      expect(envelope.kind).toBe('login-wall');
      expect(envelope.bodyPreview).toBe(html.trimStart().slice(0, 100));
      expect(challenge.stats.cancelled).toBe(true);

      const second = createStreamingResponse({
        infiniteChunk: html,
        contentType,
        status: 403,
        contentLength: html.length,
      });
      stubFetch(() => second.response);
      const wallError = await claudeFetchJson(makePage(), '/api/challenge', {
        label: 'test',
        maxBytes: 32,
      }).catch((err) => err);
      expect(wallError).toBeInstanceOf(LoginWallError);
    }

    for (const [status, expectedClass] of [
      [401, AuthRequiredError],
      [403, AuthRequiredError],
      [404, EmptyResultError],
      [429, CommandExecutionError],
    ]) {
      const body = JSON.stringify({ error: 'synthetic' });
      const makeErrorResponse = () => createStreamingResponse({
        infiniteChunk: body,
        status,
        contentLength: 1000,
        extraHeaders: status === 429 ? { 'retry-after': '30' } : {},
      });
      const first = makeErrorResponse();
      stubFetch(() => first.response);
      const envelope = await runSerializedEvaluate(claudeFetchInPage, '/api/error', 1000, 32);
      expect(envelope).toMatchObject({ kind: 'http', status });
      expect(first.stats.cancelled).toBe(true);

      const second = makeErrorResponse();
      stubFetch(() => second.response);
      const error = await claudeFetchJson(makePage(), '/api/error', {
        label: 'test',
        maxBytes: 32,
        onNotFound: () => new EmptyResultError('claude transcript', 'missing'),
      }).catch((err) => err);
      expect(error).toBeInstanceOf(expectedClass);
      if (status === 429) expect(error.retryAfter).toBe('30');
    }

    const boundaryBody = JSON.stringify({ ok: true });
    stubFetch(() => new Response(boundaryBody, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    const exact = await runSerializedEvaluate(
      claudeFetchInPage,
      '/api/test',
      1000,
      boundaryBody.length,
    );
    expect(exact.kind).toBe('ok');

    stubFetch(() => new Response(boundaryBody, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    const over = await runSerializedEvaluate(
      claudeFetchInPage,
      '/api/test',
      1000,
      boundaryBody.length - 1,
    );
    expect(over.kind).toBe('too-large');

    const hugeBody = `<!DOCTYPE html>${'x'.repeat(1000)}`;
    stubFetch(() => createTextOnlyResponse({
      body: hugeBody,
      contentType: 'text/html',
      status: 200,
      contentLength: hugeBody.length,
    }));
    const fallbackHtml = await runSerializedEvaluate(claudeFetchInPage, '/api/fallback', 1000, 32);
    expect(fallbackHtml.kind).toBe('login-wall');

    stubFetch(() => createTextOnlyResponse({
      body: JSON.stringify({ error: 'auth' }),
      contentType: 'application/json',
      status: 403,
      contentLength: 1000,
    }));
    const fallbackHttp = await runSerializedEvaluate(claudeFetchInPage, '/api/fallback', 1000, 32);
    expect(fallbackHttp).toMatchObject({ kind: 'http', status: 403 });

    const fallbackJson = JSON.stringify({ data: 'x'.repeat(1000) });
    stubFetch(() => createTextOnlyResponse({
      body: fallbackJson,
      contentType: 'application/json',
      status: 200,
      contentLength: fallbackJson.length,
    }));
    const fallbackTooLarge = await runSerializedEvaluate(claudeFetchInPage, '/api/fallback', 1000, 32);
    expect(fallbackTooLarge).toMatchObject({
      kind: 'too-large',
      bytes: fallbackJson.length,
      maxBytes: 32,
    });

    const error5 = (() => {
      try {
        throwClaudeFailure({ kind: 'too-large', status: 200, url: '/x', maxBytes: 5, bytes: 10 }, { label: 'test' });
      } catch (error) {
        return error;
      }
      return null;
    })();
    expect(error5).toBeInstanceOf(CommandExecutionError);
    expect(error5.message).toContain('5 bytes');
    expect(error5.message).not.toMatch(/MiB/);

    const error25 = (() => {
      try {
        throwClaudeFailure({
          kind: 'too-large',
          status: 200,
          url: '/x',
          maxBytes: MAX_TRANSCRIPT_RESPONSE_BYTES,
          bytes: 30000000,
        }, { label: 'test' });
      } catch (error) {
        return error;
      }
      return null;
    })();
    expect(error25).toBeInstanceOf(CommandExecutionError);
    expect(error25.message).toContain('25 MiB (26214400 bytes)');

    const understated = createStreamingResponse({
      infiniteChunk: chunk,
      contentLength: 16,
    });
    stubFetch(() => understated.response);
    const understatedResult = await runSerializedEvaluate(
      claudeFetchInPage,
      '/api/big',
      1000,
      32,
    );
    expect(understatedResult).toMatchObject({
      kind: 'too-large',
      maxBytes: 32,
      limit_source: 'stream',
    });
    expect(understatedResult.bytes).toBeGreaterThan(32);
    expect(understated.stats.cancelled).toBe(true);
  });

  it('classifies chunk-split HTML markers and collects bounded previews', async () => {
    const htmlBody = `${readFixture('challenge-page.html')}${'x'.repeat(200)}`;
    const expectedPreview = htmlBody.trimStart().slice(0, 100);
    expect(expectedPreview).toHaveLength(100);

    const jsonChallenge = createStreamingResponse({
      chunks: splitChunks(htmlBody, 5),
      contentType: 'application/json',
      status: 403,
      contentLength: 100000,
    });
    stubFetch(() => jsonChallenge.response);
    const envelope = await runSerializedEvaluate(
      claudeFetchInPage,
      '/api/challenge',
      1000,
      1024,
    );
    expect(envelope).toMatchObject({ kind: 'login-wall', status: 403 });
    expect(envelope.bodyPreview).toBe(expectedPreview);
    expect(jsonChallenge.stats.cancelled).toBe(true);
    expect(jsonChallenge.stats.pulledBytes).toBeLessThan(htmlBody.length);

    const secondJsonChallenge = createStreamingResponse({
      chunks: splitChunks(htmlBody, 5),
      contentType: 'application/json',
      status: 403,
      contentLength: 100000,
    });
    stubFetch(() => secondJsonChallenge.response);
    const wallError = await claudeFetchJson(makePage(), '/api/challenge', {
      label: 'test',
      maxBytes: 1024,
    }).catch((err) => err);
    expect(wallError).toBeInstanceOf(LoginWallError);
    expect(wallError.bodyPreview).toBe(expectedPreview);

    for (const status of [200, 403]) {
      const htmlChallenge = createStreamingResponse({
        chunks: splitChunks(htmlBody, 4),
        contentType: 'text/html',
        status,
        contentLength: 100000,
      });
      stubFetch(() => htmlChallenge.response);
      const htmlEnvelope = await runSerializedEvaluate(
        claudeFetchInPage,
        '/api/challenge',
        1000,
        1024,
      );
      expect(htmlEnvelope).toMatchObject({ kind: 'login-wall', status });
      expect(htmlEnvelope.bodyPreview).toBe(expectedPreview);
      expect(htmlChallenge.stats.cancelled).toBe(true);
      expect(htmlChallenge.stats.pulledBytes).toBeLessThan(htmlBody.length);
    }

    const errorBody = JSON.stringify({ error: 'auth', padding: 'y'.repeat(200) });
    const errorStream = createStreamingResponse({
      chunks: splitChunks(errorBody, 4),
      contentType: 'application/json',
      status: 403,
      contentLength: 100000,
    });
    stubFetch(() => errorStream.response);
    const errorEnvelope = await runSerializedEvaluate(
      claudeFetchInPage,
      '/api/error',
      1000,
      1024,
    );
    expect(errorEnvelope).toMatchObject({ kind: 'http', status: 403 });
    expect(errorEnvelope.bodyPreview).toBe(errorBody.trimStart().slice(0, 100));
    expect(errorEnvelope.bodyPreview).toHaveLength(100);
    expect(errorStream.stats.cancelled).toBe(true);

    const secondErrorStream = createStreamingResponse({
      chunks: splitChunks(errorBody, 4),
      contentType: 'application/json',
      status: 403,
      contentLength: 100000,
    });
    stubFetch(() => secondErrorStream.response);
    const authError = await claudeFetchJson(makePage(), '/api/error', {
      label: 'test',
      maxBytes: 1024,
    }).catch((err) => err);
    expect(authError).toBeInstanceOf(AuthRequiredError);

    for (const chunks of [['<!doctype', 'x more'], ['<htm', 'lish...']]) {
      const body = chunks.join('');
      const falsePositive = createStreamingResponse({
        chunks,
        contentType: 'application/json',
        status: 403,
        contentLength: body.length,
      });
      stubFetch(() => falsePositive.response);
      const falseEnvelope = await runSerializedEvaluate(
        claudeFetchInPage,
        '/api/false',
        1000,
        1024,
      );
      expect(falseEnvelope).toMatchObject({ kind: 'http', status: 403 });

      const secondFalsePositive = createStreamingResponse({
        chunks,
        contentType: 'application/json',
        status: 403,
        contentLength: body.length,
      });
      stubFetch(() => secondFalsePositive.response);
      const falseError = await claudeFetchJson(makePage(), '/api/false', {
        label: 'test',
        maxBytes: 1024,
      }).catch((err) => err);
      expect(falseError).toBeInstanceOf(AuthRequiredError);
    }

    const cappedHtml = createStreamingResponse({
      chunks: splitChunks(htmlBody, 4),
      contentType: 'text/html',
      status: 200,
      contentLength: 100000,
    });
    stubFetch(() => cappedHtml.response);
    const cappedEnvelope = await runSerializedEvaluate(
      claudeFetchInPage,
      '/api/challenge',
      1000,
      32,
    );
    expect(cappedEnvelope.kind).toBe('login-wall');
    expect(cappedEnvelope.bodyPreview.length).toBeLessThanOrEqual(32);
  });

  it('handles split markers near PREFIX_BYTES and pathological leading whitespace', async () => {
    const html = readFixture('challenge-page.html');
    const paddedHtml = `${html}${'x'.repeat(200)}`;
    const leadingBody = `${' '.repeat(200)}${paddedHtml}`;
    const expectedPreview = leadingBody.trimStart().slice(0, 100);
    expect(expectedPreview).toHaveLength(100);
    const splitWithinBudget = createStreamingResponse({
      chunks: splitChunks(leadingBody, 5),
      contentType: 'application/json',
      status: 403,
      contentLength: 100000,
    });
    stubFetch(() => splitWithinBudget.response);
    const withinEnvelope = await runSerializedEvaluate(
      claudeFetchInPage,
      '/api/split-marker',
      1000,
      1024,
    );
    expect(withinEnvelope).toMatchObject({ kind: 'login-wall', status: 403 });
    expect(withinEnvelope.bodyPreview).toBe(expectedPreview);
    expect(splitWithinBudget.stats.cancelled).toBe(true);

    const leadingWhitespace = PREFIX_BYTES - 40;
    const nearPrefixBody = `${' '.repeat(leadingWhitespace)}<!DOCTYPE html>${'x'.repeat(500)}`;
    const chunkSize = 5;
    const nearPrefix = createStreamingResponse({
      chunks: splitChunks(nearPrefixBody, chunkSize),
      contentType: 'application/json',
      status: 403,
      contentLength: nearPrefixBody.length,
    });
    stubFetch(() => nearPrefix.response);
    const nearEnvelope = await runSerializedEvaluate(
      claudeFetchInPage,
      '/api/near-prefix',
      1000,
      1 << 20,
    );
    expect(nearEnvelope.kind).toBe('login-wall');
    expect(nearEnvelope.bodyPreview.length).toBeLessThanOrEqual(100);
    expect(nearEnvelope.bodyPreview.startsWith('<!DOCTYPE html>')).toBe(true);
    const previewLen = PREFIX_BYTES - leadingWhitespace;
    expect(nearEnvelope.bodyPreview).toBe(
      nearPrefixBody.trimStart().slice(0, Math.min(100, previewLen)),
    );
    expect(nearPrefix.stats.cancelled).toBe(true);
    expect(nearPrefix.stats.pulledBytes).toBeLessThan(nearPrefixBody.length);
    expect(nearPrefix.stats.pulledBytes).toBeLessThanOrEqual(PREFIX_BYTES + (chunkSize * 4));

    const beyondPrefixBody = `${' '.repeat(PREFIX_BYTES + 256)}${paddedHtml}`;
    const beyondHttp = createStreamingResponse({
      chunks: splitChunks(beyondPrefixBody, 16),
      contentType: 'application/json',
      status: 403,
      contentLength: beyondPrefixBody.length,
    });
    stubFetch(() => beyondHttp.response);
    const beyondHttpEnvelope = await runSerializedEvaluate(
      claudeFetchInPage,
      '/api/beyond-prefix',
      1000,
      1 << 20,
    );
    expect(beyondHttpEnvelope).toMatchObject({ kind: 'http', status: 403, bodyPreview: '' });
    expect(beyondHttp.stats.cancelled).toBe(true);
    expect(beyondHttp.stats.pulledBytes).toBeLessThan(beyondPrefixBody.length);

    const beyondHtml = createStreamingResponse({
      chunks: splitChunks(beyondPrefixBody, 16),
      contentType: 'text/html',
      status: 403,
      contentLength: beyondPrefixBody.length,
    });
    stubFetch(() => beyondHtml.response);
    const beyondHtmlEnvelope = await runSerializedEvaluate(
      claudeFetchInPage,
      '/api/beyond-prefix',
      1000,
      1 << 20,
    );
    expect(beyondHtmlEnvelope).toMatchObject({ kind: 'login-wall', status: 403, bodyPreview: '' });
    expect(beyondHtml.stats.cancelled).toBe(true);
    expect(beyondHtml.stats.pulledBytes).toBeLessThan(beyondPrefixBody.length);

    const wsJson = `${' '.repeat(9000)}${JSON.stringify({ ok: true })}`;
    const wsStream = createStreamingResponse({
      chunks: splitChunks(wsJson, 64),
      contentType: 'application/json',
      status: 200,
      contentLength: wsJson.length,
    });
    stubFetch(() => wsStream.response);
    const wsEnvelope = await runSerializedEvaluate(
      claudeFetchInPage,
      '/api/ws-json',
      1000,
      1 << 20,
    );
    expect(wsEnvelope).toMatchObject({ kind: 'ok', data: { ok: true } });
  });

  it('maps aborted streaming reads to TimeoutError', async () => {
    stubFetch((input, init) => {
      const stream = new ReadableStream({
        start(controller) {
          init.signal.addEventListener('abort', () => {
            controller.error(new DOMException('The operation was aborted', 'AbortError'));
          }, { once: true });
        },
        pull() {
          return new Promise(() => {});
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const envelope = await runSerializedEvaluate(claudeFetchInPage, '/api/slow', 10, 100);
    expect(envelope).toMatchObject({
      kind: 'exception',
      url: '/api/slow',
      aborted: true,
      timeoutMs: 10,
    });
    const timeoutError = (() => {
      try {
        throwClaudeFailure(envelope, { label: 'test' });
      } catch (error) {
        return error;
      }
      return null;
    })();
    expect(timeoutError).toBeInstanceOf(TimeoutError);
  });

  it('runs claudeFetchInPage through the repo serializer', async () => {
    const expr = buildEvaluateExpression(claudeFetchInPage, ['/api/test', 1000]);
    expect(expr).toContain('claudeFetchInPage');
    expect(expr).toContain('...["/api/test",1000]');
    stubFetch(() => jsonResponse({ ok: true }));
    const result = await runSerializedEvaluate(claudeFetchInPage, '/api/test', 1000);
    expect(result).toEqual({
      kind: 'ok',
      status: 200,
      url: '/api/test',
      data: { ok: true },
    });
  });

  it('enforces response size caps with a typed error and passes the transcript cap', async () => {
    const body = JSON.stringify({ ok: true });
    stubFetch(() => new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    const envelope = await runSerializedEvaluate(claudeFetchInPage, '/api/test', 1000, 5);
    expect(envelope).toMatchObject({
      kind: 'too-large',
      status: 200,
      url: '/api/test',
      bytes: body.length,
      maxBytes: 5,
    });

    const error = await claudeFetchJson(makePage(), '/api/test', { label: 'test', maxBytes: 5 })
      .catch((err) => err);
    expect(error).toBeInstanceOf(CommandExecutionError);
    expect(`${error.message} ${error.hint}`).toMatch(/size limit|exceeds/i);

    const orgUuid = readJson('organizations.json')[1].uuid;
    const transcript = readJson('transcript-tree.json');
    stubFetch(() => jsonResponse(transcript));
    const page = makePage();
    await fetchConversationTranscriptRaw(page, { orgUuid, conversationId: transcript.uuid });
    const fetchCall = page.calls.evaluate.find((call) => typeof call.fnOrString === 'function');
    expect(fetchCall.args[2]).toBe(MAX_TRANSCRIPT_RESPONSE_BYTES);

    const tooLargePage = makePage({
      evaluateImpl: (fnOrString) => {
        if (fnOrString === 'location.origin') return 'https://claude.ai';
        return {
          kind: 'too-large',
          status: 200,
          url: '/api/transcript',
          contentType: 'application/json',
          bytes: 30,
          maxBytes: 25,
        };
      },
    });
    const transcriptError = await fetchConversationTranscriptRaw(tooLargePage, {
      orgUuid,
      conversationId: transcript.uuid,
    }).catch((err) => err);
    expect(transcriptError).toBeInstanceOf(CommandExecutionError);
    expect(`${transcriptError.message} ${transcriptError.hint}`).toMatch(/size limit|exceeds/i);
  });

  it('maps unexpected-shape list payloads to malformed list errors', async () => {
    stubFetch(() => scenarioResponse('unexpected-shape-200'));
    const page = makePage();
    const error = await listConversations(page, {
      orgUuid: readJson('organizations.json')[1].uuid,
    }).catch((err) => err);
    expect(error).toBeInstanceOf(CommandExecutionError);
    expect(error.message).toContain('malformed payload');
  });

  it('maps every challenge scenario to LoginWallError with raw-body preview', async () => {
    const challengeNames = Object.keys(scenarios).filter((name) => name.startsWith('challenge-'));
    expect(challengeNames.length).toBeGreaterThan(0);
    for (const name of challengeNames) {
      const scenario = scenarios[name];
      const rawBody = scenarioBody(name);
      const error = await fetchScenarioError(name);
      expect(error, name).toBeInstanceOf(LoginWallError);
      expect(error.status, name).toBe(scenario.status);
      expect(error.url, name).toBe('/api/test');
      expect(error.bodyPreview, name).toBe(rawBody.trimStart().slice(0, 100));
    }
  });

  it('detects a Node-side HTTP HTML preview before 403 auth mapping', async () => {
    const page = makePage({
      evaluateImpl: (fnOrString) => {
        if (fnOrString === 'location.origin') return 'https://claude.ai';
        return {
          kind: 'http',
          status: 403,
          statusText: 'Forbidden',
          url: '/api/test',
          headers: {},
          bodyPreview: '<html><title>Just a moment...</title></html>',
        };
      },
    });
    const error = await claudeFetchJson(page, '/api/test', { label: 'test' }).catch((err) => err);
    expect(error).toBeInstanceOf(LoginWallError);
    expect(error.status).toBe(403);
    expect(error.bodyPreview).toBe('<html><title>Just a moment...</title></html>');
  });

  it('implements case-insensitive header helpers and text detection helpers', () => {
    expect(getHeader({ 'Retry-After': '30' }, 'retry-after')).toBe('30');
    expect(getHeader({ 'retry-after': '30' }, 'RETRY-AFTER')).toBe('30');
    expect(getHeader({}, 'retry-after')).toBeNull();
    expect(getRetryAfter({ ' 30 ': 'ignored' })).toBeNull();
    expect(getRetryAfter({ 'Retry-After': ' 30 ' })).toBe('30');
    expect(getRetryAfter({ 'RETRY-AFTER': '30' })).toBe('30');
    expect(getRetryAfter({})).toBeNull();

    for (const sample of [
      '<!doctype html>', '<!DOCTYPE HTML>', '<html>', '<HTML lang="en">',
      '<head>', '<body>', '<title>x', ' \uFEFF<!doctype html>',
    ]) {
      expect(looksLikeHtmlText(sample), sample).toBe(true);
    }
    for (const sample of ['<htmlish', '<!doctypex', '{"a":1}', '', null]) {
      expect(looksLikeHtmlText(sample), String(sample)).toBe(false);
    }
    const long = ` \uFEFF  ${'x'.repeat(120)}`;
    expect(bodyPreviewOf(long)).toBe('x'.repeat(100));
    expect(bodyPreviewOf(long)).toHaveLength(100);
  });

  it('unwraps evaluate envelopes and wraps evaluate rejections / browser exceptions', async () => {
    expect(unwrapEvaluateResult({ session: 's', data: { ok: true } })).toEqual({ ok: true });
    expect(unwrapEvaluateResult('primitive')).toBe('primitive');
    expect(unwrapEvaluateResult([1, 2])).toEqual([1, 2]);

    stubFetch(() => jsonResponse({ ok: true }));
    const wrappedPage = makePage({ wrapEvaluate: true });
    await expect(claudeFetchJson(wrappedPage, '/api/test', { label: 'test' })).resolves.toEqual({ ok: true });

    const evaluateError = new Error('evaluate failed: stack noise here');
    const rejectPage = makePage({
      evaluateImpl: (fnOrString) => {
        if (fnOrString === 'location.origin') return 'https://claude.ai';
        throw evaluateError;
      },
    });
    const rejected = await claudeFetchJson(rejectPage, '/api/test', { label: 'test' }).catch((err) => err);
    expect(rejected).toBeInstanceOf(CommandExecutionError);
    expect(rejected.cause).toBe(evaluateError);
    expect(rejected.message).toContain('request failed');
    expect(rejected.hint).toContain('evaluate failed');
    expect(rejected.hint).not.toContain('\n');

    expect(() => throwClaudeFailure({ kind: 'mystery' }, { label: 'test' }))
      .toThrow(CommandExecutionError);
  });
});

describe('claude history origin guard', () => {
  it('takes the fast path when already on claude.ai', async () => {
    const page = makePage({ origin: 'https://claude.ai' });
    await ensureClaudeOrigin(page);
    expect(page.calls.goto).toEqual([]);
    expect(page.calls.wait).toEqual([]);
  });

  it('navigates and waits when origin differs or evaluate rejects', async () => {
    const different = makePage({ origin: 'https://example.com' });
    await ensureClaudeOrigin(different);
    expect(different.calls.goto).toEqual(['https://claude.ai/']);
    expect(different.calls.wait).toEqual([2]);

    const rejected = makePage({
      evaluateImpl: () => { throw new Error('no origin'); },
    });
    await ensureClaudeOrigin(rejected);
    expect(rejected.calls.goto).toEqual(['https://claude.ai/']);
    expect(rejected.calls.wait).toEqual([2]);
  });

  it('preserves typed errors from origin probing and navigation, wrapping untyped ones with cause', async () => {
    const probeError = new BrowserConnectError('daemon down');
    const probePage = makePage({
      evaluateImpl: () => { throw probeError; },
    });
    await expect(ensureClaudeOrigin(probePage)).rejects.toBe(probeError);
    expect(probePage.calls.goto).toEqual([]);
    expect(probePage.calls.wait).toEqual([]);

    for (const typed of [
      new BrowserConnectError('daemon down'),
      new SessionBusyError('session busy'),
      new TimeoutError('navigation', 5),
    ]) {
      const page = makePage({
        origin: 'https://example.com',
        gotoImpl: () => { throw typed; },
      });
      await expect(ensureClaudeOrigin(page)).rejects.toBe(typed);
    }

    const navError = new Error('nav failed');
    const navPage = makePage({
      origin: 'https://example.com',
      gotoImpl: () => { throw navError; },
    });
    const wrappedNav = await ensureClaudeOrigin(navPage).catch((err) => err);
    expect(wrappedNav).toBeInstanceOf(CommandExecutionError);
    expect(wrappedNav.cause).toBe(navError);
    expect(wrappedNav.hint).toContain('nav failed');

    const waitTyped = new SessionBusyError('wait busy');
    const typedWaitPage = makePage({
      origin: 'https://example.com',
      waitImpl: () => { throw waitTyped; },
    });
    await expect(ensureClaudeOrigin(typedWaitPage)).rejects.toBe(waitTyped);

    const waitError = new Error('wait failed');
    const rawWaitPage = makePage({
      origin: 'https://example.com',
      waitImpl: () => { throw waitError; },
    });
    const wrappedWait = await ensureClaudeOrigin(rawWaitPage).catch((err) => err);
    expect(wrappedWait).toBeInstanceOf(CommandExecutionError);
    expect(wrappedWait.cause).toBe(waitError);
    expect(wrappedWait.hint).toContain('wait failed');
  });

  it('propagates typed evaluate errors unchanged from claudeFetchJson', async () => {
    for (const typed of [
      new BrowserConnectError('daemon down'),
      new SessionBusyError('session busy'),
      new TimeoutError('evaluate', 5),
    ]) {
      const page = makePage({
        evaluateImpl: (fnOrString) => {
          if (fnOrString === 'location.origin') return 'https://claude.ai';
          throw typed;
        },
      });
      await expect(claudeFetchJson(page, '/api/test', { label: 'test' })).rejects.toBe(typed);
    }
  });
});

describe('claude history identity and organizations', () => {
  const orgsFixture = readJson('organizations.json');
  const accountFixture = readJson('account.json');

  function stubIdentityFetch({ account = accountFixture, organizations = orgsFixture } = {}) {
    return stubFetch((input) => {
      const url = String(input);
      if (url === '/api/organizations') return jsonResponse(organizations);
      if (url === '/api/account') return jsonResponse(account);
      throw new Error(`unexpected fetch ${url}`);
    });
  }

  it('extracts primary and fallback account IDs', () => {
    expect(extractClaudeAccountId(readJson('account.json'))).toBe(accountFixture.uuid);
    expect(extractClaudeAccountId(readJson('account-user-id-fallback.json'))).toBe('aaaaaaaa-0000-4000-8000-000000000002');
    expect(extractClaudeAccountId(readJson('account-user-nested-fallback.json'))).toBe('aaaaaaaa-0000-4000-8000-000000000003');
    expect(extractClaudeAccountId(readJson('account-missing-id.json'))).toBeNull();
    expect(extractClaudeAccountId({ uuid: '   ' })).toBeNull();
    expect(extractClaudeAccountId(null)).toBeNull();
  });

  it('requires identity with cookie-selected organization and returns fixtures raw', async () => {
    stubIdentityFetch();
    const page = makePage({ cookies: readJson('cookies.json') });
    await expect(requireClaudeIdentity(page)).resolves.toEqual({
      user_id: accountFixture.uuid,
      org_uuid: orgsFixture[1].uuid,
      org_name: 'Team Workspace',
    });
    expect(page.calls.getCookies).toEqual([{ url: 'https://claude.ai' }]);

    stubIdentityFetch();
    const rawPage = makePage({ cookies: readJson('cookies.json') });
    await expect(fetchClaudeAccountRaw(rawPage)).resolves.toEqual(accountFixture);
    await expect(fetchClaudeOrganizationsRaw(rawPage)).resolves.toEqual(orgsFixture);
  });

  it('falls back to the first organization when the cookie is absent, mismatched, or the cookie read fails with an untyped error', async () => {
    for (const cookies of [
      [],
      [{ name: 'lastActiveOrg', value: 'bbbbbbbb-0000-4000-8000-0000000000ff', domain: '.claude.ai' }],
    ]) {
      stubIdentityFetch();
      const page = makePage({ cookies });
      const identity = await requireClaudeIdentity(page);
      expect(identity.org_uuid).toBe(orgsFixture[0].uuid);
      expect(identity.org_name).toBe('Personal');
    }

    stubIdentityFetch();
    const rejecting = makePage({
      getCookiesImpl: () => { throw new Error('cookie read failed'); },
    });
    const identity = await requireClaudeIdentity(rejecting);
    expect(identity.org_uuid).toBe(orgsFixture[0].uuid);
    expect(await readClaudeActiveOrgCookie(rejecting)).toBeNull();
  });

  it('propagates typed cookie-read errors through identity resolution', async () => {
    const cookieError = new BrowserConnectError('daemon down');
    stubIdentityFetch();
    const page = makePage({
      getCookiesImpl: () => { throw cookieError; },
    });
    await expect(requireClaudeIdentity(page)).rejects.toBe(cookieError);
    const cookieOnly = makePage({
      getCookiesImpl: () => { throw cookieError; },
    });
    await expect(readClaudeActiveOrgCookie(cookieOnly)).rejects.toBe(cookieError);
  });

  it('maps empty and non-array organizations to AuthRequiredError', async () => {
    for (const organizations of [
      readJson('organizations-empty.json'),
      readJson('organizations-non-array.json'),
    ]) {
      stubIdentityFetch({ organizations });
      const page = makePage();
      const error = await requireClaudeIdentity(page).catch((err) => err);
      expect(error).toBeInstanceOf(AuthRequiredError);
      expect(error.hint).toBe(CLAUDE_LOGIN_HINT);
    }
  });

  it('rejects invalid selected organizations and missing account IDs', async () => {
    for (const organizations of [
      [{ name: 'No ID' }],
      [{ uuid: 'not-a-uuid', name: 'Bad ID' }],
      [{ uuid: orgsFixture[0].uuid }],
      [{ uuid: orgsFixture[0].uuid, name: 42 }],
    ]) {
      expect(() => selectClaudeOrganization(organizations, null)).toThrow(CommandExecutionError);
    }

    stubIdentityFetch({ account: readJson('account-missing-id.json') });
    const page = makePage();
    const error = await requireClaudeIdentity(page).catch((err) => err);
    expect(error).toBeInstanceOf(CommandExecutionError);
    expect(error).not.toBeInstanceOf(AuthRequiredError);
    expect(error.message).toContain('no user id');
  });
});

describe('claude history conversation pagination and normalization', () => {
  const orgUuid = readJson('organizations.json')[1].uuid;
  const page1 = readJson('conversations-page-1.json');
  const page2 = readJson('conversations-page-2.json');
  const emptyPage = readJson('conversations-page-empty.json');

  function stubPages(handler) {
    const urls = [];
    const fn = stubFetch((input) => {
      const url = String(input);
      urls.push(url);
      return handler(url, urls.length);
    });
    return { fn, urls };
  }

  it('walks offset pages in provider order and maps normalized rows', async () => {
    const { urls } = stubPages((url) => {
      if (url.endsWith('offset=0')) return jsonResponse(page1);
      if (url.endsWith('offset=3')) return jsonResponse(page2);
      if (url.endsWith('offset=5')) return jsonResponse(emptyPage);
      throw new Error(`unexpected url ${url}`);
    });
    const page = makePage();
    const rows = await listConversations(page, { orgUuid });
    expect(urls).toEqual([
      `/api/organizations/${orgUuid}/chat_conversations?limit=${CONVERSATION_PAGE_SIZE}&offset=0`,
      `/api/organizations/${orgUuid}/chat_conversations?limit=${CONVERSATION_PAGE_SIZE}&offset=3`,
      `/api/organizations/${orgUuid}/chat_conversations?limit=${CONVERSATION_PAGE_SIZE}&offset=5`,
    ]);
    expect(rows).toHaveLength(5);
    expect(rows.map((row) => row.id)).toEqual([...page1, ...page2].map((item) => item.uuid));
    expect(rows[0]).toMatchObject({
      index: 1,
      id: page1[0].uuid,
      title: 'Synthetic project conversation',
      created_at: '2025-01-04T09:00:00.000Z',
      updated_at: '2025-01-05T12:00:00.000Z',
      project_uuid: 'd1000000-0000-4000-8000-000000000001',
      starred: true,
      temporary: false,
      url: `https://claude.ai/chat/${page1[0].uuid}`,
      extras: { platform: 'web' },
    });
    expect(rows[1].extras).toEqual({ is_archived: false });
    expect(rows[2]).toMatchObject({ title: null, temporary: true, extras: null });

    const { urls: rawUrls } = stubPages((url) => {
      if (url.endsWith('offset=0')) return jsonResponse(page1);
      if (url.endsWith('offset=3')) return jsonResponse(page2);
      if (url.endsWith('offset=5')) return jsonResponse(emptyPage);
      throw new Error(`unexpected url ${url}`);
    });
    const raw = await listConversationsRaw(makePage(), { orgUuid });
    expect(rawUrls).toHaveLength(3);
    expect(raw).toEqual([...page1, ...page2]);
    expect(raw[0]).toEqual(page1[0]);
    expect(Object.keys(raw[0]).sort()).toEqual(Object.keys(page1[0]).sort());
  });

  it('stops immediately at limit=2 and slices after two pages at limit=4', async () => {
    const { urls: twoUrls } = stubPages((url) => {
      if (url.endsWith('offset=0')) return jsonResponse(page1);
      throw new Error(`unexpected url ${url}`);
    });
    const twoRows = await listConversations(makePage(), { orgUuid, limit: 2 });
    expect(twoUrls).toHaveLength(1);
    expect(twoRows.map((row) => row.id)).toEqual(page1.slice(0, 2).map((item) => item.uuid));

    const { urls: exactUrls } = stubPages((url) => {
      if (url.endsWith('offset=0')) return jsonResponse(page1);
      throw new Error(`unexpected url ${url}`);
    });
    const exactRows = await listConversations(makePage(), { orgUuid, limit: page1.length });
    expect(exactRows).toHaveLength(page1.length);
    expect(exactUrls).toHaveLength(1);

    const { urls: fourUrls } = stubPages((url) => {
      if (url.endsWith('offset=0')) return jsonResponse(page1);
      if (url.endsWith('offset=3')) return jsonResponse(page2);
      throw new Error(`unexpected url ${url}`);
    });
    const fourRows = await listConversations(makePage(), { orgUuid, limit: 4 });
    expect(fourUrls).toEqual([
      `/api/organizations/${orgUuid}/chat_conversations?limit=50&offset=0`,
      `/api/organizations/${orgUuid}/chat_conversations?limit=50&offset=3`,
    ]);
    expect(fourRows.map((row) => row.id)).toEqual([
      ...page1.map((item) => item.uuid),
      page2[0].uuid,
    ]);
  });

  it('treats an empty first page as valid empty output', async () => {
    stubFetch(() => jsonResponse(emptyPage));
    const raw = await listConversationsRaw(makePage(), { orgUuid });
    expect(raw).toEqual([]);
    const rows = await listConversations(makePage(), { orgUuid });
    expect(rows).toEqual([]);
  });

  it('guards repeated pages, duplicate UUIDs, and the page cap', async () => {
    let call = 0;
    stubFetch(() => {
      call += 1;
      return jsonResponse(page1);
    });
    const repeated = await listConversationsRaw(makePage(), { orgUuid }).catch((err) => err);
    expect(repeated).toBeInstanceOf(CommandExecutionError);
    expect(repeated.message).toMatch(/repeated a page/i);
    expect(call).toBe(2);

    stubFetch(() => jsonResponse([page1[0], { ...page1[0] }]));
    const duplicate = await listConversationsRaw(makePage(), { orgUuid }).catch((err) => err);
    expect(duplicate).toBeInstanceOf(CommandExecutionError);
    expect(duplicate.message).toMatch(/more than once/i);

    let pageIndex = 0;
    stubFetch(() => {
      pageIndex += 1;
      const uuid = `c0000000-0000-4000-8000-${String(pageIndex).padStart(12, '0')}`;
      return jsonResponse([{ ...page1[0], uuid }]);
    });
    const capped = await listConversationsRaw(makePage(), { orgUuid, maxPages: 2 }).catch((err) => err);
    expect(capped).toBeInstanceOf(CommandExecutionError);
    expect(capped.message).toMatch(/exceeded 2 pages/i);
  });

  it('rejects malformed list payloads and item fields', async () => {
    stubFetch(() => jsonResponse({ detail: 'not a list' }));
    const nonArray = await listConversationsRaw(makePage(), { orgUuid }).catch((err) => err);
    expect(nonArray).toBeInstanceOf(CommandExecutionError);
    expect(nonArray.message).toContain('malformed payload');

    const base = page1[0];
    const badItems = [
      { ...base, uuid: undefined },
      { ...base, uuid: 'not-a-uuid' },
      { ...base, name: 123 },
      { ...base, updated_at: 'not-a-date' },
      { ...base, project_uuid: 'not-a-uuid' },
    ];
    for (const item of badItems) {
      expect(() => normalizeConversationRow(item, 0)).toThrow(CommandExecutionError);
    }
  });

  it('requires boolean starred/temporary flags, allowing absent/null values on list items', async () => {
    const base = page1[0];
    const absent = { ...base };
    delete absent.starred;
    delete absent.temporary;
    expect(normalizeConversationRow(absent, 0)).toMatchObject({
      starred: false,
      temporary: false,
    });
    expect(normalizeConversationRow({ ...base, starred: null, temporary: null }, 0))
      .toMatchObject({ starred: false, temporary: false });
    expect(normalizeConversationRow({ ...base, starred: false, temporary: true }, 0))
      .toMatchObject({ starred: false, temporary: true });

    for (const patch of [
      { starred: 'true' },
      { temporary: 1 },
    ]) {
      expect(() => normalizeConversationRow({ ...base, ...patch }, 0))
        .toThrow(CommandExecutionError);
    }

    const rawItems = [{ ...base, starred: null, temporary: null }];
    stubFetch(() => jsonResponse(rawItems));
    const raw = await listConversationsRaw(makePage(), { orgUuid, limit: 1 });
    expect(raw).toEqual(rawItems);
    expect(raw[0].starred).toBeNull();
    expect(raw[0].temporary).toBeNull();
  });

  it('normalizes live-shape list aliases and nested project without mutating raw', async () => {
    const rawSnapshot = structuredClone(liveListFixture);
    const rows = liveListFixture.map((item, index) => normalizeConversationRow(item, index));
    expect(rows[0]).toMatchObject({
      index: 1,
      id: 'c0000000-0000-4000-8000-000000000010',
      title: 'Synthetic live-shape conversation',
      project_uuid: 'd1000000-0000-4000-8000-000000000010',
      starred: true,
      temporary: false,
      url: 'https://claude.ai/chat/c0000000-0000-4000-8000-000000000010',
      extras: {
        project: liveListFixture[0].project,
        settings: { default_model: 'claude-sonnet-4-5' },
        summary: 'Synthetic live-shape summary.',
        platform: 'web',
        current_leaf_message_uuid: 'e0000000-0000-4000-8000-000000000014',
      },
    });
    expect(rows[0].extras).not.toHaveProperty('is_starred');
    expect(rows[0].extras).not.toHaveProperty('is_temporary');
    expect(rows[1]).toMatchObject({
      id: 'c0000000-0000-4000-8000-000000000011',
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
    expect(liveListFixture).toEqual(rawSnapshot);

    const pages = new Map([
      [`/api/organizations/${orgUuid}/chat_conversations?limit=50&offset=0`, liveListFixture],
      [`/api/organizations/${orgUuid}/chat_conversations?limit=50&offset=2`, []],
    ]);
    stubFetch((input) => jsonResponse(pages.get(String(input))));
    const fetched = await listConversations(makePage(), { orgUuid });
    expect(fetched).toEqual(rows);

    const { urls: rawUrls } = stubPages((url) => {
      if (url.endsWith('offset=0')) return jsonResponse(liveListFixture);
      if (url.endsWith('offset=2')) return jsonResponse([]);
      throw new Error(`unexpected url ${url}`);
    });
    const raw = await listConversationsRaw(makePage(), { orgUuid });
    expect(rawUrls).toHaveLength(2);
    expect(raw).toEqual(liveListFixture);
    expect(Object.keys(raw[0]).sort()).toEqual(Object.keys(liveListFixture[0]).sort());
    expect(raw[0]).not.toHaveProperty('project_uuid');
    expect(raw[0]).not.toHaveProperty('starred');
    expect(raw[0]).not.toHaveProperty('temporary');
  });

  it('resolves live-shape aliases with canonical precedence and validates every present alias', () => {
    const base = liveListFixture[0];
    expect(normalizeConversationRow({ ...base, starred: false, is_starred: true }, 0))
      .toMatchObject({ starred: false });
    expect(normalizeConversationRow({ ...base, temporary: true, is_temporary: false }, 0))
      .toMatchObject({ temporary: true });
    expect(normalizeConversationRow({ ...base, starred: null, is_starred: true }, 0))
      .toMatchObject({ starred: true });
    expect(normalizeConversationRow({ ...base, temporary: null, is_temporary: true }, 0))
      .toMatchObject({ temporary: true });
    expect(normalizeConversationRow({ ...base, starred: true, is_starred: null }, 0))
      .toMatchObject({ starred: true });
    expect(normalizeConversationRow({ ...base, temporary: false, is_temporary: null }, 0))
      .toMatchObject({ temporary: false });
    const absentFlags = { ...base };
    delete absentFlags.is_starred;
    delete absentFlags.is_temporary;
    delete absentFlags.starred;
    delete absentFlags.temporary;
    expect(normalizeConversationRow(absentFlags, 0)).toMatchObject({
      starred: false,
      temporary: false,
    });

    for (const patch of [
      { starred: true, is_starred: 'yes' },
      { starred: false, is_starred: 1 },
      { temporary: true, is_temporary: 'false' },
      { is_starred: {} },
      { is_temporary: [] },
    ]) {
      expect(() => normalizeConversationRow({ ...base, ...patch }, 0))
        .toThrow(CommandExecutionError);
    }

    expect(normalizeConversationRow({
      ...base,
      project_uuid: 'd1000000-0000-4000-8000-000000000011',
      project: { uuid: 'd1000000-0000-4000-8000-000000000012' },
    }, 0).project_uuid).toBe('d1000000-0000-4000-8000-000000000011');
    expect(normalizeConversationRow({
      ...base,
      project_uuid: null,
      project: { uuid: 'd1000000-0000-4000-8000-000000000012' },
    }, 0).project_uuid).toBe('d1000000-0000-4000-8000-000000000012');
    expect(normalizeConversationRow({
      ...base,
      project_uuid: undefined,
      project: { uuid: null },
    }, 0).project_uuid).toBeNull();
    expect(normalizeConversationRow({ ...base, project: null }, 0).project_uuid).toBeNull();
    expect(normalizeConversationRow({
      ...base,
      project_uuid: 'd1000000-0000-4000-8000-000000000011',
      project: null,
    }, 0).project_uuid).toBe('d1000000-0000-4000-8000-000000000011');
    expect(normalizeConversationRow({
      ...base,
      project_uuid: null,
      project: {},
    }, 0).project_uuid).toBeNull();

    for (const patch of [
      { project: 'not-an-object' },
      { project: [] },
      { project: 42 },
      { project: { uuid: 'not-a-uuid' } },
      { project: { uuid: 42 } },
      { project_uuid: 'd1000000-0000-4000-8000-000000000011', project: 'bad' },
    ]) {
      expect(() => normalizeConversationRow({ ...base, ...patch }, 0))
        .toThrow(CommandExecutionError);
    }
  });

  it('accepts only strict plain objects for the nested project field', () => {
    const base = liveListFixture[0];
    class SyntheticProject {}
    const customProto = Object.assign(Object.create({ inherited: true }), {
      uuid: 'd1000000-0000-4000-8000-000000000012',
    });
    for (const project of [
      new Date(),
      new Map(),
      new Set(),
      [],
      new SyntheticProject(),
      customProto,
      new Uint8Array([1]),
    ]) {
      expect(() => normalizeConversationRow({ ...base, project }, 0))
        .toThrow(CommandExecutionError);
    }

    const plain = { uuid: 'd1000000-0000-4000-8000-000000000012', name: 'Plain project' };
    expect(normalizeConversationRow({ ...base, project: plain }, 0).project_uuid)
      .toBe('d1000000-0000-4000-8000-000000000012');
    const nullProto = Object.assign(Object.create(null), {
      uuid: 'd1000000-0000-4000-8000-000000000013',
      name: 'Null-prototype project',
    });
    expect(normalizeConversationRow({ ...base, project: nullProto }, 0).project_uuid)
      .toBe('d1000000-0000-4000-8000-000000000013');
    expect(normalizeConversationRow({ ...base, project: null }, 0).project_uuid).toBeNull();
    const withoutProject = { ...base };
    delete withoutProject.project;
    expect(normalizeConversationRow(withoutProject, 0).project_uuid).toBeNull();
  });

  it('validates limits and organization UUID arguments', async () => {
    for (const [input, expected] of [
      [undefined, 0],
      [null, 0],
      [0, 0],
      [-0, 0],
      [5, 5],
      ['5', 5],
      [' 5 ', 5],
      [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
      ['9007199254740991', Number.MAX_SAFE_INTEGER],
    ]) {
      const value = normalizeLimit(input);
      expect(value, String(input)).toBe(expected);
      if (Object.is(input, -0)) expect(Object.is(value, 0)).toBe(true);
    }
    for (const bad of [
      -1, 1.5, 'abc', '', '   ', '5.5', true, false, Number.NaN, Infinity, {}, [],
      Number.MAX_SAFE_INTEGER + 1, 1e21, '9007199254740992',
    ]) {
      expect(() => normalizeLimit(bad), String(bad)).toThrow(ArgumentError);
    }
    await expect(listConversationsRaw(makePage(), { orgUuid: 'bad' }))
      .rejects.toBeInstanceOf(ArgumentError);
    await expect(listConversationsRaw(makePage(), { orgUuid, pageSize: 0 }))
      .rejects.toBeInstanceOf(ArgumentError);
    await expect(listConversationsRaw(makePage(), { orgUuid, maxPages: 0 }))
      .rejects.toBeInstanceOf(ArgumentError);
  });
});

describe('claude history transcript', () => {
  const orgUuid = readJson('organizations.json')[1].uuid;
  const transcriptFixture = readJson('transcript-tree.json');
  const cloneTranscript = () => structuredClone(transcriptFixture);

  it('parses conversation IDs and claude.ai chat URLs', () => {
    const id = transcriptFixture.uuid;
    expect(parseClaudeConversationId(id.toUpperCase())).toBe(id);
    expect(parseClaudeConversationId(`https://claude.ai/chat/${id}`)).toBe(id);
    expect(parseClaudeConversationId(`https://claude.ai/chat/${id}/`)).toBe(id);
    expect(parseClaudeConversationId(`HTTPS://CLAUDE.AI/chat/${id}`)).toBe(id);

    const badInputs = [
      '',
      'not-a-uuid',
      `https://example.com/chat/${id}`,
      `https://www.claude.ai/chat/${id}`,
      `https://claude.ai.evil.com/chat/${id}`,
      `http://claude.ai/chat/${id}`,
      `https://claude.ai:8443/chat/${id}`,
      `https://claude.ai:443/chat/${id}`,
      `https://user:pass@claude.ai/chat/${id}`,
      `https://claude.ai/chat/${id}?x=1`,
      `https://claude.ai/chat/${id}?`,
      `https://claude.ai/chat/${id}#frag`,
      `https://claude.ai/chat/${id}#`,
      `https://claude.ai/chat/${id}/extra`,
      `https://claude.ai/chat/not-a-uuid`,
    ];
    for (const input of badInputs) {
      expect(() => parseClaudeConversationId(input), input).toThrow(ArgumentError);
    }
  });

  it('fetches and validates the raw transcript fixture without mutation', async () => {
    const urls = [];
    stubFetch((input) => {
      urls.push(String(input));
      return jsonResponse(transcriptFixture);
    });
    const page = makePage();
    const raw = await fetchConversationTranscriptRaw(page, {
      orgUuid,
      conversationId: transcriptFixture.uuid,
    });
    expect(urls).toEqual([
      `/api/organizations/${orgUuid}/chat_conversations/${transcriptFixture.uuid}`,
    ]);
    expect(raw).toEqual(transcriptFixture);
    expect(Object.keys(raw).sort()).toEqual(Object.keys(transcriptFixture).sort());
  });

  it('maps transcript 404 to EmptyResultError mentioning the conversation id', async () => {
    stubFetch(() => jsonResponse({ error: 'not found' }, 404));
    const error = await fetchConversationTranscriptRaw(makePage(), {
      orgUuid,
      conversationId: transcriptFixture.uuid,
    }).catch((err) => err);
    expect(error).toBeInstanceOf(EmptyResultError);
    expect(error.hint).toContain(transcriptFixture.uuid);
  });

  it('rejects malformed transcript trees and invalid message fields', async () => {
    const invalidCases = [
      () => ({ ...cloneTranscript(), chat_messages: {} }),
      () => {
        const raw = cloneTranscript();
        delete raw.chat_messages;
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        delete raw.chat_messages[0].uuid;
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[0].uuid = 'not-a-uuid';
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[1].uuid = raw.chat_messages[0].uuid;
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[1].parent_message_uuid = 'eeeeeeee-0000-4000-8000-000000000099';
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[3].parent_message_uuid = raw.chat_messages[4].uuid;
        raw.chat_messages[4].parent_message_uuid = raw.chat_messages[3].uuid;
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        delete raw.chat_messages[0].content;
        delete raw.chat_messages[0].text;
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[0].content = null;
        delete raw.chat_messages[0].text;
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[0].content[0].text = 123;
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[1].content[0].thinking = null;
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[1].content[2].id = '';
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[1].content[2].name = '';
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[2].content[0].tool_use_id = null;
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[0].content = [null];
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[0].created_at = 'not-a-date';
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.created_at = 'not-a-date';
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        delete raw.updated_at;
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[0].attachments = {};
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[0].files = 'not-an-array';
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[1].index = -1;
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[1].index = '0';
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        delete raw.current_leaf_message_uuid;
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.current_leaf_message_uuid = 'eeeeeeee-0000-4000-8000-000000000099';
        return raw;
      },
      () => ({ ...cloneTranscript(), starred: 'yes' }),
      () => ({ ...cloneTranscript(), temporary: 0 }),
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[1].content[0].signature = 123;
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[2].content[0].is_error = 'false';
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[2].content[0].is_error = 1;
        return raw;
      },
      () => ({ ...cloneTranscript(), starred: true, name: 42 }),
    ];

    for (const build of invalidCases) {
      expect(() => validateTranscriptPayload(build())).toThrow(CommandExecutionError);
    }

    expect(() => validateTranscriptPayload(
      cloneTranscript(),
      { conversationId: 'c0000000-0000-4000-8000-000000000001' },
    )).toThrow(CommandExecutionError);
  });

  it('validates and normalizes live-shape transcripts without content arrays', async () => {
    const raw = structuredClone(liveTranscriptFixture);
    const rawSnapshot = structuredClone(raw);
    expect(validateTranscriptPayload(raw)).toBe(raw);
    expect(raw).toEqual(rawSnapshot);

    const normalized = normalizeTranscript(raw);
    expect(normalized).toMatchObject({
      id: raw.uuid,
      title: raw.name,
      model: raw.model,
      project_uuid: 'd1000000-0000-4000-8000-000000000010',
      starred: true,
      temporary: false,
      current_leaf_message_uuid: raw.current_leaf_message_uuid,
      url: `https://claude.ai/chat/${raw.uuid}`,
      extras: {
        project: raw.project,
        settings: raw.settings,
        summary: raw.summary,
        platform: 'web',
        sync_sources: ['synthetic-live-shape'],
        platform_metadata: { source: 'synthetic' },
      },
    });
    expect(normalized.extras).not.toHaveProperty('is_starred');
    expect(normalized.extras).not.toHaveProperty('is_temporary');
    expect(normalized.messages).toHaveLength(4);
    expect(normalized.messages.map((message) => message.parent_id)).toEqual([
      ROOT_PARENT_SENTINEL,
      'e0000000-0000-4000-8000-000000000011',
      'e0000000-0000-4000-8000-000000000011',
      'e0000000-0000-4000-8000-000000000013',
    ]);
    expect(Object.hasOwn(raw.chat_messages[0], 'parent_message_uuid')).toBe(false);
    expect(normalized.messages.map((message) => message.text)).toEqual([
      'Synthetic live-shape user prompt.',
      'Synthetic live-shape abandoned branch answer.',
      'Synthetic live-shape active branch answer.',
      'Synthetic live-shape follow-up user message.',
    ]);
    expect(normalized.messages.map((message) => message.blocks)).toEqual([
      [], [], [], [],
    ]);
    expect(normalized.messages.map((message) => message.on_active_path))
      .toEqual([true, false, true, true]);
    expect(normalized.messages[0]).toMatchObject({
      attachments: raw.chat_messages[0].attachments,
      files: raw.chat_messages[0].files,
      model: 'claude-sonnet-4-5',
      extras: {
        truncated: false,
        stop_reason: null,
        sync_sources: ['synthetic-live-shape'],
      },
    });
    expect(normalized.messages[1]).toMatchObject({
      model: 'claude-sonnet-4-5',
      extras: {
        truncated: false,
        stop_reason: 'end_turn',
        sync_sources: ['synthetic-live-shape'],
        x_live_message_flag: true,
      },
    });
    expect(normalized.messages[2].model).toBe('claude-sonnet-4-5');
    expect(normalized.messages[3].model).toBe('claude-sonnet-4-5');
    for (const message of normalized.messages) {
      expect(message.extras).toHaveProperty('truncated');
      expect(message.extras).toHaveProperty('stop_reason');
      expect(message.extras).toHaveProperty('sync_sources');
    }
    expect(raw).toEqual(rawSnapshot);
    for (const message of raw.chat_messages) {
      expect(message).not.toHaveProperty('content');
    }

    stubFetch(() => jsonResponse(raw));
    const fetched = await fetchConversationTranscriptRaw(makePage(), {
      orgUuid,
      conversationId: raw.uuid,
    });
    expect(fetched).toEqual(liveTranscriptFixture);
    expect(Object.keys(fetched).sort()).toEqual(Object.keys(liveTranscriptFixture).sort());
    expect(fetched.chat_messages.every((message) => !Object.hasOwn(message, 'content')))
      .toBe(true);
    expect(Object.hasOwn(fetched.chat_messages[0], 'parent_message_uuid')).toBe(false);
    expect(fetched.chat_messages[1].x_live_message_flag).toBe(true);
  });

  it('normalizes omitted, undefined, null, and explicit-sentinel root parents without mutating raw', () => {
    const cases = [
      {
        name: 'absent',
        apply: (message) => { delete message.parent_message_uuid; },
        assertRaw: (message) => {
          expect(Object.hasOwn(message, 'parent_message_uuid')).toBe(false);
        },
      },
      {
        name: 'undefined',
        apply: (message) => { message.parent_message_uuid = undefined; },
        assertRaw: (message) => {
          expect(Object.hasOwn(message, 'parent_message_uuid')).toBe(true);
          expect(message.parent_message_uuid).toBeUndefined();
        },
      },
      {
        name: 'null',
        apply: (message) => { message.parent_message_uuid = null; },
        assertRaw: (message) => {
          expect(Object.hasOwn(message, 'parent_message_uuid')).toBe(true);
          expect(message.parent_message_uuid).toBeNull();
        },
      },
      {
        name: 'sentinel',
        apply: (message) => { message.parent_message_uuid = ROOT_PARENT_SENTINEL; },
        assertRaw: (message) => {
          expect(Object.hasOwn(message, 'parent_message_uuid')).toBe(true);
          expect(message.parent_message_uuid).toBe(ROOT_PARENT_SENTINEL);
        },
      },
    ];

    for (const testCase of cases) {
      const raw = cloneTranscript();
      testCase.apply(raw.chat_messages[0]);
      const before = raw.chat_messages[0].parent_message_uuid;
      const hasBefore = Object.hasOwn(raw.chat_messages[0], 'parent_message_uuid');
      expect(validateTranscriptPayload(raw)).toBe(raw);
      const normalized = normalizeTranscript(raw);
      expect(normalized.messages[0].parent_id, testCase.name).toBe(ROOT_PARENT_SENTINEL);
      expect(normalized.messages[1].parent_id, testCase.name).toBe(
        'e0000000-0000-4000-8000-000000000001',
      );
      testCase.assertRaw(raw.chat_messages[0]);
      expect(Object.hasOwn(raw.chat_messages[0], 'parent_message_uuid')).toBe(hasBefore);
      expect(raw.chat_messages[0].parent_message_uuid).toBe(before);
    }
  });

  it('rejects empty, whitespace, malformed, and non-string non-null root parents', () => {
    for (const badParent of ['', '   ', 'not-a-uuid', 123, { uuid: ROOT_PARENT_SENTINEL }, []]) {
      const raw = cloneTranscript();
      raw.chat_messages[0].parent_message_uuid = badParent;
      let caught;
      try {
        validateTranscriptPayload(raw);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CommandExecutionError);
      expect(caught.message).toContain('malformed payload');
      expect(caught.hint).toContain('parent_message_uuid');
      expect(raw.chat_messages[0].parent_message_uuid).toBe(badParent);
    }
  });

  it('rejects multiple roots when omitted or null roots coexist with another root', () => {
    const cases = [
      (root, sibling) => {
        delete root.parent_message_uuid;
        sibling.parent_message_uuid = ROOT_PARENT_SENTINEL;
      },
      (root, sibling) => {
        root.parent_message_uuid = null;
        delete sibling.parent_message_uuid;
      },
      (root, sibling) => {
        root.parent_message_uuid = ROOT_PARENT_SENTINEL;
        sibling.parent_message_uuid = null;
      },
      (root, sibling) => {
        delete root.parent_message_uuid;
        sibling.parent_message_uuid = null;
      },
    ];
    for (const apply of cases) {
      const raw = cloneTranscript();
      apply(raw.chat_messages[0], raw.chat_messages[1]);
      let caught;
      try {
        validateTranscriptPayload(raw);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CommandExecutionError);
      expect(caught.hint).toMatch(/exactly one root/i);
    }
  });

  it('accepts absent or null content with valid text and rejects unusable content/text', () => {
    const accepted = [];
    const absentContent = cloneTranscript();
    delete absentContent.chat_messages[0].content;
    accepted.push([absentContent, 'Synthetic user prompt with an attachment.', []]);

    const nullContent = cloneTranscript();
    nullContent.chat_messages[0].content = null;
    accepted.push([nullContent, 'Synthetic user prompt with an attachment.', []]);

    const nullText = cloneTranscript();
    nullText.chat_messages[0].content = null;
    nullText.chat_messages[0].text = null;
    accepted.push([nullText, null, []]);

    for (const [raw, expectedText, expectedBlocks] of accepted) {
      const snapshot = structuredClone(raw);
      expect(validateTranscriptPayload(raw)).toBe(raw);
      const normalized = normalizeTranscript(raw);
      expect(normalized.messages[0].text).toBe(expectedText);
      expect(normalized.messages[0].blocks).toEqual(expectedBlocks);
      expect(normalized.messages[0].extras).toEqual({ x_client_version: 'synthetic-1.0' });
      expect(raw).toEqual(snapshot);
    }

    for (const build of [
      () => {
        const raw = cloneTranscript();
        delete raw.chat_messages[0].content;
        delete raw.chat_messages[0].text;
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[0].content = null;
        delete raw.chat_messages[0].text;
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[0].content = {};
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[0].content = 'not-an-array';
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[0].content = 42;
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        delete raw.chat_messages[0].content;
        raw.chat_messages[0].text = 123;
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[0].content = null;
        raw.chat_messages[0].text = { text: 'nope' };
        return raw;
      },
      () => {
        const raw = cloneTranscript();
        raw.chat_messages[0].content = null;
        raw.chat_messages[0].text = ['nope'];
        return raw;
      },
    ]) {
      expect(() => validateTranscriptPayload(build())).toThrow(CommandExecutionError);
    }
  });

  it('prefers non-empty content text blocks over message.text and preserves unknown block types', () => {
    const raw = cloneTranscript();
    raw.chat_messages[0].content = [
      { type: 'text', text: 'first ' },
      { type: 'synthetic_block', payload: { kept: true } },
      { type: 'text', text: 'second' },
    ];
    raw.chat_messages[0].text = 'fallback provider text';
    const normalized = normalizeTranscript(raw);
    expect(normalized.messages[0].text).toBe('first second');
    expect(normalized.messages[0].blocks[1]).toEqual({
      type: 'synthetic_block',
      extras: { payload: { kept: true } },
    });

    const fallback = cloneTranscript();
    fallback.chat_messages[0].content = [{ type: 'text', text: '' }];
    fallback.chat_messages[0].text = 'fallback provider text';
    const fallbackNormalized = normalizeTranscript(fallback);
    expect(fallbackNormalized.messages[0].text).toBe('fallback provider text');
    expect(fallbackNormalized.messages[0].blocks).toEqual([
      { type: 'text', text: '', extras: null },
    ]);

    const contentOnly = cloneTranscript();
    contentOnly.chat_messages[0].content = null;
    contentOnly.chat_messages[0].text = 'provider text only';
    expect(normalizeTranscript(contentOnly).messages[0].text).toBe('provider text only');
  });

  it('round-trips live-shape list IDs into transcript parsing and normalization', async () => {
    const rows = liveListFixture.map((item, index) => normalizeConversationRow(item, index));
    const listedId = rows[0].id;
    expect(listedId).toBe(liveTranscriptFixture.uuid);
    expect(parseClaudeConversationId(listedId)).toBe(listedId);
    expect(parseClaudeConversationId(`https://claude.ai/chat/${listedId}`)).toBe(listedId);

    stubFetch(() => jsonResponse(liveTranscriptFixture));
    const raw = await fetchConversationTranscriptRaw(makePage(), {
      orgUuid,
      conversationId: listedId,
    });
    expect(raw).toEqual(liveTranscriptFixture);
    expect(normalizeTranscript(raw).id).toBe(listedId);
  });

  it('normalizes absent or null thinking signatures and tool_result is_error defaults', () => {
    for (const mode of ['absent', 'null']) {
      const raw = cloneTranscript();
      if (mode === 'absent') {
        delete raw.chat_messages[1].content[0].signature;
        delete raw.chat_messages[2].content[0].is_error;
      } else {
        raw.chat_messages[1].content[0].signature = null;
        raw.chat_messages[2].content[0].is_error = null;
      }
      expect(() => validateTranscriptPayload(raw)).not.toThrow();
      const normalized = normalizeTranscript(raw);
      expect(normalized.messages[1].blocks[0].signature).toBeNull();
      expect(normalized.messages[2].blocks[0].is_error).toBe(false);
    }
  });

  it('normalizes null transcript flags while preserving raw values', async () => {
    const raw = cloneTranscript();
    raw.starred = null;
    raw.temporary = null;
    expect(validateTranscriptPayload(raw)).toBe(raw);
    expect(raw.starred).toBeNull();
    expect(raw.temporary).toBeNull();
    const normalized = normalizeTranscript(raw);
    expect(normalized.starred).toBe(false);
    expect(normalized.temporary).toBe(false);

    stubFetch(() => jsonResponse(raw));
    const fetched = await fetchConversationTranscriptRaw(makePage(), {
      orgUuid,
      conversationId: raw.uuid,
    });
    expect(fetched).toEqual(raw);
    expect(fetched.starred).toBeNull();
    expect(fetched.temporary).toBeNull();
  });

  it('tolerates null optional message and conversation fields while preserving raw values', async () => {
    const raw = cloneTranscript();
    raw.name = null;
    raw.model = null;
    raw.project_uuid = null;
    raw.chat_messages[0].attachments = null;
    raw.chat_messages[0].files = null;
    raw.chat_messages[1].index = null;
    raw.chat_messages[1].sender = null;

    expect(validateTranscriptPayload(raw)).toBe(raw);
    expect(raw.name).toBeNull();
    expect(raw.model).toBeNull();
    expect(raw.project_uuid).toBeNull();
    expect(raw.chat_messages[0].attachments).toBeNull();
    expect(raw.chat_messages[0].files).toBeNull();
    expect(raw.chat_messages[1].index).toBeNull();
    expect(raw.chat_messages[1].sender).toBeNull();

    const normalized = normalizeTranscript(raw);
    expect(normalized.title).toBeNull();
    expect(normalized.model).toBeNull();
    expect(normalized.project_uuid).toBeNull();
    expect(normalized.messages[0].attachments).toBeNull();
    expect(normalized.messages[0].files).toBeNull();
    expect(normalized.messages[1].sender).toBeNull();
    expect(normalized.messages[1].role).toBeNull();

    stubFetch(() => jsonResponse(raw));
    const fetched = await fetchConversationTranscriptRaw(makePage(), {
      orgUuid,
      conversationId: raw.uuid,
    });
    expect(fetched).toEqual(raw);
    expect(fetched.chat_messages[0].attachments).toBeNull();
    expect(fetched.chat_messages[0].files).toBeNull();
    expect(fetched.chat_messages[1].index).toBeNull();
    expect(fetched.chat_messages[1].sender).toBeNull();
    expect(fetched.name).toBeNull();
  });

  it('preserves unknown attachment fields in normalized and raw transcripts', async () => {
    const raw = cloneTranscript();
    raw.chat_messages[0].attachments[0].x_attachment_extra = { synthetic: true };
    const normalized = normalizeTranscript(raw);
    expect(normalized.messages[0].attachments[0]).toEqual(raw.chat_messages[0].attachments[0]);
    expect(normalized.messages[0].attachments[0].x_attachment_extra).toEqual({ synthetic: true });

    stubFetch(() => jsonResponse(raw));
    const fetched = await fetchConversationTranscriptRaw(makePage(), {
      orgUuid,
      conversationId: raw.uuid,
    });
    expect(fetched).toEqual(raw);
    expect(fetched.chat_messages[0].attachments[0].x_attachment_extra).toEqual({ synthetic: true });
  });

  it('requires exactly one root message and a childless current leaf', () => {
    const capture = (fn) => {
      try {
        fn();
      } catch (error) {
        return error;
      }
      return null;
    };
    const leafWithChildren = cloneTranscript();
    leafWithChildren.current_leaf_message_uuid = leafWithChildren.chat_messages[2].uuid;
    const leafError = capture(() => validateTranscriptPayload(leafWithChildren));
    expect(leafError).toBeInstanceOf(CommandExecutionError);
    expect(leafError.hint).toMatch(/not a leaf/i);

    const twoRoots = cloneTranscript();
    twoRoots.chat_messages.push({
      ...twoRoots.chat_messages[0],
      uuid: 'e0000000-0000-4000-8000-000000000099',
      parent_message_uuid: ROOT_PARENT_SENTINEL,
    });
    const twoRootsError = capture(() => validateTranscriptPayload(twoRoots));
    expect(twoRootsError).toBeInstanceOf(CommandExecutionError);
    expect(twoRootsError.hint).toMatch(/exactly one root/i);

    const zeroRoots = cloneTranscript();
    zeroRoots.chat_messages[0].parent_message_uuid = zeroRoots.chat_messages[1].uuid;
    const zeroRootsError = capture(() => validateTranscriptPayload(zeroRoots));
    expect(zeroRootsError).toBeInstanceOf(CommandExecutionError);
    expect(zeroRootsError.hint).toMatch(/exactly one root/i);
  });

  it('validates shared ancestors, disconnected cycles, and long linear chains', () => {
    expect(validateTranscriptPayload(transcriptFixture)).toBe(transcriptFixture);

    const cycle = cloneTranscript();
    cycle.chat_messages[3].parent_message_uuid = cycle.chat_messages[4].uuid;
    cycle.chat_messages[4].parent_message_uuid = cycle.chat_messages[3].uuid;
    const cycleError = (() => {
      try {
        validateTranscriptPayload(cycle);
      } catch (error) {
        return error;
      }
      return null;
    })();
    expect(cycleError).toBeInstanceOf(CommandExecutionError);
    expect(cycleError.hint).toMatch(/cycle/i);

    const count = 2000;
    const messages = [];
    for (let i = 1; i <= count; i += 1) {
      messages.push({
        uuid: `e0000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        parent_message_uuid: i === 1
          ? ROOT_PARENT_SENTINEL
          : `e0000000-0000-4000-8000-${String(i - 1).padStart(12, '0')}`,
        content: [{ type: 'text', text: `Message ${i}` }],
        text: `Message ${i}`,
        sender: i % 2 === 0 ? 'assistant' : 'human',
        index: i - 1,
        created_at: '2025-01-01T00:00:00Z',
        updated_at: '2025-01-01T00:00:00Z',
      });
    }
    const longChain = {
      uuid: 'c0000000-0000-4000-8000-0000000000bb',
      name: 'Long chain',
      created_at: '2025-01-01T00:00:00Z',
      updated_at: '2025-01-01T00:00:00Z',
      model: 'claude-sonnet-4-5',
      project_uuid: null,
      starred: false,
      temporary: false,
      current_leaf_message_uuid: messages[messages.length - 1].uuid,
      chat_messages: messages,
    };
    expect(() => validateTranscriptPayload(longChain)).not.toThrow();
  });

  it('accepts empty conversations with absent or null leaf and rejects a non-null leaf', async () => {
    const fixture = readJson('transcript-empty.json');
    const absentLeaf = structuredClone(fixture);
    expect(Object.hasOwn(absentLeaf, 'current_leaf_message_uuid')).toBe(false);
    expect(validateTranscriptPayload(absentLeaf)).toBe(absentLeaf);
    const absentNormalized = normalizeTranscript(absentLeaf);
    expect(absentNormalized.messages).toEqual([]);
    expect(absentNormalized.current_leaf_message_uuid).toBeNull();
    expect(absentNormalized.starred).toBe(false);
    expect(absentNormalized.temporary).toBe(false);
    expect(absentNormalized.project_uuid).toBeNull();
    expect(Object.hasOwn(absentLeaf, 'current_leaf_message_uuid')).toBe(false);
    expect(absentLeaf.chat_messages).toEqual([]);

    const absentFetch = stubFetch((input) => {
      expect(String(input)).toBe(
        `/api/organizations/${orgUuid}/chat_conversations/${absentLeaf.uuid}`,
      );
      return jsonResponse(absentLeaf);
    });
    const fetchedAbsent = await fetchConversationTranscriptRaw(makePage(), {
      orgUuid,
      conversationId: absentLeaf.uuid,
    });
    expect(fetchedAbsent).toEqual(fixture);
    expect(Object.keys(fetchedAbsent).sort()).toEqual(Object.keys(fixture).sort());
    expect(Object.hasOwn(fetchedAbsent, 'current_leaf_message_uuid')).toBe(false);
    expect(fetchedAbsent.chat_messages).toEqual([]);
    expect(absentFetch).toHaveBeenCalledTimes(1);

    const nullLeaf = { ...structuredClone(fixture), current_leaf_message_uuid: null };
    expect(validateTranscriptPayload(nullLeaf)).toBe(nullLeaf);
    const nullNormalized = normalizeTranscript(nullLeaf);
    expect(nullNormalized.messages).toEqual([]);
    expect(nullNormalized.current_leaf_message_uuid).toBeNull();
    expect(nullLeaf.current_leaf_message_uuid).toBeNull();

    const nullUrls = [];
    stubFetch((input) => {
      nullUrls.push(String(input));
      return jsonResponse(nullLeaf);
    });
    const fetchedNull = await fetchConversationTranscriptRaw(makePage(), {
      orgUuid,
      conversationId: nullLeaf.uuid,
    });
    expect(fetchedNull).toEqual(nullLeaf);
    expect(fetchedNull.current_leaf_message_uuid).toBeNull();
    expect(fetchedNull.chat_messages).toEqual([]);
    expect(nullUrls).toEqual([
      `/api/organizations/${orgUuid}/chat_conversations/${nullLeaf.uuid}`,
    ]);

    const minimalNullLeaf = {
      uuid: 'c0000000-0000-4000-8000-0000000000aa',
      name: '',
      created_at: '2025-01-01T00:00:00Z',
      updated_at: '2025-01-01T00:00:00Z',
      model: null,
      project_uuid: null,
      starred: false,
      temporary: false,
      current_leaf_message_uuid: null,
      chat_messages: [],
    };
    expect(validateTranscriptPayload(minimalNullLeaf)).toBe(minimalNullLeaf);
    expect(normalizeTranscript(minimalNullLeaf).messages).toEqual([]);

    for (const base of [absentLeaf, nullLeaf]) {
      expect(() => validateTranscriptPayload({
        ...base,
        current_leaf_message_uuid: 'e0000000-0000-4000-8000-000000000001',
      })).toThrow(CommandExecutionError);
    }
  });

  it('extracts display text using content blocks before provider text', () => {
    expect(extractClaudeMessageText({
      content: [{ type: 'text', text: 'from block' }],
      text: 'provider text',
    })).toBe('from block');
    expect(extractClaudeMessageText({
      content: [
        { type: 'text', text: 'a' },
        { type: 'tool_use', id: 't', name: 'n' },
        { type: 'text', text: 'b' },
      ],
      text: 'ignored',
    })).toBe('ab');
    expect(extractClaudeMessageText({ content: {}, text: 'provider text' })).toBe('provider text');
    expect(extractClaudeMessageText({ text: 'provider text' })).toBe('provider text');
    expect(extractClaudeMessageText({
      content: [{ type: 'tool_result', tool_use_id: 't' }],
      text: 'provider text',
    })).toBe('provider text');
    expect(extractClaudeMessageText({
      content: [{ type: 'text', text: '' }],
      text: 'provider text',
    })).toBe('provider text');
    expect(extractClaudeMessageText({
      content: [{ type: 'tool_result', tool_use_id: 't' }],
      text: '',
    })).toBeNull();
    expect(extractClaudeMessageText({ text: '' })).toBeNull();
  });

  it('normalizes metadata, messages, blocks, extras, and active path', () => {
    const normalized = normalizeTranscript(transcriptFixture);
    expect(normalized).toMatchObject({
      id: transcriptFixture.uuid,
      title: 'Synthetic project conversation',
      model: 'claude-sonnet-4-5',
      project_uuid: 'd1000000-0000-4000-8000-000000000001',
      starred: true,
      temporary: false,
      current_leaf_message_uuid: transcriptFixture.current_leaf_message_uuid,
      url: `https://claude.ai/chat/${transcriptFixture.uuid}`,
      extras: { platform_metadata: { source: 'synthetic' } },
    });
    expect(normalized).not.toHaveProperty('chat_messages');

    expect(normalized.messages).toHaveLength(7);
    expect(normalized.messages.map((message) => message.id))
      .toEqual(transcriptFixture.chat_messages.map((message) => message.uuid));
    expect(normalized.messages.map((message) => message.role))
      .toEqual(['user', 'assistant', 'user', 'assistant', 'assistant', 'user', 'assistant']);
    expect(normalized.messages.map((message) => message.on_active_path))
      .toEqual([true, true, true, false, true, true, true]);
    expect(normalized.messages[0]).toMatchObject({
      index: 1,
      parent_id: ROOT_PARENT_SENTINEL,
      sender: 'human',
      text: transcriptFixture.chat_messages[0].text,
      attachments: transcriptFixture.chat_messages[0].attachments,
      files: transcriptFixture.chat_messages[0].files,
      extras: { x_client_version: 'synthetic-1.0' },
    });

    const m2 = normalized.messages[1];
    expect(m2.blocks).toHaveLength(3);
    expect(m2.blocks[0]).toMatchObject({
      type: 'thinking',
      thinking: 'Synthetic reasoning step.',
      signature: 'synthetic-signature-0001',
      extras: null,
    });
    expect(m2.blocks[1]).toEqual({
      type: 'text',
      text: 'Synthetic assistant response with a tool call.',
      extras: null,
    });
    expect(m2.blocks[2]).toEqual({
      type: 'tool_use',
      id: 'toolu_synthetic_0001',
      name: 'web_search',
      input: { query: 'synthetic' },
      extras: null,
    });
    expect(m2.attachments).toBeNull();
    expect(m2.files).toBeNull();
    expect(m2.extras).toBeNull();

    const m3 = normalized.messages[2];
    expect(m3.text).toBeNull();
    expect(m3.blocks[0]).toEqual({
      type: 'tool_result',
      tool_use_id: 'toolu_synthetic_0001',
      content: [{ type: 'text', text: 'synthetic result' }],
      is_error: false,
      extras: null,
    });

    const m7 = normalized.messages[6];
    expect(m7.extras).toEqual({ x_provider_flag: true });
    expect(m7.blocks[1]).toEqual({
      type: 'synthetic_extension',
      extras: { payload: { note: 'unknown content block type' } },
    });
    expect(normalized.messages[3].on_active_path).toBe(false);
    expect(normalized.messages[3].parent_id).toBe(transcriptFixture.chat_messages[2].uuid);

    expect(normalizeTranscriptRows(transcriptFixture)).toEqual(normalized.messages);
    expect(Object.keys(normalized.messages[0]).sort()).toEqual([
      'attachments', 'blocks', 'created_at', 'extras', 'files', 'id', 'index', 'model',
      'on_active_path', 'parent_id', 'role', 'sender', 'text', 'updated_at',
    ]);
    expect(normalized.messages[0]).not.toHaveProperty('chat_messages');
    expect(normalized.messages[0]).not.toHaveProperty('content');
  });
});
