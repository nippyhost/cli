import type { LocalFile } from './client';
import { NippyError } from './errors';

/**
 * The inline-file shape the MCP tools accept: UTF-8 text by default, base64
 * for small binaries, or a `sourceUrl` to fetch instead of inlining. Tool
 * arguments are emitted by the model, so base64 costs ~1.37× the file size
 * in output tokens — the caps below keep the inline path to sizes where that
 * trade is sane; anything bigger goes through the presigned flow
 * (`start_upload`) or the CLI.
 *
 * Keep the decode rules and caps in lockstep with the copy in
 * `apps/backend/src/mcp/remote-tools.ts` (the backend cannot import
 * workspace libs at runtime — its deploy ships only package.json deps).
 * Known divergence: the stdio server runs on the user's machine, so its
 * `sourceUrl` fetch may reach localhost/private hosts (their dev server) —
 * the hosted copy must not, and carries SSRF guards instead.
 */
export interface McpToolFile {
  path: string;
  content?: string;
  sourceUrl?: string;
  encoding?: 'utf8' | 'base64';
  sha256?: string;
}

export const MCP_INLINE_FILE_LIMIT_BYTES = 4 * 1024 * 1024;
export const MCP_INLINE_CALL_LIMIT_BYTES = 12 * 1024 * 1024;
export const MCP_SOURCE_URL_LIMIT_BYTES = 25 * 1024 * 1024;
const SOURCE_URL_TIMEOUT_MS = 10_000;

const MB = (bytes: number): string => `${Math.round(bytes / 1024 / 1024)} MB`;

/** Strict base64 shape — whitespace is tolerated (stripped), nothing else. */
const BASE64_SHAPE = /^[A-Za-z0-9+/]*={0,2}$/;

const decodeBase64 = (path: string, content: string): Uint8Array => {
  const compact = content.replace(/\s+/g, '');
  // Name the exact defect: agents fix "invalid character at offset 8134" on
  // the first try, where a generic "not valid base64" forces re-guessing.
  if (!BASE64_SHAPE.test(compact)) {
    const at = [...compact].findIndex((c) => !/[A-Za-z0-9+/=]/.test(c));
    const detail =
      at >= 0
        ? `invalid character ${JSON.stringify(compact[at])} at offset ${at}`
        : 'misplaced "=" padding — it may only end the content';
    throw new NippyError(
      'validation',
      `"${path}": content is not valid base64 (${detail}). Send standard base64 (A–Z a–z 0–9 + / with = padding), or omit encoding for UTF-8 text.`,
    );
  }
  if (compact.length % 4 !== 0) {
    throw new NippyError(
      'validation',
      `"${path}": content is not valid base64 — its length (${compact.length} after removing whitespace) leaves a remainder of ${compact.length % 4} when divided by 4; base64 comes in 4-character blocks. The content was likely truncated.`,
    );
  }
  const binary = atob(compact);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

/** Enforces an optional declared hash; mismatches name both hashes. */
const verifyDeclaredSha256 = async (
  path: string,
  bytes: Uint8Array,
  declared: string | undefined,
): Promise<void> => {
  if (declared === undefined) return;
  const digest = await crypto.subtle.digest(
    'SHA-256',
    bytes.slice().buffer as ArrayBuffer,
  );
  const actual = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  if (actual !== declared.toLowerCase()) {
    throw new NippyError(
      'validation',
      `"${path}": sha256 mismatch — declared ${declared}, decoded bytes hash to ${actual} (${bytes.byteLength} bytes). Nothing was published; re-check the content or encoding.`,
    );
  }
};

/** Fetches a `sourceUrl` file with a byte cap and a fast timeout. */
const fetchSourceUrl = async (
  path: string,
  rawUrl: string,
): Promise<Uint8Array> => {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new NippyError('validation', `"${path}": sourceUrl is not a valid URL.`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new NippyError(
      'validation',
      `"${path}": sourceUrl must be http(s), got ${url.protocol.replace(':', '')}.`,
    );
  }
  const res = await fetch(url, {
    signal: AbortSignal.timeout(SOURCE_URL_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new NippyError(
      'network',
      `"${path}": fetching sourceUrl failed (HTTP ${res.status}). Nothing was published.`,
    );
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > MCP_SOURCE_URL_LIMIT_BYTES) {
    throw new NippyError(
      'validation',
      `"${path}": sourceUrl content exceeds ${MB(MCP_SOURCE_URL_LIMIT_BYTES)}. Deploy it with the CLI (npx @nippyhost/cli deploy) instead.`,
    );
  }
  return bytes;
};

/**
 * Decodes inline MCP tool files into publishable bytes, enforcing the
 * per-file and per-call inline caps with messages an agent can act on.
 */
export const decodeMcpFiles = (files: McpToolFile[]): LocalFile[] => {
  let total = 0;
  return files.map((f) => {
    const bytes =
      f.encoding === 'base64'
        ? decodeBase64(f.path, f.content as string)
        : new TextEncoder().encode(f.content as string);
    if (bytes.byteLength > MCP_INLINE_FILE_LIMIT_BYTES) {
      throw new NippyError(
        'validation',
        `"${f.path}" is ${MB(bytes.byteLength)} decoded — the inline limit is ${MB(
          MCP_INLINE_FILE_LIMIT_BYTES,
        )} per file. Upload larger files with the presigned flow (start_upload) or the CLI (npx @nippyhost/cli deploy).`,
      );
    }
    total += bytes.byteLength;
    if (total > MCP_INLINE_CALL_LIMIT_BYTES) {
      throw new NippyError(
        'validation',
        `This call carries more than ${MB(
          MCP_INLINE_CALL_LIMIT_BYTES,
        )} of decoded content. Split it into multiple update_site calls, or use the presigned flow (start_upload) / the CLI for big batches.`,
      );
    }
    return { path: f.path, content: bytes };
  });
};

/**
 * Resolves the mixed inline/sourceUrl file list to bytes, order preserved.
 * Inline files go through the inline caps (they cost model tokens); fetched
 * files carry only the larger fetch cap. Both get optional sha256
 * verification.
 */
export const resolveMcpFiles = async (
  files: McpToolFile[],
): Promise<LocalFile[]> => {
  for (const f of files) {
    if ((f.content === undefined) === (f.sourceUrl === undefined)) {
      throw new NippyError(
        'validation',
        `"${f.path}": pass exactly one of content or sourceUrl.`,
      );
    }
  }
  const inline = decodeMcpFiles(files.filter((f) => f.sourceUrl === undefined));
  let inlineAt = 0;
  const out: LocalFile[] = [];
  for (const f of files) {
    const bytes =
      f.sourceUrl === undefined
        ? (inline[inlineAt++].content as Uint8Array)
        : await fetchSourceUrl(f.path, f.sourceUrl);
    await verifyDeclaredSha256(f.path, bytes, f.sha256);
    out.push({ path: f.path, content: bytes });
  }
  return out;
};
