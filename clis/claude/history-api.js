import { ArgumentError, AuthRequiredError, CliError, CommandExecutionError, EmptyResultError, LoginWallError, TimeoutError } from '@jackwener/opencli/errors';
import { CLAUDE_DOMAIN } from './utils.js';

export const CLAUDE_ORIGIN = 'https://claude.ai';
export const CLAUDE_LOGIN_HINT = 'Run `opencli claude login`, then retry.';
export const CONVERSATION_PAGE_SIZE = 50;
export const MAX_CONVERSATION_PAGES = 1000;
export const CLAUDE_REQUEST_TIMEOUT_MS = 30_000;
export const MAX_TRANSCRIPT_RESPONSE_BYTES = 25 * 1024 * 1024;
export const ROOT_PARENT_SENTINEL = '00000000-0000-4000-8000-000000000000';
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Marker list/boundary mirror wallRe and the repo HTML-wall rule in
// src/utils.ts parseJsonOrThrowLoginWall / BROWSER_JSON_SNIFF_FN.
// Keep in sync.
export const HTML_WALL_RE = /^<(?:!doctype|html|head|body|title)(?:[\s>/]|$)/i;
const CHAT_URL_RE = /^https:\/\/claude\.ai\/chat\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i;

const LIST_LABEL = 'Claude conversation list';
const TRANSCRIPT_LABEL = 'Claude transcript';

const LIST_ITEM_KNOWN_FIELDS = new Set([
  'uuid', 'name', 'created_at', 'updated_at', 'project_uuid', 'starred', 'temporary',
  'is_starred', 'is_temporary',
]);
const TRANSCRIPT_KNOWN_FIELDS = new Set([
  'uuid', 'name', 'created_at', 'updated_at', 'model', 'project_uuid', 'starred', 'temporary',
  'is_starred', 'is_temporary', 'current_leaf_message_uuid', 'chat_messages',
]);
const MESSAGE_KNOWN_FIELDS = new Set([
  'uuid', 'parent_message_uuid', 'content', 'text', 'sender', 'index', 'created_at',
  'updated_at', 'attachments', 'files', 'model',
]);
const BLOCK_KNOWN_FIELDS = {
  text: new Set(['type', 'text']),
  thinking: new Set(['type', 'thinking', 'signature']),
  tool_use: new Set(['type', 'id', 'name', 'input']),
  tool_result: new Set(['type', 'tool_use_id', 'content', 'is_error']),
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isStrictPlainObject(value) {
  if (!isPlainObject(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function malformed(label, hint) {
  return new CommandExecutionError(`${label} returned a malformed payload`, hint);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

function extrasOf(source, knownFields) {
  const extras = {};
  let found = false;
  for (const key of Object.keys(source)) {
    if (knownFields.has(key)) continue;
    extras[key] = source[key];
    found = true;
  }
  return found ? extras : null;
}

function sanitizeReason(error, maxLength = 160) {
  let raw;
  if (error instanceof Error) raw = error.message;
  else if (error && typeof error === 'object' && 'message' in error) raw = String(error.message);
  else raw = String(error ?? '');
  return raw.replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function formatByteLimit(maxBytes) {
  if (maxBytes >= 1_048_576) {
    return `${Number((maxBytes / 1_048_576).toFixed(2))} MiB (${maxBytes} bytes)`;
  }
  return `${maxBytes} bytes`;
}

function isTypedCliError(error) {
  if (error instanceof CliError) return true;
  return Boolean(
    error
    && typeof error === 'object'
    && typeof error.code === 'string'
    && typeof error.message === 'string'
    && typeof error.exitCode === 'number',
  );
}

function wrapUntypedBrowserError(message, hintPrefix, error) {
  const reason = sanitizeReason(error, 160);
  const hint = reason ? `${hintPrefix} Reason: ${reason}` : hintPrefix;
  const wrapped = new CommandExecutionError(message, hint);
  wrapped.cause = error;
  return wrapped;
}

function requireOptionalBoolean(value, label, hint) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return value;
  throw malformed(label, hint);
}

function validatePresentBoolean(value, label, hint) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value;
  throw malformed(label, hint);
}

function resolveConversationFlags(source, label, prefix) {
  const starred = validatePresentBoolean(
    source.starred,
    label,
    `${prefix} starred must be a boolean.`,
  );
  const isStarred = validatePresentBoolean(
    source.is_starred,
    label,
    `${prefix} is_starred must be a boolean.`,
  );
  const temporary = validatePresentBoolean(
    source.temporary,
    label,
    `${prefix} temporary must be a boolean.`,
  );
  const isTemporary = validatePresentBoolean(
    source.is_temporary,
    label,
    `${prefix} is_temporary must be a boolean.`,
  );
  return {
    starred: starred ?? isStarred ?? false,
    temporary: temporary ?? isTemporary ?? false,
  };
}

function resolveProjectUuid(source, label, prefix) {
  const projectUuid = validateOptionalUuid(
    source.project_uuid,
    label,
    `${prefix} has an invalid project_uuid.`,
  );
  let nestedProjectUuid = null;
  if (source.project !== undefined && source.project !== null) {
    if (!isStrictPlainObject(source.project)) {
      throw malformed(label, `${prefix} project must be a plain object or null.`);
    }
    nestedProjectUuid = validateOptionalUuid(
      source.project.uuid,
      label,
      `${prefix} has an invalid project.uuid.`,
    );
  }
  return projectUuid ?? nestedProjectUuid;
}

function validateOptionalSignature(value, label, hint) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  throw malformed(label, hint);
}

function requireOptionalIsError(value, label, hint) {
  return requireOptionalBoolean(value, label, hint);
}

function normalizeUuid(value, label, hint) {
  if (typeof value !== 'string') throw malformed(label, hint);
  const normalized = value.trim().toLowerCase();
  if (!UUID_RE.test(normalized)) throw malformed(label, hint);
  return normalized;
}

function normalizeParentMessageUuid(value, label, hint) {
  if (value === undefined || value === null) return ROOT_PARENT_SENTINEL;
  return normalizeUuid(value, label, hint);
}

function requireUuidArgument(value, label) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!normalized || !UUID_RE.test(normalized)) {
    throw new ArgumentError(`${label} must be a valid UUID`);
  }
  return normalized;
}

function requireIsoTime(value, label, hint) {
  if ((typeof value !== 'string' && typeof value !== 'number') || value === '') {
    throw malformed(label, hint);
  }
  if (typeof value === 'string' && value.trim() === '') throw malformed(label, hint);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw malformed(label, hint);
  return date.toISOString();
}

function validateOptionalString(value, label, hint) {
  if (value != null && typeof value !== 'string') throw malformed(label, hint);
}

function validateOptionalUuid(value, label, hint) {
  if (value == null) return null;
  return normalizeUuid(value, label, hint);
}

function normalizeRole(sender) {
  if (typeof sender !== 'string') return null;
  const value = sender.trim().toLowerCase();
  if (!value) return null;
  if (value === 'human') return 'user';
  return value;
}

// Self-contained in-page fetch: no references to module-scope values.
export async function claudeFetchInPage(url, timeoutMs, maxBytes) {
  const target = typeof url === 'string' ? url : String(url);
  const wallRe = /^<(?:!doctype|html|head|body|title)(?:[\s>/]|$)/i;
  const PREFIX_BYTES = 8192;
  const PREVIEW_CHARS = 100;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let reader = null;
  const cancelReader = async () => {
    if (!reader) return;
    try {
      await reader.cancel();
    } catch {
      // best-effort cancellation
    }
    reader = null;
  };
  const byteLengthOf = (value) => {
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(value).length;
    if (typeof Blob === 'function') return new Blob([value]).size;
    return value.length;
  };
  // Marker list and boundary mirror `wallRe` (and module HTML_WALL_RE) and the
  // repo HTML-wall rule in src/utils.ts parseJsonOrThrowLoginWall /
  // BROWSER_JSON_SNIFF_FN: /^<(?:!doctype|html|head|body|title)(?:[\s>/]|$)/i.
  // Keep in sync.
  const htmlMarkerState = (trimmed, terminal) => {
    if (trimmed === '') return terminal ? 'not-html' : 'undecided';
    if (trimmed[0] !== '<') return 'not-html';
    const lower = trimmed.toLowerCase();
    const markers = ['<!doctype', '<html', '<head', '<body', '<title'];
    let partial = false;
    for (const marker of markers) {
      if (lower.startsWith(marker)) {
        if (lower.length > marker.length) {
          return /[\s>/]/.test(lower[marker.length]) ? 'html' : 'not-html';
        }
        if (terminal) return wallRe.test(trimmed) ? 'html' : 'not-html';
        partial = true;
      } else if (marker.startsWith(lower)) {
        partial = true;
      }
    }
    if (partial) {
      if (!terminal) return 'undecided';
      return wallRe.test(trimmed) ? 'html' : 'not-html';
    }
    return 'not-html';
  };
  try {
    const response = await fetch(target, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    const status = response.status;
    const ok = response.ok === true;
    const statusText = response.statusText || '';
    const headers = {};
    if (response.headers && typeof response.headers.forEach === 'function') {
      response.headers.forEach((value, key) => {
        headers[String(key).toLowerCase()] = String(value);
      });
    }
    const contentType = response.headers && typeof response.headers.get === 'function'
      ? (response.headers.get('content-type') || '')
      : '';
    let contentLength = null;
    if (response.headers && typeof response.headers.get === 'function') {
      const rawLength = response.headers.get('content-length');
      if (rawLength != null && rawLength !== '') {
        const parsed = Number(rawLength);
        if (Number.isFinite(parsed) && Number.isInteger(parsed) && parsed >= 0) {
          contentLength = parsed;
        }
      }
    }
    const responseUrl = response.url || target;
    const cap = typeof maxBytes === 'number' && maxBytes > 0 ? maxBytes : 0;
    const supportsStreaming = Boolean(
      response.body
      && typeof response.body.getReader === 'function'
      && typeof TextDecoder === 'function',
    );
    let text = '';
    let bytes = 0;

    if (cap > 0 && supportsStreaming) {
      // Accumulate a bounded classification prefix incrementally: classify HTML
      // markers and collect up to 100 preview chars before http/text-html
      // returns, without repeatedly trimming the full body. Bounded by EOF,
      // PREFIX_BYTES, or cap.
      const chunks = [];
      let processed = 0;
      let leading = true;
      let prefix = '';
      const appendPrefix = (decoded) => {
        if (!decoded || processed >= PREFIX_BYTES) return;
        let take = decoded.slice(0, PREFIX_BYTES - processed);
        processed += take.length;
        if (leading) {
          take = take.replace(/^\s+/, '');
          if (take === '') return;
          leading = false;
        }
        if (take) prefix += take.slice(0, PREFIX_BYTES - prefix.length);
      };
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let done = false;
      while (!done) {
        const chunk = await reader.read();
        let decoded;
        if (chunk.done) {
          done = true;
          decoded = decoder.decode();
        } else {
          const value = chunk.value;
          bytes += value && typeof value.byteLength === 'number' ? value.byteLength : 0;
          decoded = decoder.decode(value, { stream: true });
        }
        if (decoded) {
          chunks.push(decoded);
          appendPrefix(decoded);
        }
        const terminal = done || processed >= PREFIX_BYTES || bytes >= PREFIX_BYTES;
        const marker = htmlMarkerState(prefix, terminal);
        const htmlWall = contentType.toLowerCase().includes('text/html') || marker === 'html';
        const previewReady = prefix.length >= PREVIEW_CHARS
          || done
          || terminal
          || (cap > 0 && bytes >= cap);
        if (htmlWall) {
          if (previewReady) {
            await cancelReader();
            return {
              kind: 'login-wall',
              status,
              url: responseUrl,
              contentType,
              headers,
              bodyPreview: prefix.slice(0, 100),
            };
          }
          continue;
        }
        if (marker === 'undecided') continue;
        if (!ok) {
          if (previewReady) {
            await cancelReader();
            return {
              kind: 'http',
              status,
              statusText,
              url: responseUrl,
              contentType,
              headers,
              bodyPreview: prefix.slice(0, 100),
            };
          }
          continue;
        }
        // Overstated Content-Length (> cap) fails fast here without reading
        // the body; understated or missing headers pass this check and are
        // caught by the streaming byte counter below, which is the authority
        // for actual bytes.
        if (contentLength !== null && contentLength > cap) {
          await cancelReader();
          return {
            kind: 'too-large',
            status,
            url: responseUrl,
            contentType,
            bytes: contentLength,
            maxBytes: cap,
            limit_source: 'content-length',
          };
        }
        if (bytes > cap) {
          await cancelReader();
          return {
            kind: 'too-large',
            status,
            url: responseUrl,
            contentType,
            bytes,
            maxBytes: cap,
            limit_source: 'stream',
          };
        }
      }
      reader = null;
      text = chunks.join('');
    } else {
      text = await response.text();
      if (cap > 0) bytes = byteLengthOf(text);
    }

    const trimmed = text.trimStart();
    const isHtml = contentType.toLowerCase().includes('text/html') || wallRe.test(trimmed);
    if (isHtml) {
      await cancelReader();
      return {
        kind: 'login-wall',
        status,
        url: responseUrl,
        contentType,
        headers,
        bodyPreview: trimmed.slice(0, 100),
      };
    }
    if (!ok) {
      await cancelReader();
      return {
        kind: 'http',
        status,
        statusText,
        url: responseUrl,
        contentType,
        headers,
        bodyPreview: trimmed.slice(0, 100),
      };
    }
    if (cap > 0 && bytes > cap) {
      await cancelReader();
      return {
        kind: 'too-large',
        status,
        url: responseUrl,
        contentType,
        bytes,
        maxBytes: cap,
        limit_source: supportsStreaming ? 'stream' : 'fallback',
      };
    }
    if (trimmed === '') {
      await cancelReader();
      return { kind: 'empty', status, url: responseUrl, contentType };
    }
    try {
      const data = JSON.parse(text);
      return { kind: 'ok', status, url: responseUrl, data };
    } catch (error) {
      await cancelReader();
      const message = error && error.message ? String(error.message) : String(error);
      return {
        kind: 'parse-error',
        status,
        url: responseUrl,
        contentType,
        bodyPreview: trimmed.slice(0, 100),
        message,
      };
    }
  } catch (error) {
    await cancelReader();
    const message = error && error.message ? String(error.message) : String(error);
    const aborted = controller.signal.aborted === true || (error && error.name === 'AbortError');
    return {
      kind: 'exception', url: target, message, aborted, timeoutMs,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function unwrapEvaluateResult(payload) {
  if (
    payload
    && !Array.isArray(payload)
    && typeof payload === 'object'
    && 'session' in payload
    && 'data' in payload
  ) {
    return payload.data;
  }
  return payload;
}

export function looksLikeHtmlText(text) {
  if (typeof text !== 'string') return false;
  return HTML_WALL_RE.test(text.trimStart());
}

export function bodyPreviewOf(text) {
  return String(text ?? '').trimStart().slice(0, 100);
}

export function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers) || typeof name !== 'string') {
    return null;
  }
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted && value != null) return String(value);
  }
  return null;
}

export function getRetryAfter(headers) {
  const raw = getHeader(headers, 'retry-after');
  if (raw == null) return null;
  const value = raw.replace(/\s+/g, ' ').trim().slice(0, 64);
  return value || null;
}

export async function ensureClaudeOrigin(page) {
  let origin = null;
  try {
    origin = unwrapEvaluateResult(await page.evaluate('location.origin'));
  } catch (error) {
    if (isTypedCliError(error)) throw error;
    origin = null;
  }
  if (origin === CLAUDE_ORIGIN) return;
  try {
    await page.goto(`${CLAUDE_ORIGIN}/`);
    await page.wait(2);
  } catch (error) {
    if (isTypedCliError(error)) throw error;
    throw wrapUntypedBrowserError('Claude navigation failed', 'Check claude.ai is reachable.', error);
  }
}

export function throwClaudeFailure(result, { label = 'request', onNotFound } = {}) {
  if (!isPlainObject(result)) {
    throw new CommandExecutionError(
      `Claude ${label} returned an unexpected browser result`,
      'Retry; if it keeps failing, claude.ai may have changed this endpoint.',
    );
  }
  const kind = result.kind;
  if (kind === 'ok') return;
  const status = Number(result.status);
  const url = typeof result.url === 'string' ? result.url : '';

  if (kind === 'login-wall' || (kind === 'http' && looksLikeHtmlText(result.bodyPreview))) {
    throw new LoginWallError(
      `Claude ${label} returned an HTML page instead of JSON (HTTP ${status})`,
      status,
      url,
      bodyPreviewOf(result.bodyPreview),
    );
  }

  if (kind === 'http') {
    if (status === 401 || status === 403) {
      throw new AuthRequiredError(
        CLAUDE_DOMAIN,
        `Claude ${label} returned HTTP ${status}`,
        CLAUDE_LOGIN_HINT,
      );
    }
    if (status === 404) {
      if (typeof onNotFound === 'function') {
        const mapped = onNotFound();
        if (mapped instanceof Error) throw mapped;
      }
      throw new CommandExecutionError(
        `Claude ${label} failed: HTTP 404`,
        'The endpoint or resource may have changed on claude.ai.',
      );
    }
    if (status === 429) {
      const retryAfter = getRetryAfter(result.headers);
      const err = new CommandExecutionError(
        `Claude ${label} is rate limited (HTTP 429)`,
        retryAfter
          ? `Claude rate limit reached; retry after ${retryAfter} (Retry-After header).`
          : 'Claude rate limit reached; wait before retrying.',
      );
      if (retryAfter) err.retryAfter = retryAfter;
      throw err;
    }
    const statusText = typeof result.statusText === 'string' && result.statusText
      ? ` ${result.statusText}`
      : '';
    throw new CommandExecutionError(
      `Claude ${label} failed: HTTP ${status}${statusText}`,
      'Retry; if it keeps failing, claude.ai may have changed this endpoint.',
    );
  }

  if (kind === 'too-large') {
    const rawMax = Number(result.maxBytes);
    const maxBytes = Number.isFinite(rawMax) && rawMax > 0
      ? rawMax
      : MAX_TRANSCRIPT_RESPONSE_BYTES;
    const bytes = Number(result.bytes);
    const detail = Number.isFinite(bytes) ? ` (${bytes} bytes observed)` : '';
    throw new CommandExecutionError(
      `Claude ${label} response exceeds the size limit (${formatByteLimit(maxBytes)})${detail}`,
      'The response is too large to return through the CLI; narrow the request or inspect it in the browser.',
    );
  }

  if (kind === 'parse-error') {
    const preview = bodyPreviewOf(result.bodyPreview);
    throw new CommandExecutionError(
      `Claude ${label} returned a malformed payload (invalid JSON)`,
      preview
        ? `Response preview: ${preview}`
        : 'Retry; claude.ai may have returned an incomplete response.',
    );
  }

  if (kind === 'empty') {
    throw new CommandExecutionError(
      `Claude ${label} returned a malformed payload (empty response body)`,
      'Retry; an empty body is not treated as an empty result.',
    );
  }

  if (kind === 'exception') {
    if (result.aborted === true) {
      const rawTimeout = Number(result.timeoutMs);
      const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
        ? rawTimeout
        : CLAUDE_REQUEST_TIMEOUT_MS;
      const seconds = Math.max(1, Math.round(timeoutMs / 1000));
      throw new TimeoutError(
        `Claude ${label}`,
        seconds,
        'claude.ai did not answer before the in-page request timeout; retry or raise the timeout.',
      );
    }
    const reason = sanitizeReason(result.message, 160);
    throw new CommandExecutionError(
      `Claude ${label} request failed`,
      reason
        ? `Check claude.ai is reachable and signed in. Reason: ${reason}`
        : 'Check claude.ai is reachable and signed in.',
    );
  }

  throw new CommandExecutionError(
    `Claude ${label} returned an unexpected browser result`,
    'Retry; if it keeps failing, claude.ai may have changed this endpoint.',
  );
}

export async function claudeFetchJson(page, path, { label = path, onNotFound, maxBytes } = {}) {
  await ensureClaudeOrigin(page);
  let rawResult;
  try {
    rawResult = await page.evaluate(claudeFetchInPage, path, CLAUDE_REQUEST_TIMEOUT_MS, maxBytes);
  } catch (error) {
    if (isTypedCliError(error)) throw error;
    throw wrapUntypedBrowserError(
      `Claude ${label} request failed`,
      'Check claude.ai is reachable and signed in.',
      error,
    );
  }
  const result = unwrapEvaluateResult(rawResult);
  throwClaudeFailure(result, { label, onNotFound });
  return result.data;
}

export function extractClaudeAccountId(account) {
  if (!isPlainObject(account)) return null;
  const candidates = [account.uuid, account.user_id, account.user?.uuid];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  return null;
}

export async function readClaudeActiveOrgCookie(page) {
  try {
    const raw = unwrapEvaluateResult(await page.getCookies({ url: CLAUDE_ORIGIN }));
    if (!Array.isArray(raw)) return null;
    const cookie = raw.find(
      (entry) => isPlainObject(entry)
        && entry.name === 'lastActiveOrg'
        && typeof entry.value === 'string'
        && entry.value.trim() !== '',
    );
    return cookie ? cookie.value.trim() : null;
  } catch (error) {
    if (isTypedCliError(error)) throw error;
    return null;
  }
}

export function selectClaudeOrganization(organizations, cookieValue) {
  if (!Array.isArray(organizations)) {
    throw new AuthRequiredError(
      CLAUDE_DOMAIN,
      'Claude /api/organizations returned a non-array response',
      CLAUDE_LOGIN_HINT,
    );
  }
  if (organizations.length === 0) {
    throw new AuthRequiredError(
      CLAUDE_DOMAIN,
      'Claude /api/organizations returned an empty list',
      CLAUDE_LOGIN_HINT,
    );
  }
  const normalizedCookie = typeof cookieValue === 'string' ? cookieValue.trim().toLowerCase() : '';
  let selected = normalizedCookie
    ? organizations.find(
      (org) => isPlainObject(org)
        && typeof org.uuid === 'string'
        && org.uuid.trim().toLowerCase() === normalizedCookie,
    )
    : null;
  const matchedByCookie = selected != null;
  if (!selected) selected = organizations[0];
  if (!isPlainObject(selected)) {
    throw malformed('Claude /api/organizations', 'Selected organization is not an object.');
  }
  const orgUuid = normalizeUuid(
    selected.uuid,
    'Claude /api/organizations',
    'Selected organization has no valid uuid.',
  );
  if (typeof selected.name !== 'string') {
    throw malformed('Claude /api/organizations', 'Selected organization has no string name.');
  }
  return { org_uuid: orgUuid, org_name: selected.name, matched_by_cookie: matchedByCookie };
}

export async function fetchClaudeAccountRaw(page) {
  return claudeFetchJson(page, '/api/account', { label: 'Claude account lookup' });
}

export async function fetchClaudeOrganizationsRaw(page) {
  return claudeFetchJson(page, '/api/organizations', { label: 'Claude organizations lookup' });
}

export async function requireClaudeIdentity(page) {
  const organizations = await fetchClaudeOrganizationsRaw(page);
  const cookieValue = await readClaudeActiveOrgCookie(page);
  const org = selectClaudeOrganization(organizations, cookieValue);
  const account = await fetchClaudeAccountRaw(page);
  if (!isPlainObject(account)) {
    throw malformed('Claude account lookup', 'Expected an account object.');
  }
  const userId = extractClaudeAccountId(account);
  if (!userId) {
    throw new CommandExecutionError(
      'Claude /api/account response has no user id',
      CLAUDE_LOGIN_HINT,
    );
  }
  return { user_id: userId, org_uuid: org.org_uuid, org_name: org.org_name };
}

function checkedLimit(n) {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new ArgumentError('limit must be 0 or a positive integer');
  }
  return n === 0 ? 0 : n;
}

export function normalizeLimit(value) {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'boolean') {
    throw new ArgumentError('limit must be 0 or a positive integer');
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new ArgumentError('limit must be 0 or a positive integer');
    }
    return checkedLimit(Number(trimmed));
  }
  if (typeof value !== 'number') {
    throw new ArgumentError('limit must be 0 or a positive integer');
  }
  return checkedLimit(value);
}

function parseConversationListItem(item, index) {
  if (!isPlainObject(item)) {
    throw malformed(LIST_LABEL, `Conversation ${index + 1} is not an object.`);
  }
  const id = normalizeUuid(item.uuid, LIST_LABEL, `Conversation ${index + 1} has no valid uuid.`);
  validateOptionalString(item.name, LIST_LABEL, `Conversation ${index + 1} name must be a string or null.`);
  const created_at = requireIsoTime(
    item.created_at,
    LIST_LABEL,
    `Conversation ${index + 1} has no valid created_at timestamp.`,
  );
  const updated_at = requireIsoTime(
    item.updated_at,
    LIST_LABEL,
    `Conversation ${index + 1} has no valid updated_at timestamp.`,
  );
  const prefix = `Conversation ${index + 1}`;
  const projectUuid = resolveProjectUuid(item, LIST_LABEL, prefix);
  const { starred, temporary } = resolveConversationFlags(item, LIST_LABEL, prefix);
  return { id, created_at, updated_at, project_uuid: projectUuid, starred, temporary };
}

export function validateConversationListItem(item, index) {
  return parseConversationListItem(item, index).id;
}

function buildConversationRow(item, index, parsed) {
  return {
    index: index + 1,
    id: parsed.id,
    title: nonEmptyString(item.name),
    created_at: parsed.created_at,
    updated_at: parsed.updated_at,
    project_uuid: parsed.project_uuid,
    starred: parsed.starred,
    temporary: parsed.temporary,
    url: `${CLAUDE_ORIGIN}/chat/${parsed.id}`,
    extras: extrasOf(item, LIST_ITEM_KNOWN_FIELDS),
  };
}

export function normalizeConversationRow(item, index) {
  const parsed = parseConversationListItem(item, index);
  return buildConversationRow(item, index, parsed);
}

async function collectConversationEntries(page, {
  orgUuid,
  limit = 0,
  pageSize = CONVERSATION_PAGE_SIZE,
  maxPages = MAX_CONVERSATION_PAGES,
} = {}) {
  const org = requireUuidArgument(orgUuid, 'orgUuid');
  const maxItems = normalizeLimit(limit);
  if (!Number.isInteger(pageSize) || pageSize <= 0) {
    throw new ArgumentError('pageSize must be a positive integer');
  }
  if (!Number.isInteger(maxPages) || maxPages <= 0) {
    throw new ArgumentError('maxPages must be a positive integer');
  }
  const entries = [];
  const seenIds = new Set();
  const seenPages = new Set();
  let offset = 0;
  let pages = 0;
  while (true) {
    if (pages >= maxPages) {
      throw new CommandExecutionError(
        `Claude conversation list exceeded ${maxPages} pages`,
        'The list cannot be enumerated completely.',
      );
    }
    const path = `/api/organizations/${org}/chat_conversations?limit=${pageSize}&offset=${offset}`;
    const payload = await claudeFetchJson(page, path, { label: LIST_LABEL });
    pages += 1;
    if (!Array.isArray(payload)) {
      throw malformed(LIST_LABEL, 'Expected an array of conversations.');
    }
    if (payload.length === 0) return entries;
    const pageEntries = payload.map((item, itemIndex) => {
      const index = entries.length + itemIndex;
      const parsed = parseConversationListItem(item, index);
      return { item, parsed, index };
    });
    const signature = JSON.stringify(pageEntries.map((entry) => entry.parsed.id));
    if (seenPages.has(signature)) {
      throw new CommandExecutionError(
        'Claude conversation list repeated a page',
        'The list cannot be enumerated completely; retry later.',
      );
    }
    seenPages.add(signature);
    for (const entry of pageEntries) {
      if (seenIds.has(entry.parsed.id)) {
        throw new CommandExecutionError(
          `Claude conversation list returned conversation ${entry.parsed.id} more than once`,
          'The list cannot be enumerated completely; retry later.',
        );
      }
      seenIds.add(entry.parsed.id);
    }
    for (const entry of pageEntries) entries.push(entry);
    if (maxItems > 0 && entries.length >= maxItems) return entries.slice(0, maxItems);
    offset += payload.length;
  }
}

export async function listConversationsRaw(page, opts = {}) {
  const entries = await collectConversationEntries(page, opts);
  return entries.map((entry) => entry.item);
}

export async function listConversations(page, opts = {}) {
  const entries = await collectConversationEntries(page, opts);
  return entries.map((entry) => buildConversationRow(entry.item, entry.index, entry.parsed));
}

export function parseClaudeConversationId(input) {
  const raw = String(input ?? '').trim();
  if (!raw) {
    throw new ArgumentError('conversation id must be a non-empty ID or claude.ai URL');
  }
  let candidate = raw;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    const match = CHAT_URL_RE.exec(raw);
    if (!match) {
      throw new ArgumentError(
        `conversation id URL must look like https://claude.ai/chat/<uuid> (got "${input}")`,
      );
    }
    candidate = match[1];
  }
  const normalized = candidate.trim().toLowerCase();
  if (!UUID_RE.test(normalized)) {
    throw new ArgumentError(
      `conversation id must be a UUID or https://claude.ai/chat/<id> URL (got "${input}")`,
    );
  }
  return normalized;
}

function validateContentBlock(block, messageIndex, blockIndex) {
  if (!isPlainObject(block)) {
    throw malformed(TRANSCRIPT_LABEL, `Message ${messageIndex + 1} block ${blockIndex + 1} is not an object.`);
  }
  if (typeof block.type !== 'string' || block.type.trim() === '') {
    throw malformed(TRANSCRIPT_LABEL, `Message ${messageIndex + 1} block ${blockIndex + 1} has no type.`);
  }
  if (block.type === 'text') {
    if (typeof block.text !== 'string') {
      throw malformed(TRANSCRIPT_LABEL, `Message ${messageIndex + 1} text block ${blockIndex + 1} requires string text.`);
    }
    return;
  }
  if (block.type === 'thinking') {
    if (typeof block.thinking !== 'string') {
      throw malformed(TRANSCRIPT_LABEL, `Message ${messageIndex + 1} thinking block ${blockIndex + 1} requires string thinking.`);
    }
    validateOptionalSignature(
      block.signature,
      TRANSCRIPT_LABEL,
      `Message ${messageIndex + 1} thinking block ${blockIndex + 1} signature must be a string.`,
    );
    return;
  }
  if (block.type === 'tool_use') {
    if (typeof block.id !== 'string' || block.id.trim() === '') {
      throw malformed(TRANSCRIPT_LABEL, `Message ${messageIndex + 1} tool_use block ${blockIndex + 1} requires id.`);
    }
    if (typeof block.name !== 'string' || block.name.trim() === '') {
      throw malformed(TRANSCRIPT_LABEL, `Message ${messageIndex + 1} tool_use block ${blockIndex + 1} requires name.`);
    }
    return;
  }
  if (block.type === 'tool_result') {
    if (typeof block.tool_use_id !== 'string' || block.tool_use_id.trim() === '') {
      throw malformed(TRANSCRIPT_LABEL, `Message ${messageIndex + 1} tool_result block ${blockIndex + 1} requires tool_use_id.`);
    }
    requireOptionalIsError(
      block.is_error,
      TRANSCRIPT_LABEL,
      `Message ${messageIndex + 1} tool_result block ${blockIndex + 1} is_error must be a boolean.`,
    );
  }
}

function analyzeTranscript(raw, { conversationId } = {}) {
  if (!isPlainObject(raw)) {
    throw malformed(TRANSCRIPT_LABEL, 'Expected a conversation object.');
  }
  const id = normalizeUuid(raw.uuid, TRANSCRIPT_LABEL, 'Conversation has no valid uuid.');
  if (conversationId != null) {
    const expected = String(conversationId).trim().toLowerCase();
    if (id !== expected) {
      throw new CommandExecutionError(
        `Claude transcript returned conversation ${id} instead of ${expected}`,
        'The requested conversation ID does not match the response.',
      );
    }
  }
  if (!Array.isArray(raw.chat_messages)) {
    throw malformed(TRANSCRIPT_LABEL, 'Expected a chat_messages array.');
  }
  const created_at = requireIsoTime(
    raw.created_at,
    TRANSCRIPT_LABEL,
    'Conversation has no valid created_at timestamp.',
  );
  const updated_at = requireIsoTime(
    raw.updated_at,
    TRANSCRIPT_LABEL,
    'Conversation has no valid updated_at timestamp.',
  );
  validateOptionalString(raw.name, TRANSCRIPT_LABEL, 'Conversation name must be a string or null.');
  validateOptionalString(raw.model, TRANSCRIPT_LABEL, 'Conversation model must be a string or null.');
  const project_uuid = resolveProjectUuid(raw, TRANSCRIPT_LABEL, 'Conversation');
  const { starred, temporary } = resolveConversationFlags(
    raw,
    TRANSCRIPT_LABEL,
    'Conversation',
  );

  const entries = [];
  const byId = new Map();
  for (let i = 0; i < raw.chat_messages.length; i += 1) {
    const message = raw.chat_messages[i];
    if (!isPlainObject(message)) {
      throw malformed(TRANSCRIPT_LABEL, `Message ${i + 1} is not an object.`);
    }
    const messageId = normalizeUuid(
      message.uuid,
      TRANSCRIPT_LABEL,
      `Message ${i + 1} has no valid uuid.`,
    );
    if (byId.has(messageId)) {
      throw malformed(TRANSCRIPT_LABEL, `Message ${i + 1} repeats uuid ${messageId}.`);
    }
    const parentId = normalizeParentMessageUuid(
      message.parent_message_uuid,
      TRANSCRIPT_LABEL,
      `Message ${i + 1} has no valid parent_message_uuid.`,
    );
    const messageCreatedAt = requireIsoTime(
      message.created_at,
      TRANSCRIPT_LABEL,
      `Message ${i + 1} has no valid created_at timestamp.`,
    );
    const messageUpdatedAt = requireIsoTime(
      message.updated_at,
      TRANSCRIPT_LABEL,
      `Message ${i + 1} has no valid updated_at timestamp.`,
    );
    if (message.content !== undefined && message.content !== null) {
      if (!Array.isArray(message.content)) {
        throw malformed(TRANSCRIPT_LABEL, `Message ${i + 1} content must be an array or null.`);
      }
      message.content.forEach((block, blockIndex) => validateContentBlock(block, i, blockIndex));
      if (message.text != null && typeof message.text !== 'string') {
        throw malformed(TRANSCRIPT_LABEL, `Message ${i + 1} text must be a string or null.`);
      }
    } else {
      if (!Object.hasOwn(message, 'text')) {
        throw malformed(
          TRANSCRIPT_LABEL,
          `Message ${i + 1} has no content array or text.`,
        );
      }
      if (typeof message.text !== 'string' && message.text !== null) {
        throw malformed(TRANSCRIPT_LABEL, `Message ${i + 1} text must be a string or null.`);
      }
    }
    if (message.sender != null && (typeof message.sender !== 'string' || message.sender.trim() === '')) {
      throw malformed(TRANSCRIPT_LABEL, `Message ${i + 1} sender must be a non-empty string or null.`);
    }
    if (message.index !== undefined && message.index !== null && (!Number.isInteger(message.index) || message.index < 0)) {
      throw malformed(TRANSCRIPT_LABEL, `Message ${i + 1} index must be a non-negative integer.`);
    }
    if (message.attachments != null && !Array.isArray(message.attachments)) {
      throw malformed(TRANSCRIPT_LABEL, `Message ${i + 1} attachments must be an array or null.`);
    }
    if (message.files != null && !Array.isArray(message.files)) {
      throw malformed(TRANSCRIPT_LABEL, `Message ${i + 1} files must be an array or null.`);
    }
    if (message.model != null && typeof message.model !== 'string') {
      throw malformed(TRANSCRIPT_LABEL, `Message ${i + 1} model must be a string or null.`);
    }
    const entry = {
      message,
      index: i,
      id: messageId,
      parentId,
      created_at: messageCreatedAt,
      updated_at: messageUpdatedAt,
    };
    entries.push(entry);
    byId.set(messageId, entry);
  }

  let rootCount = 0;
  const childCount = new Map();
  for (const entry of entries) {
    if (entry.parentId === ROOT_PARENT_SENTINEL) {
      rootCount += 1;
      continue;
    }
    if (!byId.has(entry.parentId)) {
      throw malformed(
        TRANSCRIPT_LABEL,
        `Message ${entry.index + 1} references missing parent ${entry.parentId}.`,
      );
    }
    childCount.set(entry.parentId, (childCount.get(entry.parentId) ?? 0) + 1);
  }
  if (entries.length > 0 && rootCount !== 1) {
    throw malformed(
      TRANSCRIPT_LABEL,
      `Message tree must have exactly one root message (found ${rootCount}).`,
    );
  }

  const resolved = new Map();
  for (const entry of entries) {
    if (resolved.has(entry.id)) continue;
    const path = [];
    const onPath = new Set();
    let cursor = entry;
    while (cursor && cursor.parentId !== ROOT_PARENT_SENTINEL && !resolved.has(cursor.id)) {
      if (onPath.has(cursor.id)) {
        throw malformed(TRANSCRIPT_LABEL, `Message tree contains a cycle at ${cursor.id}.`);
      }
      onPath.add(cursor.id);
      path.push(cursor.id);
      cursor = byId.get(cursor.parentId);
    }
    if (cursor && cursor.parentId === ROOT_PARENT_SENTINEL && !resolved.has(cursor.id)) {
      path.push(cursor.id);
    }
    for (const pathId of path) resolved.set(pathId, true);
  }

  const leafRaw = raw.current_leaf_message_uuid;
  let currentLeaf = null;
  if (entries.length > 0) {
    const leafId = normalizeUuid(
      leafRaw,
      TRANSCRIPT_LABEL,
      'Conversation has no valid current_leaf_message_uuid.',
    );
    if (!byId.has(leafId)) {
      throw malformed(
        TRANSCRIPT_LABEL,
        `current_leaf_message_uuid ${leafId} is not an existing message.`,
      );
    }
    if ((childCount.get(leafId) ?? 0) > 0) {
      throw malformed(
        TRANSCRIPT_LABEL,
        `current_leaf_message_uuid ${leafId} has child messages and is not a leaf.`,
      );
    }
    currentLeaf = leafId;
  } else if (leafRaw != null) {
    throw malformed(TRANSCRIPT_LABEL, 'Empty conversations must not set current_leaf_message_uuid.');
  }

  const activePath = new Set();
  if (currentLeaf) {
    let cursor = byId.get(currentLeaf);
    const guard = new Set();
    while (cursor && !guard.has(cursor.id)) {
      guard.add(cursor.id);
      activePath.add(cursor.id);
      if (cursor.parentId === ROOT_PARENT_SENTINEL) break;
      cursor = byId.get(cursor.parentId);
    }
  }

  return {
    raw,
    id,
    conversation: {
      created_at,
      updated_at,
      model: nonEmptyString(raw.model),
      name: nonEmptyString(raw.name),
      project_uuid,
      starred,
      temporary,
      current_leaf_message_uuid: currentLeaf,
      extras: extrasOf(raw, TRANSCRIPT_KNOWN_FIELDS),
    },
    entries,
    byId,
    childCount,
    activePath,
  };
}

export function validateTranscriptPayload(raw, opts = {}) {
  analyzeTranscript(raw, opts);
  return raw;
}

export function extractClaudeMessageText(message) {
  if (!isPlainObject(message)) return null;
  if (Array.isArray(message.content)) {
    const combined = message.content
      .filter(
        (block) => isPlainObject(block) && block.type === 'text' && typeof block.text === 'string',
      )
      .map((block) => block.text)
      .join('');
    if (combined !== '') return combined;
  }
  if (typeof message.text === 'string' && message.text !== '') return message.text;
  return null;
}

export function normalizeContentBlock(block) {
  const type = block.type;
  if (type === 'text') {
    return { type, text: block.text, extras: extrasOf(block, BLOCK_KNOWN_FIELDS.text) };
  }
  if (type === 'thinking') {
    return {
      type,
      thinking: block.thinking,
      signature: typeof block.signature === 'string' ? block.signature : null,
      extras: extrasOf(block, BLOCK_KNOWN_FIELDS.thinking),
    };
  }
  if (type === 'tool_use') {
    return {
      type,
      id: block.id,
      name: block.name,
      input: Object.hasOwn(block, 'input') ? block.input : null,
      extras: extrasOf(block, BLOCK_KNOWN_FIELDS.tool_use),
    };
  }
  if (type === 'tool_result') {
    return {
      type,
      tool_use_id: block.tool_use_id,
      content: Object.hasOwn(block, 'content') ? block.content : null,
      is_error: block.is_error === true,
      extras: extrasOf(block, BLOCK_KNOWN_FIELDS.tool_result),
    };
  }
  return { type, extras: extrasOf(block, new Set(['type'])) };
}

export function normalizeTranscript(raw) {
  const analysis = analyzeTranscript(raw);
  const { id, conversation, entries, activePath } = analysis;

  const normalizedMessages = entries.map((entry) => {
    const { message, index } = entry;
    const sender = nonEmptyString(message.sender);
    return {
      index: index + 1,
      id: entry.id,
      parent_id: entry.parentId,
      role: normalizeRole(sender),
      sender,
      text: extractClaudeMessageText(message),
      blocks: Array.isArray(message.content) ? message.content.map(normalizeContentBlock) : [],
      attachments: Array.isArray(message.attachments) ? message.attachments : null,
      files: Array.isArray(message.files) ? message.files : null,
      model: nonEmptyString(message.model) ?? conversation.model,
      created_at: entry.created_at,
      updated_at: entry.updated_at,
      on_active_path: activePath.has(entry.id),
      extras: extrasOf(message, MESSAGE_KNOWN_FIELDS),
    };
  });

  return {
    id,
    title: conversation.name,
    created_at: conversation.created_at,
    updated_at: conversation.updated_at,
    model: conversation.model,
    project_uuid: conversation.project_uuid,
    starred: conversation.starred,
    temporary: conversation.temporary,
    current_leaf_message_uuid: conversation.current_leaf_message_uuid,
    url: `${CLAUDE_ORIGIN}/chat/${id}`,
    extras: conversation.extras,
    messages: normalizedMessages,
  };
}

export function normalizeTranscriptRows(raw) {
  return normalizeTranscript(raw).messages;
}

async function requestTranscriptPayload(page, { orgUuid, conversationId } = {}) {
  const org = requireUuidArgument(orgUuid, 'orgUuid');
  const id = parseClaudeConversationId(conversationId);
  const onNotFound = () => new EmptyResultError(
    'claude transcript',
    `Conversation ${id} was not found for the signed-in account.`,
  );
  return claudeFetchJson(
    page,
    `/api/organizations/${org}/chat_conversations/${id}`,
    { label: TRANSCRIPT_LABEL, onNotFound, maxBytes: MAX_TRANSCRIPT_RESPONSE_BYTES },
  );
}

export async function fetchConversationTranscriptRaw(page, { orgUuid, conversationId } = {}) {
  const id = parseClaudeConversationId(conversationId);
  const raw = await requestTranscriptPayload(page, { orgUuid, conversationId: id });
  validateTranscriptPayload(raw, { conversationId: id });
  return raw;
}

export async function fetchConversationTranscript(page, { orgUuid, conversationId } = {}) {
  const raw = await requestTranscriptPayload(page, { orgUuid, conversationId });
  return normalizeTranscript(raw);
}
