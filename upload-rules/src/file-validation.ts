/**
 * File-level validation rules for incoming upload batches.
 *
 * Pure functions, no side-effects — easy to unit-test exhaustively.
 */

/**
 * Absolute system ceilings — a structural safety net applied to *every* upload
 * regardless of plan (protects R2 / the worker from absurd batches, and rejects
 * oversized guest batches before an account is provisioned). The per-PLAN byte
 * limits (Free 25 MB … Max 500 MB) are enforced separately by `QuotaService`
 * against `PLAN_CATALOG`. Keep this ≥ the largest plan's `uploadBytes`.
 */
export const MAX_TOTAL_BYTES = 500 * 1024 * 1024; // 500 MB (absolute, not the plan cap)
export const MAX_PER_FILE_BYTES = MAX_TOTAL_BYTES;
export const MAX_FILES_PER_BATCH = 500;
export const MAX_FILENAME_LENGTH = 255;
export const RESERVED_PREFIX = '__platform/';

export type FileValidationError =
  | 'invalid-name'
  | 'name-too-long'
  | 'reserved-prefix'
  | 'invalid-size'
  | 'per-file-too-large';

export interface FileValidationFailure {
  name: string;
  error: FileValidationError;
  message: string;
}

export interface FileValidationInput {
  name: string;
  size: number;
  contentType: string;
}

const HAS_PATH_TRAVERSAL = (name: string): boolean =>
  name.includes('..') ||
  name.includes('\0') ||
  name.startsWith('/') ||
  name.startsWith('\\');

const HAS_CONTROL_CHARS = (name: string): boolean => {
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    // C0 controls (0x00-0x1F) and DEL (0x7F).
    if ((code >= 0 && code <= 0x1f) || code === 0x7f) return true;
  }
  return false;
};

const validateOne = (
  file: FileValidationInput,
): FileValidationFailure | null => {
  const { name, size } = file;

  if (!name || typeof name !== 'string') {
    return {
      name: name ?? '',
      error: 'invalid-name',
      message: 'Filename is required',
    };
  }

  if (name.length > MAX_FILENAME_LENGTH) {
    return {
      name,
      error: 'name-too-long',
      message: `Filename exceeds ${MAX_FILENAME_LENGTH} characters`,
    };
  }

  if (HAS_PATH_TRAVERSAL(name) || HAS_CONTROL_CHARS(name)) {
    return {
      name,
      error: 'invalid-name',
      message: 'Filename contains illegal characters',
    };
  }

  if (name.startsWith(RESERVED_PREFIX)) {
    return {
      name,
      error: 'reserved-prefix',
      message: `Filename uses reserved prefix "${RESERVED_PREFIX}"`,
    };
  }

  if (!Number.isFinite(size) || size < 0) {
    return { name, error: 'invalid-size', message: 'File size is invalid' };
  }

  if (size > MAX_PER_FILE_BYTES) {
    return {
      name,
      error: 'per-file-too-large',
      message: `File exceeds the per-file limit of ${MAX_PER_FILE_BYTES} bytes`,
    };
  }

  return null;
};

export interface BatchValidationResult {
  ok: boolean;
  failures: FileValidationFailure[];
  /** Top-level errors (e.g. count, total size) — present even if no per-file failures. */
  topLevelErrors: string[];
}

export const validateBatch = (
  files: readonly FileValidationInput[],
): BatchValidationResult => {
  const failures: FileValidationFailure[] = [];
  const topLevelErrors: string[] = [];

  if (files.length === 0) {
    topLevelErrors.push('No files in batch');
  }

  if (files.length > MAX_FILES_PER_BATCH) {
    topLevelErrors.push(
      `Batch exceeds the ${MAX_FILES_PER_BATCH}-file limit (got ${files.length})`,
    );
  }

  let total = 0;
  for (const file of files) {
    const failure = validateOne(file);
    if (failure) {
      failures.push(failure);
    }
    if (Number.isFinite(file.size) && file.size > 0) {
      total += file.size;
    }
  }

  if (total > MAX_TOTAL_BYTES) {
    topLevelErrors.push(
      `Batch total ${total} bytes exceeds the ${MAX_TOTAL_BYTES} byte cap`,
    );
  }

  return {
    ok: failures.length === 0 && topLevelErrors.length === 0,
    failures,
    topLevelErrors,
  };
};
