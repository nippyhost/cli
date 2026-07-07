import { describe, expect, it } from 'vitest';

import {
  decodeMcpFiles,
  MCP_INLINE_CALL_LIMIT_BYTES,
  MCP_INLINE_FILE_LIMIT_BYTES,
} from './mcp-files';
import { NippyError } from './errors';

const b64 = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes));

describe('decodeMcpFiles', () => {
  it('encodes utf8 content (the default) to bytes', () => {
    const [file] = decodeMcpFiles([{ path: 'a.txt', content: 'héllo — £' }]);
    expect(file.path).toBe('a.txt');
    expect(new TextDecoder().decode(file.content as Uint8Array)).toBe(
      'héllo — £',
    );
  });

  it('decodes base64 content to the original bytes', () => {
    const original = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    const [file] = decodeMcpFiles([
      { path: 'img.png', content: b64(original), encoding: 'base64' },
    ]);
    expect(Array.from(file.content as Uint8Array)).toEqual(
      Array.from(original),
    );
  });

  it('tolerates whitespace inside base64 (line-wrapped input)', () => {
    const original = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const wrapped = b64(original).replace(/(.{4})/g, '$1\n');
    const [file] = decodeMcpFiles([
      { path: 'b.bin', content: wrapped, encoding: 'base64' },
    ]);
    expect(Array.from(file.content as Uint8Array)).toEqual(
      Array.from(original),
    );
  });

  it.each([
    ['not base64 at all', 'this is % not base64!'],
    ['wrong padding length', 'abcde'],
  ])('rejects invalid base64 (%s) with an actionable message', (_case, bad) => {
    expect(() =>
      decodeMcpFiles([{ path: 'x.bin', content: bad, encoding: 'base64' }]),
    ).toThrowError(NippyError);
    expect(() =>
      decodeMcpFiles([{ path: 'x.bin', content: bad, encoding: 'base64' }]),
    ).toThrowError(/not valid base64/);
  });

  it('rejects a single file over the per-file cap, naming the alternatives', () => {
    const over = 'a'.repeat(MCP_INLINE_FILE_LIMIT_BYTES + 1);
    expect(() =>
      decodeMcpFiles([{ path: 'big.txt', content: over }]),
    ).toThrowError(/start_upload/);
  });

  it('rejects a call over the total cap even when each file is under it', () => {
    const chunk = 'a'.repeat(MCP_INLINE_FILE_LIMIT_BYTES);
    const files = Array.from({ length: 4 }, (_, i) => ({
      path: `f${i}.txt`,
      content: chunk,
    }));
    expect(MCP_INLINE_FILE_LIMIT_BYTES * 4).toBeGreaterThan(
      MCP_INLINE_CALL_LIMIT_BYTES,
    );
    expect(() => decodeMcpFiles(files)).toThrowError(/more than 12 MB/);
  });

  it('accepts a batch exactly at the call cap', () => {
    const chunk = 'a'.repeat(MCP_INLINE_CALL_LIMIT_BYTES / 3);
    const files = Array.from({ length: 3 }, (_, i) => ({
      path: `f${i}.txt`,
      content: chunk,
    }));
    expect(decodeMcpFiles(files)).toHaveLength(3);
  });
});
