import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import { verifyGrokIdentity } from './auth.js';
import './auth.js';

const openDoms = [];

afterEach(() => {
    vi.useRealTimers();
    while (openDoms.length > 0) openDoms.pop().window.close();
});

function createGrokPage({
    url = 'https://example.com/',
    session = {},
    status = 200,
    cookies = [],
    handlers = {},
} = {}) {
    const dom = new JSDOM('', { url, runScripts: 'outside-only' });
    openDoms.push(dom);
    const fetch = vi.fn(async (input, init) => {
        const path = String(input);
        const rawEntry = handlers[path] ?? { status, body: session };
        const entry = typeof rawEntry === 'function'
            ? rawEntry({ input, init, call: fetch.mock.calls.length })
            : rawEntry;
        const effectiveStatus = entry.status ?? 200;
        return {
            ok: effectiveStatus >= 200 && effectiveStatus < 300,
            status: effectiveStatus,
            json: async () => entry.body,
        };
    });
    dom.window.fetch = fetch;
    return {
        dom,
        fetch,
        getCookies: vi.fn(async () => cookies),
        goto: vi.fn(async (nextUrl) => dom.reconfigure({ url: nextUrl })),
        wait: vi.fn(async () => {}),
        evaluate: vi.fn(async (code) => {
            const value = dom.window.eval(code);
            return await value;
        }),
    };
}

function command(name) {
    const cmd = getRegistry().get(`grok/${name}`);
    expect(cmd?.func).toBeTypeOf('function');
    return cmd;
}

const authenticatedSession = {
    status: 'authenticated',
    session: { userId: 'u-1', email: 'a@example.invalid', xUsername: 'grokker' },
};

describe('grok auth probe', () => {
    it('exports verifyGrokIdentity for direct use', () => {
        expect(verifyGrokIdentity).toBeTypeOf('function');
    });

    it('reads the current session shape without requiring a specific cookie', async () => {
        const page = createGrokPage({
            url: 'https://grok.com/c/active-thread',
            session: authenticatedSession,
        });

        await expect(command('whoami').func(page, {})).resolves.toEqual({
            logged_in: true,
            site: 'grok',
            user_id: 'u-1',
            name: 'grokker',
        });
        expect(page.getCookies).not.toHaveBeenCalled();
    });

    it('still reads the older next-auth user shape', async () => {
        const page = createGrokPage({
            url: 'https://grok.com/c/active-thread',
            session: { user: { id: 'u-2', name: 'Old Shape' } },
        });

        await expect(command('whoami').func(page, {})).resolves.toMatchObject({ user_id: 'u-2', name: 'Old Shape' });
    });

    it('reports an anonymous session as AUTH_REQUIRED', async () => {
        const page = createGrokPage({
            url: 'https://grok.com/',
            session: {},
        });

        await expect(command('whoami').func(page, {})).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    });

    it.each([401, 403])('maps HTTP %i from /api/auth/session to AuthRequiredError', async (status) => {
        const page = createGrokPage({
            url: 'https://grok.com/',
            status,
            session: { error: 'unauthorized' },
        });

        const err = await command('whoami').func(page, {}).catch(error => error);
        expect(err).toBeInstanceOf(AuthRequiredError);
        expect(err.message).toContain(`/api/auth/session HTTP ${status}`);
    });

    it('maps non-auth HTTP errors from /api/auth/session to CommandExecutionError', async () => {
        const page = createGrokPage({
            url: 'https://grok.com/',
            status: 503,
            session: {},
        });

        const err = await command('whoami').func(page, {}).catch(error => error);
        expect(err).toBeInstanceOf(CommandExecutionError);
        expect(err.message).toContain('HTTP 503 from /api/auth/session');
    });

    it('maps probe exceptions to CommandExecutionError', async () => {
        const page = createGrokPage({ url: 'https://grok.com/' });
        page.fetch.mockRejectedValueOnce(new Error('synthetic network failure'));

        const err = await command('whoami').func(page, {}).catch(error => error);
        expect(err).toBeInstanceOf(CommandExecutionError);
        expect(err.message).toContain('Grok whoami failed: synthetic network failure');
    });
});

describe('grok origin fast path', () => {
    it('reuses an already-open https://grok.com tab without navigating or waiting', async () => {
        const page = createGrokPage({
            url: 'https://grok.com/c/active-thread',
            session: authenticatedSession,
        });

        await expect(command('whoami').func(page, {})).resolves.toEqual({
            logged_in: true,
            site: 'grok',
            user_id: 'u-1',
            name: 'grokker',
        });
        expect(page.goto).not.toHaveBeenCalled();
        expect(page.wait).not.toHaveBeenCalled();
        expect(page.getCookies).not.toHaveBeenCalled();
        expect(page.fetch).toHaveBeenCalledTimes(1);
        expect(page.fetch).toHaveBeenCalledWith('/api/auth/session', {
            credentials: 'include',
            headers: { Accept: 'application/json' },
        });
    });

    it.each([
        'https://example.com/',
        'http://grok.com/',
        'https://evil.grok.com/',
        'https://grok.com.evil.test/',
        'https://www.grok.com/',
        'https://grok.com:444/',
    ])('navigates to https://grok.com/ when starting on %s', async (url) => {
        const page = createGrokPage({
            url,
            session: authenticatedSession,
        });

        await expect(command('whoami').func(page, {})).resolves.toMatchObject({
            logged_in: true,
            site: 'grok',
            user_id: 'u-1',
            name: 'grokker',
        });
        expect(page.goto).toHaveBeenCalledWith('https://grok.com/');
        expect(page.wait).toHaveBeenCalledWith(2);
        expect(page.dom.window.location.origin).toBe('https://grok.com');
        expect(page.fetch).toHaveBeenCalledTimes(1);
        expect(page.fetch).toHaveBeenCalledWith('/api/auth/session', {
            credentials: 'include',
            headers: { Accept: 'application/json' },
        });
        expect(page.goto.mock.invocationCallOrder[0]).toBeLessThan(page.fetch.mock.invocationCallOrder[0]);
    });

    it('falls back to navigating when reading location.origin throws', async () => {
        const page = createGrokPage({
            url: 'https://grok.com/c/active-thread',
            session: authenticatedSession,
        });
        const realEval = page.evaluate.getMockImplementation();
        page.evaluate
            .mockRejectedValueOnce(new Error('execution context destroyed'))
            .mockImplementation(realEval);

        await expect(command('whoami').func(page, {})).resolves.toMatchObject({
            logged_in: true,
            site: 'grok',
            user_id: 'u-1',
        });
        expect(page.goto).toHaveBeenCalledWith('https://grok.com/');
        expect(page.wait).toHaveBeenCalledWith(2);
    });
});

describe('grok auth quick check', () => {
    it('accepts current session cookie hints and ignores tracking-only cookies', async () => {
        const quickCheck = command('whoami').authStatus.quickCheck;

        await expect(quickCheck(createGrokPage({ cookies: [{ name: 'x-userid', value: 'u-1' }] })))
            .resolves.toMatchObject({ logged_in: true });
        await expect(quickCheck(createGrokPage({
            cookies: [{ name: '__cuid', value: 'anon' }, { name: 'sa-user-id', value: 'anon' }],
        }))).resolves.toMatchObject({ logged_in: false });
    });
});

describe('grok login polling', () => {
    it('does not navigate away from the sign-in page before a session cookie appears', async () => {
        vi.useFakeTimers();
        const page = createGrokPage({ session: {} });
        page.wait = vi.fn(async (seconds) => { vi.advanceTimersByTime(seconds * 1000); });

        await expect(command('login').func(page, { timeout: 6 })).rejects.toMatchObject({ code: 'TIMEOUT' });

        // One goto for the initial already-logged-in probe, one for the login page.
        expect(page.goto.mock.calls.map(([url]) => url)).toEqual(['https://grok.com/', 'https://grok.com/auth/sign-in']);
        expect(page.getCookies.mock.calls.length).toBeGreaterThan(1);
    });

    it('fast-paths identity verification on the grok.com sign-in origin after a cookie appears', async () => {
        vi.useFakeTimers();
        let authenticated = false;
        const page = createGrokPage({
            url: 'https://grok.com/auth/sign-in',
            cookies: [{ name: 'x-userid', value: 'u-1' }],
            handlers: {
                '/api/auth/session': () => ({
                    status: 200,
                    body: authenticated ? authenticatedSession : {},
                }),
            },
        });
        page.wait = vi.fn(async (seconds) => {
            authenticated = true;
            vi.advanceTimersByTime(seconds * 1000);
        });

        await expect(command('login').func(page, { timeout: 6 })).resolves.toMatchObject({
            status: 'login_complete',
            logged_in: true,
            site: 'grok',
            user_id: 'u-1',
            name: 'grokker',
        });
        // Initial anonymous probe fast-paths on grok.com (no goto/wait), then only
        // login's sign-in navigation and poll loop wait occur; poll verify adds no goto/wait.
        expect(page.goto.mock.calls.map(([url]) => url)).toEqual(['https://grok.com/auth/sign-in']);
        expect(page.wait).toHaveBeenCalledTimes(1);
        expect(page.wait).toHaveBeenCalledWith(2);
    });
});
