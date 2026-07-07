import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { loginViaBrowser, OAuthLoginError } from './oauth-login';

/**
 * A fake authorization server covering the two endpoints the loopback flow
 * calls; the "browser" is a callback that follows the redirect immediately.
 */
const startFakeAS = async () => {
  const calls: {
    register?: { client_name: string; redirect_uris: string[] };
    token?: URLSearchParams;
  } = {};
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      if (req.url === '/oauth/register') {
        calls.register = JSON.parse(body);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ client_id: 'client-1' }));
      } else if (req.url === '/oauth/token') {
        calls.token = new URLSearchParams(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'nippy_fromoauth', token_type: 'Bearer' }));
      } else {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, calls, close: () => server.close() };
};

/** Parse the authorize URL the flow hands to the "browser". */
const parseAuthorize = (url: string) => {
  const u = new URL(url);
  return {
    redirectUri: u.searchParams.get('redirect_uri')!,
    state: u.searchParams.get('state')!,
    challenge: u.searchParams.get('code_challenge')!,
    scope: u.searchParams.get('scope'),
    clientId: u.searchParams.get('client_id'),
  };
};

describe('loginViaBrowser', () => {
  afterEach(() => vi.restoreAllMocks());

  it('completes the loopback flow: register → authorize → callback → token', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const as = await startFakeAS();
    let authorize!: ReturnType<typeof parseAuthorize>;

    const token = await loginViaBrowser(
      async (url) => {
        authorize = parseAuthorize(url);
        // The user approves: the consent page redirects to the loopback.
        const redirect = new URL(authorize.redirectUri);
        redirect.searchParams.set('code', 'authcode-1');
        redirect.searchParams.set('state', authorize.state);
        const res = await fetch(redirect);
        expect(res.status).toBe(200);
        expect(await res.text()).toContain('Logged in to Nippy');
      },
      { apiBase: as.baseUrl, webBase: 'https://web.example' },
    );

    expect(token).toBe('nippy_fromoauth');
    // Registered a loopback redirect for this run's ephemeral port.
    expect(as.calls.register!.redirect_uris[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(authorize.clientId).toBe('client-1');
    expect(authorize.scope).toBe('sites:read sites:deploy');
    // The exchange carries the code and a PKCE verifier hashing to the challenge.
    expect(as.calls.token!.get('grant_type')).toBe('authorization_code');
    expect(as.calls.token!.get('code')).toBe('authcode-1');
    const verifier = as.calls.token!.get('code_verifier')!;
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(authorize.challenge);
    as.close();
  });

  it('surfaces a consent-screen cancel as a friendly error', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const as = await startFakeAS();

    await expect(
      loginViaBrowser(
        async (url) => {
          const { redirectUri, state } = parseAuthorize(url);
          const redirect = new URL(redirectUri);
          redirect.searchParams.set('error', 'access_denied');
          redirect.searchParams.set('state', state);
          await fetch(redirect);
        },
        { apiBase: as.baseUrl, webBase: 'https://web.example' },
      ),
    ).rejects.toThrow(/cancelled on the consent screen/);
    as.close();
  });

  it('rejects a callback whose state does not match (CSRF guard)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const as = await startFakeAS();

    await expect(
      loginViaBrowser(
        async (url) => {
          const { redirectUri } = parseAuthorize(url);
          const redirect = new URL(redirectUri);
          redirect.searchParams.set('code', 'authcode-1');
          redirect.searchParams.set('state', 'forged');
          await fetch(redirect);
        },
        { apiBase: as.baseUrl, webBase: 'https://web.example' },
      ),
    ).rejects.toThrow(OAuthLoginError);
    expect(as.calls.token).toBeUndefined(); // never exchanged
    as.close();
  });

  it('times out when the browser approval never arrives', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const as = await startFakeAS();

    await expect(
      loginViaBrowser(async () => undefined, {
        apiBase: as.baseUrl,
        webBase: 'https://web.example',
        timeoutMs: 50,
      }),
    ).rejects.toThrow(/Timed out/);
    as.close();
  });
});
