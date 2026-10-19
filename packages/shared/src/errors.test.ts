import { describe, expect, it } from 'vitest';
import { ERROR_STATUS, HttpError, NotImplementedError, isApiErrorBody, isHttpError } from './errors.ts';

describe('HttpError', () => {
  it('maps codes to the §4.1 statuses', () => {
    expect(ERROR_STATUS).toMatchObject({
      unauthenticated: 401, forbidden: 403, not_found: 404, conflict: 409, invalid: 422, gone: 410,
      too_large: 413, limit_reached: 403, rate_limited: 429, unavailable: 503, internal: 500,
    });
    expect(new HttpError('gone', 'expired', { reason: 'expired' }).status).toBe(410);
  });

  it('serialises to the wire format, omitting absent details', () => {
    expect(new HttpError('conflict', 'path exists', { path: 'a.tex' }).toBody())
      .toEqual({ error: { code: 'conflict', message: 'path exists', details: { path: 'a.tex' } } });
    expect(new HttpError('not_found', 'no such project').toBody()).toEqual({ error: { code: 'not_found', message: 'no such project' } });
  });

  it('is recognisable', () => {
    const e = new HttpError('forbidden', 'no');
    expect(isHttpError(e)).toBe(true);
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('HttpError');
    expect(isHttpError(new Error('x'))).toBe(false);
    expect(new NotImplementedError('channels.addMember').message).toBe('not implemented: channels.addMember');
  });

  it('recognises error bodies', () => {
    expect(isApiErrorBody({ error: { code: 'invalid', message: 'bad', details: [] } })).toBe(true);
    expect(isApiErrorBody({ error: { code: 'toString', message: 'bad' } })).toBe(false);
    expect(isApiErrorBody({ error: 'busy' })).toBe(false);
    expect(isApiErrorBody(null)).toBe(false);
  });
});
