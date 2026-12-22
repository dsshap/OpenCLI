import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const fixturesDirUrl = new URL('./__fixtures__/', import.meta.url);
const fixturePath = (name) => new URL(name, fixturesDirUrl);
const readFixture = (name) => readFileSync(fixturePath(name), 'utf8');
const readJson = (name) => JSON.parse(readFixture(name));

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ROOT_SENTINEL = '00000000-0000-4000-8000-000000000000';
const ID_FIELDS = new Set([
  'uuid',
  'user_id',
  'project_uuid',
  'current_leaf_message_uuid',
  'parent_message_uuid',
  'file_uuid',
]);
const SCENARIO_KEY_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const HTML_MARKER_RE = /^<(?:!doctype|html|head|body|title)(?:[\s>/]|$)/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

const trimStart = (value) => value.trimStart();

function walk(value, visit, path = '') {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => walk(entry, visit, `${path}[${index}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      visit(key, child, path);
      walk(child, visit, path ? `${path}.${key}` : key);
    }
  }
}

const allNames = readdirSync(fixturesDirUrl);
const jsonFixtureNames = allNames.filter((name) => name.endsWith('.json'));
const fixtureFileNames = allNames.filter((name) => name.endsWith('.json') || name.endsWith('.html'));

describe('claude fixtures: inventory and hygiene', () => {
  it('parses every JSON fixture and has the README and moved contract doc', () => {
    expect(jsonFixtureNames.length).toBeGreaterThan(0);
    for (const name of allNames) {
      expect(
        name.endsWith('.json') || name.endsWith('.html') || name === 'README.md',
        name,
      ).toBe(true);
    }
    for (const name of jsonFixtureNames) {
      expect(() => readJson(name)).not.toThrow();
    }
    expect(existsSync(fixturePath('README.md'))).toBe(true);
    const contractUrl = new URL('../../docs/design/claude-history-api-contract.md', import.meta.url);
    expect(existsSync(contractUrl)).toBe(true);
    const readme = readFixture('README.md');
    expect(readme).not.toContain('../API-CONTRACT.md');
    expect(readme).toContain('docs/design/claude-history-api-contract.md');
  });

  it('uses lowercase UUIDs for all UUID-like fields', () => {
    for (const name of jsonFixtureNames) {
      const fixture = readJson(name);
      walk(fixture, (key, value, path) => {
        if (!ID_FIELDS.has(key)) return;
        if (key === 'project_uuid' && value === null) return;
        expect(typeof value, `${name}:${path}.${key}`).toBe('string');
        expect(value, `${name}:${path}.${key}`).toMatch(UUID_RE);
      });
    }
  });

  it('contains no secrets or non-synthetic email addresses', () => {
    for (const name of fixtureFileNames) {
      const content = readFixture(name);
      expect(content, name).not.toContain('sessionKey');
      expect(content, name).not.toContain('sk-ant-');
      for (const email of content.match(EMAIL_RE) ?? []) {
        expect(email, name).toBe('user@example.invalid');
      }
    }
  });
});

describe('claude fixtures: account and organizations', () => {
  it('covers primary and fallback account identity shapes', () => {
    const account = readJson('account.json');
    expect(account.uuid).toMatch(UUID_RE);

    const missingId = readJson('account-missing-id.json');
    expect(missingId.uuid).toBeUndefined();
    expect(missingId.user_id).toBeUndefined();
    expect(missingId.user?.uuid).toBeUndefined();

    const userIdFallback = readJson('account-user-id-fallback.json');
    expect(userIdFallback.uuid).toBeUndefined();
    expect(typeof userIdFallback.user_id).toBe('string');
    expect(userIdFallback.user_id.length).toBeGreaterThan(0);
    expect(userIdFallback.user_id).toMatch(UUID_RE);

    const nestedFallback = readJson('account-user-nested-fallback.json');
    expect(nestedFallback.uuid).toBeUndefined();
    expect(nestedFallback.user_id).toBeUndefined();
    expect(typeof nestedFallback.user?.uuid).toBe('string');
    expect(nestedFallback.user.uuid.length).toBeGreaterThan(0);
    expect(nestedFallback.user.uuid).toMatch(UUID_RE);
  });

  it('covers organization shapes and selects the second org via the cookie fixture', () => {
    const organizations = readJson('organizations.json');
    expect(Array.isArray(organizations)).toBe(true);
    expect(organizations.length).toBeGreaterThan(0);
    const orgIds = organizations.map((org) => org.uuid);
    for (const id of orgIds) expect(id).toMatch(UUID_RE);
    expect(new Set(orgIds).size).toBe(orgIds.length);

    expect(readJson('organizations-empty.json')).toEqual([]);
    expect(Array.isArray(readJson('organizations-non-array.json'))).toBe(false);

    const cookies = readJson('cookies.json');
    expect(Array.isArray(cookies)).toBe(true);
    expect(cookies).toHaveLength(1);
    expect(cookies[0].name).toBe('lastActiveOrg');
    expect(cookies[0].httpOnly).not.toBe(true);
    expect(cookies[0].value).toBe(organizations[1].uuid);
    expect(cookies.some((cookie) => cookie.name === 'sessionKey')).toBe(false);

    const selectOrg = (cookieValue) => organizations.find((org) => org.uuid === cookieValue)
      || organizations[0];
    expect(selectOrg(cookies[0].value)).toBe(organizations[1]);
    expect(selectOrg(undefined)).toBe(organizations[0]);
    expect(selectOrg('bbbbbbbb-0000-4000-8000-0000000000ff')).toBe(organizations[0]);
  });
});

describe('claude fixtures: pagination', () => {
  it('has ordered, disjoint, well-formed pages and a valid empty page', () => {
    const page1 = readJson('conversations-page-1.json');
    const page2 = readJson('conversations-page-2.json');

    for (const page of [page1, page2]) {
      expect(Array.isArray(page)).toBe(true);
      for (const item of page) {
        expect(item && typeof item === 'object').toBe(true);
        expect(item.uuid).toMatch(UUID_RE);
        expect(typeof item.name).toBe('string');
        expect(typeof item.created_at).toBe('string');
        expect(typeof item.updated_at).toBe('string');
      }
      const ids = page.map((item) => item.uuid);
      expect(new Set(ids).size).toBe(ids.length);
      for (let i = 1; i < page.length; i += 1) {
        expect(Date.parse(page[i - 1].updated_at)).toBeGreaterThan(Date.parse(page[i].updated_at));
      }
    }

    const allIds = [...page1, ...page2].map((item) => item.uuid);
    expect(new Set(allIds).size).toBe(allIds.length);
    expect(Date.parse(page1[page1.length - 1].updated_at))
      .toBeGreaterThan(Date.parse(page2[0].updated_at));
    expect(readJson('conversations-page-empty.json')).toEqual([]);
  });
});

describe('claude fixtures: transcript tree', () => {
  const page1 = readJson('conversations-page-1.json');
  const transcript = readJson('transcript-tree.json');
  const messages = transcript.chat_messages;
  const byId = new Map(messages.map((message) => [message.uuid, message]));
  const children = new Map(messages.map((message) => [message.uuid, []]));

  for (const message of messages) {
    if (message.parent_message_uuid !== ROOT_SENTINEL) {
      children.get(message.parent_message_uuid)?.push(message.uuid);
    }
  }

  it('round-trips the page-1 conversation UUID and project association', () => {
    const listing = page1.find((item) => item.uuid === transcript.uuid);
    expect(listing).toBeDefined();
    expect(transcript.project_uuid).toBe(listing.project_uuid);
    expect(transcript.uuid).toMatch(UUID_RE);
    expect(Array.isArray(messages)).toBe(true);
    expect(messages.length).toBeGreaterThan(0);

    const ids = messages.map((message) => message.uuid);
    for (const id of ids) expect(id).toMatch(UUID_RE);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('forms a rooted, acyclic tree with an active leaf and an inactive branch', () => {
    const roots = messages.filter((message) => message.parent_message_uuid === ROOT_SENTINEL);
    expect(roots).toHaveLength(1);

    for (const message of messages) {
      expect(typeof message.parent_message_uuid).toBe('string');
      if (message.parent_message_uuid !== ROOT_SENTINEL) {
        expect(byId.has(message.parent_message_uuid)).toBe(true);
      }

      const seen = new Set();
      let current = message;
      while (current && current.parent_message_uuid !== ROOT_SENTINEL) {
        expect(seen.has(current.uuid)).toBe(false);
        seen.add(current.uuid);
        current = byId.get(current.parent_message_uuid);
      }
    }

    const visited = new Set();
    const queue = roots.map((message) => message.uuid);
    while (queue.length > 0) {
      const id = queue.shift();
      if (visited.has(id)) continue;
      visited.add(id);
      for (const childId of children.get(id) ?? []) queue.push(childId);
    }
    expect(visited.size).toBe(messages.length);

    const currentLeafId = transcript.current_leaf_message_uuid;
    expect(byId.has(currentLeafId)).toBe(true);
    expect(children.get(currentLeafId)).toHaveLength(0);
    expect([...children.values()].some((kids) => kids.length >= 2)).toBe(true);

    const leaves = messages
      .filter((message) => (children.get(message.uuid) ?? []).length === 0)
      .map((message) => message.uuid);
    expect(leaves.length).toBeGreaterThan(1);
    expect(leaves.some((id) => id !== currentLeafId)).toBe(true);

    const inactiveLeafId = 'e0000000-0000-4000-8000-000000000004';
    expect(byId.has(inactiveLeafId)).toBe(true);
    expect(inactiveLeafId).not.toBe(currentLeafId);
    expect(children.get(inactiveLeafId)).toHaveLength(0);
  });

  it('alternates senders on non-branch edges and matches sibling senders', () => {
    for (const message of messages) {
      expect(['human', 'assistant']).toContain(message.sender);
      if (message.parent_message_uuid === ROOT_SENTINEL) continue;
      const parent = byId.get(message.parent_message_uuid);
      const siblings = messages.filter(
        (item) => item.parent_message_uuid === message.parent_message_uuid,
      );
      if (siblings.length === 1) {
        expect(message.sender).not.toBe(parent.sender);
      }
    }
    for (const [parentId, kids] of children) {
      if (kids.length > 1) {
        const senders = kids.map((id) => byId.get(id).sender);
        expect(new Set(senders).size, parentId).toBe(1);
      }
    }
  });

  it('keeps tool references, attachments, unknown fields, and display text consistent', () => {
    const toolUseIds = new Set();
    const toolResultIds = [];
    let attachmentCount = 0;

    for (const message of messages) {
      expect(Array.isArray(message.content)).toBe(true);
      const text = message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('');
      expect(message.text, message.uuid).toBe(text);

      for (const block of message.content) {
        if (block.type === 'tool_use') {
          expect(typeof block.id).toBe('string');
          toolUseIds.add(block.id);
        }
        if (block.type === 'tool_result') {
          expect(typeof block.tool_use_id).toBe('string');
          toolResultIds.push(block.tool_use_id);
        }
      }

      for (const attachment of message.attachments ?? []) {
        attachmentCount += 1;
        expect(
          (message.files ?? []).some((file) => file.file_uuid === attachment.file_uuid),
          message.uuid,
        ).toBe(true);
      }
    }

    expect(toolUseIds.size).toBeGreaterThan(0);
    expect(toolResultIds.length).toBeGreaterThan(0);
    for (const id of toolResultIds) expect(toolUseIds.has(id)).toBe(true);
    expect(attachmentCount).toBeGreaterThan(0);

    expect(transcript.platform_metadata).toEqual({ source: 'synthetic' });
    const messageKeys = messages.flatMap((message) => Object.keys(message));
    expect(messageKeys).toContain('x_client_version');
    expect(messageKeys).toContain('x_provider_flag');
    const blockTypes = messages.flatMap((message) => message.content.map((block) => block.type));
    expect(blockTypes).toContain('synthetic_extension');
  });
});

describe('claude fixtures: live-shape synthetic coverage', () => {
  const liveList = readJson('conversations-live-shape-page.json');
  const liveTranscript = readJson('transcript-live-shape.json');

  it('models a bare live-shape list page without canonical top-level aliases', () => {
    expect(Array.isArray(liveList)).toBe(true);
    expect(liveList).toHaveLength(2);
    for (const item of liveList) {
      expect(item.uuid).toMatch(UUID_RE);
      expect(item).not.toHaveProperty('project_uuid');
      expect(item).not.toHaveProperty('starred');
      expect(item).not.toHaveProperty('temporary');
      expect(typeof item.is_starred).toBe('boolean');
      expect(typeof item.is_temporary).toBe('boolean');
      expect(item).toHaveProperty('project');
      expect(item.settings && typeof item.settings === 'object').toBe(true);
      expect(item).toHaveProperty('summary');
      expect(item.platform).toBe('web');
    }
    expect(liveList[0].project?.uuid).toMatch(UUID_RE);
    expect(liveList[0].current_leaf_message_uuid).toMatch(UUID_RE);
    expect(liveList[1].project).toBeNull();
  });

  it('shares the live conversation UUID/project and models content-free live messages', () => {
    const listing = liveList.find((item) => item.uuid === liveTranscript.uuid);
    expect(listing).toBeDefined();
    expect(liveTranscript.uuid).toBe('c0000000-0000-4000-8000-000000000010');
    expect(liveTranscript.project.uuid).toBe(listing.project.uuid);
    expect(liveTranscript).not.toHaveProperty('project_uuid');
    expect(liveTranscript).not.toHaveProperty('starred');
    expect(liveTranscript).not.toHaveProperty('temporary');
    expect(liveTranscript.is_starred).toBe(listing.is_starred);
    expect(liveTranscript.is_temporary).toBe(listing.is_temporary);
    expect(liveTranscript.chat_messages.length).toBeGreaterThan(1);

    const rootMessage = liveTranscript.chat_messages[0];
    expect(rootMessage).not.toHaveProperty('parent_message_uuid');
    expect(Object.hasOwn(rootMessage, 'parent_message_uuid')).toBe(false);
    for (const message of liveTranscript.chat_messages) {
      expect(message.uuid).toMatch(UUID_RE);
      expect(message).not.toHaveProperty('content');
      expect(typeof message.text).toBe('string');
      expect(message).toHaveProperty('truncated');
      expect(message).toHaveProperty('stop_reason');
      expect(Array.isArray(message.sync_sources)).toBe(true);
    }
    for (const message of liveTranscript.chat_messages.slice(1)) {
      expect(typeof message.parent_message_uuid).toBe('string');
      expect(message.parent_message_uuid).toMatch(UUID_RE);
      expect(message.parent_message_uuid).not.toBe(ROOT_SENTINEL);
    }
    expect(liveTranscript.chat_messages.some((message) => !('model' in message))).toBe(true);
    expect(liveTranscript.chat_messages[0].attachments[0].file_uuid)
      .toBe(liveTranscript.chat_messages[0].files[0].file_uuid);

    const parentOf = (message) => (
      message.parent_message_uuid === undefined || message.parent_message_uuid === null
        ? ROOT_SENTINEL
        : message.parent_message_uuid
    );
    const roots = liveTranscript.chat_messages.filter(
      (message) => parentOf(message) === ROOT_SENTINEL,
    );
    expect(roots).toHaveLength(1);
    expect(roots[0]).toBe(rootMessage);

    const byId = new Map(liveTranscript.chat_messages.map((message) => [message.uuid, message]));
    const children = new Map(liveTranscript.chat_messages.map((message) => [message.uuid, []]));
    for (const message of liveTranscript.chat_messages) {
      const parentId = parentOf(message);
      if (parentId !== ROOT_SENTINEL) {
        expect(byId.has(parentId)).toBe(true);
        children.get(parentId)?.push(message.uuid);
      }
    }
    const currentLeaf = liveTranscript.current_leaf_message_uuid;
    expect(byId.has(currentLeaf)).toBe(true);
    expect(children.get(currentLeaf)).toHaveLength(0);
    expect([...children.values()].some((kids) => kids.length >= 2)).toBe(true);
    expect(liveTranscript.chat_messages.some((message) => message.uuid !== currentLeaf
      && (children.get(message.uuid) ?? []).length === 0)).toBe(true);

    const readme = readFixture('README.md');
    expect(readme).toContain('conversations-live-shape-page.json');
    expect(readme).toContain('transcript-live-shape.json');
    expect(readme).toMatch(/synthetic/i);
  });

  it('models a valid empty live-shape transcript without current_leaf_message_uuid', () => {
    const empty = readJson('transcript-empty.json');
    expect(Array.isArray(empty)).toBe(false);
    expect(empty.uuid).toBe('c0000000-0000-4000-8000-000000000012');
    expect(empty.uuid).toMatch(UUID_RE);
    expect(typeof empty.name).toBe('string');
    expect(typeof empty.created_at).toBe('string');
    expect(typeof empty.updated_at).toBe('string');
    expect(Number.isNaN(Date.parse(empty.created_at))).toBe(false);
    expect(Number.isNaN(Date.parse(empty.updated_at))).toBe(false);
    expect(empty.chat_messages).toEqual([]);
    expect(Array.isArray(empty.chat_messages)).toBe(true);
    expect(Object.hasOwn(empty, 'current_leaf_message_uuid')).toBe(false);
    expect(empty).not.toHaveProperty('current_leaf_message_uuid');
    expect(empty).not.toHaveProperty('project_uuid');
    expect(empty).not.toHaveProperty('starred');
    expect(empty).not.toHaveProperty('temporary');

    const readme = readFixture('README.md');
    expect(readme).toContain('transcript-empty.json');
    expect(readme).toMatch(/no `current_leaf_message_uuid`|omits|empty/i);
  });
});

describe('claude fixtures: error responses', () => {
  const errors = readJson('error-responses.json');
  const scenarioKeys = Object.keys(errors).filter((key) => key !== '_meta');

  it('has metadata and well-formed lowercase scenario keys', () => {
    expect(errors._meta).toBeTruthy();
    expect(scenarioKeys).not.toContain('_meta');
    expect(errors._meta).not.toHaveProperty('status');
    expect(errors._meta).not.toHaveProperty('transportError');
    expect(typeof errors._meta.header_case).toBe('string');
    expect(typeof errors._meta.challenge_detection).toBe('string');
    expect(errors._meta.challenge_detection).toContain('trimStart()');
    expect(typeof errors._meta.body_preview).toBe('string');
    expect(errors._meta.body_preview).toMatch(/first 100 chars/i);
    expect(errors._meta.body_preview).toMatch(/raw response body/i);
    for (const key of scenarioKeys) {
      expect(key).toMatch(SCENARIO_KEY_RE);
    }
  });

  it('has valid scenario shapes, lowercase headers, existing body files, and required keys', () => {
    for (const key of scenarioKeys) {
      const scenario = errors[key];
      if ('transportError' in scenario) {
        expect(typeof scenario.transportError).toBe('string');
        expect(scenario.transportError.length).toBeGreaterThan(0);
        expect(scenario).not.toHaveProperty('status');
        expect(scenario).not.toHaveProperty('contentType');
        continue;
      }

      expect(typeof scenario.status, key).toBe('number');
      expect(typeof scenario.contentType, key).toBe('string');
      expect(scenario.headers && typeof scenario.headers === 'object' && !Array.isArray(scenario.headers)).toBe(true);
      for (const headerName of Object.keys(scenario.headers)) {
        expect(headerName, key).toBe(headerName.toLowerCase());
      }
      const bodySources = ['body', 'bodyText', 'bodyFile'].filter((field) => field in scenario);
      expect(bodySources, key).toHaveLength(1);
      if ('bodyFile' in scenario) {
        expect(existsSync(fixturePath(scenario.bodyFile)), key).toBe(true);
      }
    }

    const requiredKeys = [
      'unauthorized-401',
      'forbidden-403',
      'not-found-404',
      'rate-limit-429',
      'server-error-500',
      'malformed-json-200',
      'empty-body-200',
      'unexpected-shape-200',
      'challenge-403-html',
      'challenge-200-html',
      'challenge-200-html-json-content-type',
      'challenge-403-html-json-content-type',
      'challenge-200-html-lowercase',
      'challenge-200-html-bom',
      'transport-network-error',
    ];
    for (const key of requiredKeys) expect(errors).toHaveProperty(key);
    expect(errors['rate-limit-429'].headers).toHaveProperty('retry-after');
  });

  it('matches the documented challenge detection rule only on challenge fixtures', () => {
    const uppercasePage = readFixture('challenge-page.html');
    const lowercasePage = readFixture('challenge-page-lowercase.html');
    const bomPage = readFixture('challenge-page-bom.html');
    expect(/^\s/.test(lowercasePage)).toBe(true);
    expect(bomPage.charCodeAt(0)).toBe(0xFEFF);
    expect(HTML_MARKER_RE.test(trimStart(uppercasePage))).toBe(true);
    expect(HTML_MARKER_RE.test(trimStart(lowercasePage))).toBe(true);
    expect(HTML_MARKER_RE.test(trimStart(bomPage))).toBe(true);

    for (const sample of [
      '<!doctype html>',
      '<!DOCTYPE HTML>',
      '<html>',
      '<HTML lang="en">',
      '<head>',
      '<body>',
      '<title>x',
    ]) {
      expect(HTML_MARKER_RE.test(trimStart(sample)), sample).toBe(true);
    }
    for (const sample of ['<htmlish', '<!doctypex', '{"a":{"b":1}}']) {
      expect(HTML_MARKER_RE.test(trimStart(sample)), sample).toBe(false);
    }

    for (const key of scenarioKeys) {
      const scenario = errors[key];
      if ('transportError' in scenario || 'bodyFile' in scenario) continue;
      const raw = 'bodyText' in scenario
        ? scenario.bodyText
        : typeof scenario.body === 'string'
          ? scenario.body
          : JSON.stringify(scenario.body);
      expect(HTML_MARKER_RE.test(trimStart(raw)), key).toBe(false);
    }
  });
});
