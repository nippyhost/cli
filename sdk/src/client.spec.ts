import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NippyClient } from './client';
import { NippyError } from './errors';

type Handler = (url: string, init: RequestInit) => Response | undefined;

/**
 * Routes global fetch through an ordered handler list; unhandled requests
 * fail the test loudly. Also records every request for assertions.
 */
const requests: { url: string; init: RequestInit }[] = [];
let handlers: Handler[] = [];

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const client = () =>
  new NippyClient({ token: 'nippy_testtoken', userAgent: 'nippy-sdk-test/0.0.0' });

beforeEach(() => {
  requests.length = 0;
  handlers = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ url, init });
      for (const handler of handlers) {
        const res = handler(url, init);
        if (res) return res;
      }
      throw new Error(`Unhandled fetch: ${init.method ?? 'GET'} ${url}`);
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

const presign = (names: string[]) => ({
  uploadBatchId: 'batch-1',
  subdomain: 'demo',
  expiresAt: new Date(Date.now() + 900_000).toISOString(),
  files: names.map((name) => ({
    name,
    key: `sites/demo/live/${name}`,
    uploadUrl: `https://r2.example/${encodeURIComponent(name)}`,
  })),
});

describe('createSite', () => {
  it('runs init → presigned PUTs → finalize and returns the live URL', async () => {
    handlers.push((url, init) => {
      if (url.endsWith('/sites/uploads/init')) return json(presign(['index.html', 'app.js']));
      if (url.startsWith('https://r2.example/')) return new Response(null, { status: 200 });
      if (url.endsWith('/sites/uploads/finalize'))
        return json({ status: 'live', siteId: 'site-1' });
      return undefined;
    });

    const result = await client().createSite(
      [
        { path: 'index.html', content: '<h1>hi</h1>' },
        { path: 'app.js', content: 'console.log(1)' },
      ],
      { name: 'demo' },
    );

    expect(result).toMatchObject({
      siteId: 'site-1',
      subdomain: 'demo',
      url: 'https://demo.nippy.site',
      status: 'live',
      filesUploaded: 2,
    });

    const puts = requests.filter((r) => r.init.method === 'PUT');
    expect(puts).toHaveLength(2);
    const htmlPut = puts.find((r) => r.url.includes('index.html'))!;
    expect((htmlPut.init.headers as Record<string, string>)['Content-Type']).toBe('text/html; charset=utf-8');

    const initReq = requests.find((r) => r.url.endsWith('/sites/uploads/init'))!;
    expect((initReq.init.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer nippy_testtoken',
    );
    const initBody = JSON.parse(initReq.init.body as string);
    expect(initBody.files).toEqual([
      { name: 'index.html', size: 11, contentType: 'text/html; charset=utf-8' },
      { name: 'app.js', size: 14, contentType: 'text/javascript; charset=utf-8' },
    ]);
  });

  it('uses the subdomain returned by init (collision suffixing) in the URL', async () => {
    handlers.push((url) => {
      if (url.endsWith('/sites/uploads/init'))
        return json({ ...presign(['index.html']), subdomain: 'demo-2' });
      if (url.startsWith('https://r2.example/')) return new Response(null, { status: 200 });
      if (url.endsWith('/sites/uploads/finalize'))
        return json({ status: 'live', siteId: 'site-1' });
      return undefined;
    });

    const result = await client().createSite([{ path: 'index.html', content: 'x' }], {
      name: 'demo',
    });
    expect(result.url).toBe('https://demo-2.nippy.site');
  });

  it('rejects illegal batches locally, before any network call', async () => {
    await expect(
      client().createSite([{ path: '../evil.html', content: 'x' }], { name: 'demo' }),
    ).rejects.toMatchObject({ kind: 'validation' });
    expect(requests).toHaveLength(0);
  });

  it('maps 402 plan limits to honest upgrade copy', async () => {
    handlers.push((url) => {
      if (url.endsWith('/sites/uploads/init'))
        return json(
          { message: 'This upload exceeds the Free plan limit of 26214400 bytes.' },
          402,
        );
      return undefined;
    });

    const err = await client()
      .createSite([{ path: 'index.html', content: 'x' }], { name: 'demo' })
      .catch((e: NippyError) => e);
    expect(err.kind).toBe('plan-limit');
    expect(err.message).toContain('Free plan limit');
    expect(err.message).toContain('nippy.host/pricing');
  });

  it('surfaces failed R2 PUTs as retryable network errors', async () => {
    handlers.push((url) => {
      if (url.endsWith('/sites/uploads/init')) return json(presign(['index.html']));
      if (url.startsWith('https://r2.example/')) return new Response(null, { status: 500 });
      return undefined;
    });

    const err = await client()
      .createSite([{ path: 'index.html', content: 'x' }], { name: 'demo' })
      .catch((e: NippyError) => e);
    expect(err.kind).toBe('network');
    expect(err.message).toContain('retry the deploy');
  });
});

describe('redeploySite', () => {
  it('upserts local files and deletes remote-only paths in one revision', async () => {
    handlers.push((url, init) => {
      if (url.endsWith('/sites/site-1') && (init.method ?? 'GET') === 'GET')
        return json({ id: 'site-1', subdomain: 'demo', status: 'live' });
      if (url.endsWith('/sites/site-1/files')) {
        return json({
          files: [
            { path: 'index.html', size: 10 },
            { path: 'old-page.html', size: 20 },
          ],
        });
      }
      if (url.endsWith('/sites/site-1/revisions/init'))
        return json(presign(['index.html', 'new.css']));
      if (url.startsWith('https://r2.example/')) return new Response(null, { status: 200 });
      if (url.endsWith('/revisions/batch-1/finalize')) return json({ ok: true });
      return undefined;
    });

    const result = await client().redeploySite('site-1', [
      { path: 'index.html', content: 'updated' },
      { path: 'new.css', content: 'body{}' },
    ]);

    expect(result.url).toBe('https://demo.nippy.site');
    const revInit = requests.find((r) => r.url.endsWith('/revisions/init'))!;
    const body = JSON.parse(revInit.init.body as string);
    expect(body.deletes).toEqual(['old-page.html']);
    expect(body.upserts.map((u: { name: string }) => u.name)).toEqual([
      'index.html',
      'new.css',
    ]);
  });

  it('maps the one-pending-revision 409 to a pending-revision error', async () => {
    handlers.push((url, init) => {
      if (url.endsWith('/sites/site-1') && (init.method ?? 'GET') === 'GET')
        return json({ id: 'site-1', subdomain: 'demo', status: 'live' });
      if (url.endsWith('/sites/site-1/files')) return json({ files: [] });
      if (url.endsWith('/revisions/init'))
        return json({ message: 'A revision is already pending for this site' }, 409);
      return undefined;
    });

    const err = await client()
      .redeploySite('site-1', [{ path: 'index.html', content: 'x' }])
      .catch((e: NippyError) => e);
    expect(err.kind).toBe('pending-revision');
  });
});

describe('scope errors', () => {
  it('maps token-scope 403s to scope errors pointing at token settings', async () => {
    handlers.push((url) => {
      if (url.includes('/sites?'))
        return json(
          { message: 'API token is missing required scope(s): sites:read' },
          403,
        );
      return undefined;
    });

    const err = await client()
      .listSites()
      .catch((e: NippyError) => e);
    expect(err.kind).toBe('scope');
    expect(err.message).toContain('settings/api-tokens');
  });
});
