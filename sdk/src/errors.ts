import { ResponseError } from '@nippy/api-client-fetch';

/** Machine-readable category a caller (CLI/MCP) can branch on. */
export type NippyErrorKind =
  | 'auth' // 401 — bad/revoked token
  | 'plan-limit' // 402 — a quota (storage, upload size, live sites) was hit
  | 'feature-unavailable' // 403 — plan lacks the feature (password, meta, …)
  | 'scope' // 403 — the token lacks a scope / endpoint is session-only
  | 'pending-revision' // 409 — another revision is mid-flight for this site
  | 'validation' // 400
  | 'not-found' // 404
  | 'network'
  | 'unknown';

/**
 * The one error type the SDK throws. `message` is written to be relayed
 * verbatim to an end user (or by an LLM to its user) — honest about plan
 * limits, never inventing capabilities.
 */
export class NippyError extends Error {
  constructor(
    readonly kind: NippyErrorKind,
    message: string,
    readonly status?: number,
    /** API error-body extras callers can branch on without string-matching. */
    readonly details: { code?: string; dimension?: string } = {},
  ) {
    super(message);
    this.name = 'NippyError';
  }
}

interface ApiErrorBody {
  message?: string | string[];
  error?: string;
  statusCode?: number;
  /** Stable machine code (e.g. PREVIEW_EXPIRED) on preview conflicts. */
  code?: string;
  /** Which plan limit a 402 hit (sites / previews / uploadBytes / …). */
  dimension?: string;
}

const bodyMessage = (body: ApiErrorBody): string | undefined => {
  if (Array.isArray(body.message)) return body.message.join('; ');
  return body.message;
};

/**
 * Maps a failed API call to a `NippyError` with actionable copy. The upgrade
 * pointer is included only where an upgrade genuinely lifts the limit.
 */
export const toNippyError = async (err: unknown): Promise<NippyError> => {
  if (err instanceof NippyError) return err;

  if (err instanceof ResponseError) {
    const status = err.response.status;
    let body: ApiErrorBody = {};
    try {
      body = (await err.response.clone().json()) as ApiErrorBody;
    } catch {
      // Non-JSON body — fall through to the generic copy below.
    }
    const detail = bodyMessage(body);

    switch (status) {
      case 401:
        return new NippyError(
          'auth',
          'This API token was rejected (revoked, expired, or mistyped). Create a new one at https://nippy.host/settings/api-tokens.',
          status,
        );
      case 402:
        return new NippyError(
          'plan-limit',
          `${detail ?? 'A plan limit was reached.'} See plans at https://nippy.host/pricing.`,
          status,
          { dimension: body.dimension },
        );
      case 403: {
        const isScope =
          detail?.includes('API token') || detail?.includes('scope');
        if (isScope) {
          return new NippyError(
            'scope',
            `${detail} Manage token scopes at https://nippy.host/settings/api-tokens.`,
            status,
          );
        }
        return new NippyError(
          'feature-unavailable',
          `${detail ?? 'This feature is not available on the current plan.'} See plans at https://nippy.host/pricing.`,
          status,
        );
      }
      case 404:
        return new NippyError('not-found', detail ?? 'Not found.', status);
      case 409:
        return new NippyError(
          'pending-revision',
          detail ??
            'Another update for this site is still in flight — wait for it to finish (or its 15-minute window to lapse) and retry.',
          status,
          { code: body.code },
        );
      case 400:
        return new NippyError('validation', detail ?? 'Invalid request.', status);
      default:
        return new NippyError(
          'unknown',
          detail ?? `Request failed with HTTP ${status}.`,
          status,
        );
    }
  }

  if (err instanceof Error) {
    return new NippyError('network', `Network error: ${err.message}`);
  }
  return new NippyError('unknown', String(err));
};
