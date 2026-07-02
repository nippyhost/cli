import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Point the config store at a throwaway home before importing the module.
// (The factory is hoisted above imports, so the temp dir is created inside it.)
vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>();
  const { mkdtempSync } = await import('node:fs');
  const { join: joinPath } = await import('node:path');
  const home = mkdtempSync(joinPath(os.tmpdir(), 'nippy-cli-home-'));
  (globalThis as Record<string, unknown>).__nippyFakeHome = home;
  return { ...os, homedir: () => home };
});

import { clearToken, resolveToken, storeToken, tokenSource } from './config';

const fakeHome = (globalThis as Record<string, unknown>).__nippyFakeHome as string;

describe('config token store', () => {
  beforeEach(() => {
    delete process.env.NIPPY_TOKEN;
    clearToken();
  });
  afterEach(() => {
    delete process.env.NIPPY_TOKEN;
  });

  it('reports none when nothing is stored', () => {
    expect(tokenSource()).toBe('none');
    expect(resolveToken()).toBeUndefined();
  });

  it('stores a token at ~/.config/nippy/config.json with 0600', () => {
    const path = storeToken('nippy_abc');

    expect(path).toBe(join(fakeHome, '.config', 'nippy', 'config.json'));
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ token: 'nippy_abc' });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(resolveToken()).toBe('nippy_abc');
    expect(tokenSource()).toBe('config');
  });

  it('lets NIPPY_TOKEN override the stored login (the CI path)', () => {
    storeToken('nippy_stored');
    process.env.NIPPY_TOKEN = 'nippy_env';

    expect(resolveToken()).toBe('nippy_env');
    expect(tokenSource()).toBe('env');
  });

  it('clearToken forgets the stored token and is idempotent', () => {
    storeToken('nippy_abc');
    expect(clearToken()).toBe(true);
    expect(clearToken()).toBe(false);
    expect(resolveToken()).toBeUndefined();
  });
});
