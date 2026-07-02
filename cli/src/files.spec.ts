import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';

import { collectFiles } from './files';

const tmp = () => mkdtempSync(join(tmpdir(), 'nippy-cli-test-'));

describe('collectFiles', () => {
  it('walks a directory recursively with forward-slash relative paths', () => {
    const root = tmp();
    writeFileSync(join(root, 'index.html'), '<h1>hi</h1>');
    mkdirSync(join(root, 'assets', 'img'), { recursive: true });
    writeFileSync(join(root, 'assets', 'style.css'), 'body{}');
    writeFileSync(join(root, 'assets', 'img', 'logo.png'), Buffer.from([0x89, 0x50]));

    const files = collectFiles(root);

    expect(files.map((f) => f.path).sort()).toEqual([
      'assets/img/logo.png',
      'assets/style.css',
      'index.html',
    ]);
    const html = files.find((f) => f.path === 'index.html')!;
    expect(Buffer.from(html.content as Uint8Array).toString()).toBe('<h1>hi</h1>');
  });

  it('skips junk directories and files (.git, node_modules, .DS_Store)', () => {
    const root = tmp();
    writeFileSync(join(root, 'index.html'), 'x');
    writeFileSync(join(root, '.DS_Store'), 'junk');
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git', 'HEAD'), 'ref');
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'x');

    expect(collectFiles(root).map((f) => f.path)).toEqual(['index.html']);
  });

  it('treats a single file as a one-file site at its basename', () => {
    const root = tmp();
    const file = join(root, 'artifact.html');
    writeFileSync(file, '<h1>artifact</h1>');

    const files = collectFiles(file);
    expect(files).toHaveLength(1);
    expect(files[0].path).toBe('artifact.html');
  });

  it('unpacks a zip locally, dropping directory entries and __MACOSX junk', () => {
    const root = tmp();
    const zipPath = join(root, 'site.zip');
    const zipped = zipSync({
      'index.html': new TextEncoder().encode('<h1>zip</h1>'),
      'css/style.css': new TextEncoder().encode('body{}'),
      '__MACOSX/index.html': new TextEncoder().encode('resource fork junk'),
      '.DS_Store': new TextEncoder().encode('junk'),
    });
    writeFileSync(zipPath, zipped);

    const files = collectFiles(zipPath);
    expect(files.map((f) => f.path).sort()).toEqual(['css/style.css', 'index.html']);
    const html = files.find((f) => f.path === 'index.html')!;
    expect(new TextDecoder().decode(html.content as Uint8Array)).toBe('<h1>zip</h1>');
  });
});
