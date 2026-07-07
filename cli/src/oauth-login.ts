/**
 * Browser-callback login — the RFC 8252 loopback flow against the platform's
 * OAuth 2.1 authorization server (ADR 0034), the same consent screen
 * claude.ai connectors and the Chrome extension use. The CLI registers
 * itself as a public PKCE client whose redirect URI is a one-shot listener
 * on 127.0.0.1, so `nippy login` completes without pasting anything. The
 * access token IS a scoped ApiToken and is stored exactly like a pasted one
 * (it shows up under "Connected apps" in Settings → API & MCP).
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname } from 'node:os';

import { API_BASE, WEB_BASE } from './config';

const SCOPES = 'sites:read sites:deploy';
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

/** Flow-level failure, message safe to show; callers add the --paste hint. */
export class OAuthLoginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OAuthLoginError';
  }
}

export const openInBrowser = async (url: string): Promise<void> => {
  const { exec } = await import('node:child_process');
  const cmd =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start ""' : 'xdg-open';
  exec(`${cmd} ${JSON.stringify(url)}`);
};

interface CallbackResult {
  code: string | null;
  state: string | null;
  error: string | null;
}

/** Minimal self-contained result page shown in the browser tab. */
const page = (title: string, body: string): string => `<!doctype html>
<html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;background:#fafafa;color:#0d0d1a;margin:0}main{max-width:26rem;background:#fff;border:2px solid #0d0d1a;border-radius:1rem;box-shadow:3px 3px 0 0 #dedede;padding:1.5rem;text-align:center}h1{font-size:18px;margin:0}p{color:#6b6b7d;font-size:14px;margin:8px 0 0}</style>
</head><body><main><h1>${title}</h1><p>${body}</p></main></body></html>`;

export interface LoginOptions {
  apiBase?: string;
  webBase?: string;
  timeoutMs?: number;
}

/**
 * Runs register → authorize (in the browser) → loopback callback → token
 * exchange, and returns the access token. Throws `OAuthLoginError` for
 * expected failures (declined, timed out, offline).
 */
export const loginViaBrowser = async (
  open: (url: string) => Promise<void> = openInBrowser,
  { apiBase = API_BASE, webBase = WEB_BASE, timeoutMs = LOGIN_TIMEOUT_MS }: LoginOptions = {},
): Promise<string> => {
  let settle: (result: CallbackResult) => void;
  const callback = new Promise<CallbackResult>((resolve) => (settle = resolve));

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/callback') {
      res.writeHead(404).end(); // favicon etc. — not the redirect
      return;
    }
    const error = url.searchParams.get('error');
    const ok = !error && url.searchParams.get('code') !== null;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      ok
        ? page('Logged in to Nippy', 'You can close this tab and return to the terminal.')
        : page('Login not completed', 'You can close this tab and re-run nippy login.'),
    );
    settle({ code: url.searchParams.get('code'), state: url.searchParams.get('state'), error });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  try {
    let registration: Response;
    try {
      registration = await fetch(`${apiBase}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: `Nippy CLI on ${hostname()}`,
          redirect_uris: [redirectUri],
        }),
      });
    } catch {
      throw new OAuthLoginError(`Could not reach ${apiBase} — are you online?`);
    }
    if (!registration.ok) {
      throw new OAuthLoginError('Could not start the login flow.');
    }
    const { client_id: clientId } = (await registration.json()) as { client_id: string };

    const verifier = randomBytes(48).toString('base64url');
    const state = randomBytes(12).toString('base64url');
    const authorize = new URL(`${webBase}/oauth/authorize`);
    authorize.searchParams.set('client_id', clientId);
    authorize.searchParams.set('redirect_uri', redirectUri);
    authorize.searchParams.set('response_type', 'code');
    authorize.searchParams.set('state', state);
    authorize.searchParams.set(
      'code_challenge',
      createHash('sha256').update(verifier).digest('base64url'),
    );
    authorize.searchParams.set('code_challenge_method', 'S256');
    authorize.searchParams.set('scope', SCOPES);

    console.log('Opening your browser to approve this login (sign in to nippy.host if asked)…');
    console.log(`If nothing opens, visit:\n  ${authorize.toString()}`);
    await open(authorize.toString());

    const timer = setTimeout(
      () => settle({ code: null, state: null, error: 'timeout' }),
      timeoutMs,
    );
    timer.unref?.();
    const result = await callback;
    clearTimeout(timer);

    if (result.error === 'timeout') {
      throw new OAuthLoginError('Timed out waiting for the browser approval.');
    }
    if (result.error === 'access_denied') {
      throw new OAuthLoginError('Login was cancelled on the consent screen.');
    }
    if (!result.code || result.state !== state) {
      throw new OAuthLoginError('The login flow returned an unexpected response — try again.');
    }

    const tokenRes = await fetch(`${apiBase}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: result.code,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    if (!tokenRes.ok) {
      throw new OAuthLoginError('Could not complete the login — try again.');
    }
    const { access_token: accessToken } = (await tokenRes.json()) as { access_token: string };
    return accessToken;
  } finally {
    server.close();
  }
};
