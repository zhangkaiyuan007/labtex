// Turning API errors into form messages. 422 `invalid` (and the field-level 409s of the auth endpoints)
// carry zod-style issues in `details`: [{ path: ['username'], message }]. Anything else is one message for
// the whole form.

import { HttpError } from '@labtex/shared';

export type FieldErrors = Partial<Record<string, string>>;

interface Issue { path?: unknown; message?: unknown }

/** First message per top-level field of the error's issues; empty when it has none. */
export function fieldErrorsOf(err: unknown): FieldErrors {
  if (!(err instanceof HttpError) || !Array.isArray(err.details)) return {};
  const out: FieldErrors = {};
  for (const issue of err.details as Issue[]) {
    const path = Array.isArray(issue.path) ? issue.path : [];
    const key = path.map(String).join('.');
    if (key !== '' && typeof issue.message === 'string' && out[key] === undefined) out[key] = issue.message;
  }
  return out;
}

/** A message for the whole form: the server's own text for HttpErrors, a generic one otherwise. */
export function messageOf(err: unknown): string {
  if (err instanceof HttpError) return err.message;
  return '出了点问题，请稍后再试';
}

export function isHttpStatus(err: unknown, status: number): boolean {
  return err instanceof HttpError && err.status === status;
}

/** Copies text to the clipboard; false when the browser refuses (no permission, insecure context). */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (!navigator.clipboard) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
