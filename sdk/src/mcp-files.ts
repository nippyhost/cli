import type { LocalFile } from './client';
import { NippyError } from './errors';

/**
 * The inline-file shape the MCP tools accept: UTF-8 text by default, or
 * base64 for small binaries. Tool arguments are emitted by the model, so
 * base64 costs ~1.37× the file size in output tokens — the caps below keep
 * the inline path to sizes where that trade is sane; anything bigger goes
 * through the presigned flow (`start_upload`) or the CLI.
 *
 * Keep the decode rules and caps in lockstep with the copy in
 * `apps/backend/src/mcp/remote-tools.ts` (the backend cannot import
 * workspace libs at runtime — its deploy ships only package.json deps).
 */
export interface McpToolFile {
  path: string;
  content: string;
  encoding?: 'utf8' | 'base64';
}

export const MCP_INLINE_FILE_LIMIT_BYTES = 4 * 1024 * 1024;
export const MCP_INLINE_CALL_LIMIT_BYTES = 12 * 1024 * 1024;

const MB = (bytes: number): string => `${Math.round(bytes / 1024 / 1024)} MB`;

/** Strict base64 shape — whitespace is tolerated (stripped), nothing else. */
const BASE64_SHAPE = /^[A-Za-z0-9+/]*={0,2}$/;

const decodeBase64 = (path: string, content: string): Uint8Array => {
  const compact = content.replace(/\s+/g, '');
  if (compact.length % 4 !== 0 || !BASE64_SHAPE.test(compact)) {
    throw new NippyError(
      'validation',
      `"${path}": content is not valid base64. Send standard base64 (A–Z a–z 0–9 + / with = padding), or omit encoding for UTF-8 text.`,
    );
  }
  const binary = atob(compact);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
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
        ? decodeBase64(f.path, f.content)
        : new TextEncoder().encode(f.content);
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
