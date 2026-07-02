import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  MAX_FILES_PER_BATCH,
  MAX_FILENAME_LENGTH,
  MAX_TOTAL_BYTES,
  validateBatch,
  type FileValidationError,
} from './file-validation';

interface SingleFileVector {
  name: string;
  size: number;
  expectError: FileValidationError | null;
}

interface Vectors {
  singleFile: SingleFileVector[];
  nameTooLongLength: number;
  batch: { maxFiles: number; maxTotalBytes: number; emptyBatchIsError: boolean };
}

/**
 * Drift guard: these vectors are ALSO asserted by the backend's
 * `file-validation.utils.spec.ts` against its own (authoritative) copy of the
 * rules. Change a rule in one place only and one of the two suites fails.
 */
const vectors = JSON.parse(
  readFileSync(join(__dirname, '..', 'test-vectors.json'), 'utf8'),
) as Vectors;

const file = (name: string, size: number) => ({ name, size, contentType: 'application/octet-stream' });

describe('upload-rules ↔ backend shared vectors', () => {
  for (const vector of vectors.singleFile) {
    const label = JSON.stringify(vector.name).slice(0, 40);
    it(`${label} (${vector.size}B) → ${vector.expectError ?? 'ok'}`, () => {
      const result = validateBatch([file(vector.name, vector.size)]);
      if (vector.expectError === null) {
        expect(result.ok).toBe(true);
      } else {
        expect(result.ok).toBe(false);
        expect(result.failures[0]?.error).toBe(vector.expectError);
      }
    });
  }

  it('rejects names at the shared too-long length', () => {
    expect(vectors.nameTooLongLength).toBe(MAX_FILENAME_LENGTH + 1);
    const result = validateBatch([file('a'.repeat(vectors.nameTooLongLength), 10)]);
    expect(result.failures[0]?.error).toBe('name-too-long');
  });

  it('shares the batch ceilings', () => {
    expect(vectors.batch.maxFiles).toBe(MAX_FILES_PER_BATCH);
    expect(vectors.batch.maxTotalBytes).toBe(MAX_TOTAL_BYTES);
  });

  it('flags an empty batch when the vectors say so', () => {
    const result = validateBatch([]);
    expect(result.ok).toBe(!vectors.batch.emptyBatchIsError);
  });

  it('flags a batch over the file-count ceiling', () => {
    const files = Array.from({ length: vectors.batch.maxFiles + 1 }, (_, i) =>
      file(`f${i}.txt`, 1),
    );
    const result = validateBatch(files);
    expect(result.ok).toBe(false);
    expect(result.topLevelErrors.some((e) => e.includes('file limit'))).toBe(true);
  });

  it('flags a batch over the total-bytes ceiling', () => {
    const half = Math.ceil((vectors.batch.maxTotalBytes + 2) / 2);
    const result = validateBatch([file('a.bin', half), file('b.bin', half)]);
    expect(result.ok).toBe(false);
    expect(result.topLevelErrors.some((e) => e.includes('byte cap'))).toBe(true);
  });
});
