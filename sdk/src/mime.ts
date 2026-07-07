/**
 * Minimal extension → MIME map for the publish path. The worker serves files
 * by its own (richer) mapping; this one only needs to be *stable* — `init`
 * presigns each file with the declared type and the R2 PUT must repeat it
 * byte-for-byte, so the SDK owns the declaration end to end.
 */
// Text-based types carry an explicit charset: this SDK always writes UTF-8
// bytes, and browsers decode parameter-less `text/*` as Windows-1252, which
// mangles every non-ASCII character. Keep the text entries in lockstep with
// the map in `apps/backend/src/mcp/remote-tools.ts`.
const MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  pdf: 'application/pdf',
  zip: 'application/zip',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  wasm: 'application/wasm',
  map: 'application/json; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  webmanifest: 'application/manifest+json',
};

export const contentTypeFor = (path: string): string => {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  return MIME[ext] ?? 'application/octet-stream';
};
