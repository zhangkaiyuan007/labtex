// API error codes and the error type every server module throws (ARCH §4.1, §2.2 rule 7).
// Wire format: { "error": { "code": ErrorCode, "message": string, "details"?: unknown } }.

export type ErrorCode =
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'invalid'
  | 'gone'
  | 'too_large'
  | 'limit_reached'
  | 'rate_limited'
  | 'unavailable'
  | 'internal';

/** HTTP status for each code (§4.1 table). */
export const ERROR_STATUS: Readonly<Record<ErrorCode, number>> = {
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  invalid: 422,
  gone: 410,
  too_large: 413,
  limit_reached: 403,
  rate_limited: 429,
  unavailable: 503,
  internal: 500,
};

/** `details.reason` of a 410 from the invite endpoints (§4.2). */
export type GoneReason = 'expired' | 'revoked' | 'used_up';

export interface ApiErrorBody {
  error: { code: ErrorCode; message: string; details?: unknown };
}

/**
 * Thrown by handlers and services; http/route.ts turns it into the §4.1 body and status. The message is
 * shown to users as-is, so it must not leak internals; put machine-readable data in `details`.
 */
export class HttpError extends Error {
  override readonly name = 'HttpError';
  readonly code: ErrorCode;
  readonly details: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }

  get status(): number {
    return ERROR_STATUS[this.code];
  }

  toBody(): ApiErrorBody {
    return { error: { code: this.code, message: this.message, ...(this.details === undefined ? {} : { details: this.details }) } };
  }
}

export function isHttpError(e: unknown): e is HttpError {
  return e instanceof HttpError;
}

/** Narrows an unknown JSON value to the §4.1 error body (used by the web client to rebuild HttpError). */
export function isApiErrorBody(v: unknown): v is ApiErrorBody {
  if (typeof v !== 'object' || v === null) return false;
  const err = (v as { error?: unknown }).error;
  return (
    typeof err === 'object' && err !== null &&
    typeof (err as { code?: unknown }).code === 'string' && Object.hasOwn(ERROR_STATUS, (err as { code: string }).code) &&
    typeof (err as { message?: unknown }).message === 'string'
  );
}

/**
 * Thrown by WP0's placeholder stubs until the owning work package fills them in (ARCH §2.2 rule 1).
 * Deliberately not an HttpError: hitting one is a bug, surfaced as 500 `internal`.
 */
export class NotImplementedError extends Error {
  override readonly name = 'NotImplementedError';
  constructor(what: string) {
    super(`not implemented: ${what}`);
  }
}
