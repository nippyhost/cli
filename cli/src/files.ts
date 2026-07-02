import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';

import { unzipSync } from 'fflate';
import type { LocalFile } from '@nippy/publish-sdk';

/** Junk that should never ship to a site. */
const SKIP_DIRS = new Set(['.git', 'node_modules', '.DS_Store']);
const SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db']);

const walk = (root: string, dir: string, out: LocalFile[]): void => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(root, join(dir, entry.name), out);
      continue;
    }
    if (!entry.isFile() || SKIP_FILES.has(entry.name)) continue;
    const abs = join(dir, entry.name);
    out.push({
      path: relative(root, abs).split(sep).join('/'),
      content: readFileSync(abs),
    });
  }
};

/**
 * Turns a deploy target into the file batch the SDK expects:
 * - directory → recursive contents (paths relative to it)
 * - `.zip` → unpacked locally (the platform has no server-side extraction)
 * - single file → one-file site at its basename
 */
export const collectFiles = (target: string): LocalFile[] => {
  const stat = statSync(target);

  if (stat.isDirectory()) {
    const out: LocalFile[] = [];
    walk(target, target, out);
    return out;
  }

  if (target.toLowerCase().endsWith('.zip')) {
    const unzipped = unzipSync(readFileSync(target), {
      filter: (file) =>
        !file.name.endsWith('/') &&
        !file.name.startsWith('__MACOSX/') &&
        !SKIP_FILES.has(basename(file.name)),
    });
    return Object.entries(unzipped).map(([path, bytes]) => ({ path, content: bytes }));
  }

  return [{ path: basename(target), content: readFileSync(target) }];
};
