import { describe, expect, it } from 'vitest';
import { fillPath, parsePathParam, parsePathParams, routeParamNames, splitRoute } from './routes.ts';

describe('route keys', () => {
  it('splits method and path', () => {
    expect(splitRoute('PATCH /api/files/:fileId')).toEqual({ method: 'PATCH', path: '/api/files/:fileId' });
    expect(routeParamNames('GET /api/projects/:projectId/builds/:buildId/synctex/pdf')).toEqual(['projectId', 'buildId']);
    expect(routeParamNames('GET /api/users')).toEqual([]);
  });

  it('fills paths, encoding values', () => {
    expect(fillPath('POST /api/topics/:topicId/messages', { topicId: 3 })).toBe('/api/topics/3/messages');
    expect(fillPath('PUT /api/me/dictionary/:word', { word: 'naïve/x' })).toBe('/api/me/dictionary/na%C3%AFve%2Fx');
    expect(fillPath('GET /api/users', {})).toBe('/api/users');
  });

  it('parses and validates path parameters (§4.1: malformed → 404)', () => {
    const route = 'GET /api/projects/:projectId/builds/:buildId/synctex/code';
    expect(parsePathParams(route, { projectId: '12', buildId: 'mgqakhhc-a1b2' })).toEqual({ projectId: 12, buildId: 'mgqakhhc-a1b2' });
    expect(parsePathParams(route, { projectId: '012', buildId: 'mgqakhhc-a1b2' })).toBe(null);
    expect(parsePathParams(route, { projectId: '12', buildId: 'MGQ-a1b2' })).toBe(null);
    expect(parsePathParams(route, { projectId: '12' })).toBe(null);
    expect(parsePathParams('PUT /api/projects/:projectId/history/labels/:sha', { projectId: '1', sha: 'a'.repeat(40) }))
      .toEqual({ projectId: 1, sha: 'a'.repeat(40) });
  });

  it.each([
    ['fileId', '0', null], ['fileId', '-1', null], ['fileId', '1e3', null], ['fileId', '99999999999999999', null],
    ['fileId', '7', 7],
    ['sha', 'A'.repeat(40), null], ['sha', 'a'.repeat(39), null],
    ['buildId', 'abcdefgh-1234', 'abcdefgh-1234'], ['buildId', 'abcdefg-1234', null],
    ['token', 'abc_DEF-123', 'abc_DEF-123'], ['token', 'a/b', null],
    ['word', 'Überblick', 'Überblick'], ['word', 'two words', null], ['word', '', null],
  ])('%s=%j → %j', (name, raw, want) => {
    expect(parsePathParam(name, raw)).toBe(want);
  });
});
