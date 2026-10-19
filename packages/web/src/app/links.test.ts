import { describe, expect, it } from 'vitest';
import { channelRef, links, navigate, parseAdminSection, parseChannelRef, parseId, parseProjectQuery, parseSha, safeNext, setNavigator } from './links.ts';

describe('links', () => {
  it('builds the §8.1 URLs', () => {
    expect(links.channel(12, 'acl-2027')).toBe('/c/12-acl-2027');
    expect(links.topic(12, 5)).toBe('/c/12/t/5');
    expect(links.message(12, 5, 99, 'acl-2027')).toBe('/c/12-acl-2027/t/5/m/99');
    expect(links.project(3)).toBe('/p/3');
    expect(links.project(3, { thread: 8 })).toBe('/p/3?thread=8');
    expect(links.project(3, { quote: 1, file: 2, line: 40 })).toBe('/p/3?quote=1&file=2&line=40');
    expect(links.history(3)).toBe('/p/3/history');
    expect(links.history(3, 'a'.repeat(40))).toBe(`/p/3/history/${'a'.repeat(40)}`);
    expect(links.projectChat(3)).toBe('/p/3/chat');
    expect(links.admin()).toBe('/admin');
    expect(links.admin('users')).toBe('/admin/users');
    expect(links.login('/c/1')).toBe('/login?next=%2Fc%2F1');
    expect(links.login('/')).toBe('/login');
    expect(links.invite('ab_c-1')).toBe('/invite/ab_c-1');
  });

  it('leaves non-ASCII slugs out of channel refs', () => {
    expect(channelRef(4, '组会')).toBe('4');
    expect(channelRef(4, null)).toBe('4');
    expect(channelRef(4, 'reading-group')).toBe('4-reading-group');
  });

  it('parses channel refs by their leading number', () => {
    expect(parseChannelRef('12')).toEqual({ channelId: 12, slug: null });
    expect(parseChannelRef('12-acl-2027')).toEqual({ channelId: 12, slug: 'acl-2027' });
    expect(parseChannelRef('abc')).toBeNull();
    expect(parseChannelRef('0')).toBeNull();
    expect(parseChannelRef('12x')).toBeNull();
  });

  it('validates ids, shas and admin sections like the server (§4.1)', () => {
    expect(parseId('7')).toBe(7);
    expect(parseId('07')).toBeNull();
    expect(parseId('-1')).toBeNull();
    expect(parseId('1.5')).toBeNull();
    expect(parseId(undefined)).toBeNull();
    expect(parseSha('f'.repeat(40))).toBe('f'.repeat(40));
    expect(parseSha('F'.repeat(40))).toBeNull();
    expect(parseSha('abc')).toBeNull();
    expect(parseAdminSection(undefined)).toBe('settings');
    expect(parseAdminSection('compile')).toBe('compile');
    expect(parseAdminSection('net')).toBe('net');
    expect(parseAdminSection('nope')).toBeNull();
  });

  it('parses the workspace query', () => {
    expect(parseProjectQuery('?quote=5&follow=2&bogus=1&line=x')).toEqual({ quote: 5, follow: 2 });
    expect(parseProjectQuery('thread=3')).toEqual({ thread: 3 });
  });

  it('carries the log flag (?logs=1) through links and back', () => {
    expect(links.project(4, { logs: 1 })).toBe('/p/4?logs=1');
    expect(links.project(4, { file: 2, line: 9, logs: 1 })).toBe('/p/4?file=2&line=9&logs=1');
    expect(parseProjectQuery('?logs=1&file=2')).toEqual({ file: 2, logs: 1 });
    // A flag, not an id: anything but 1 is ignored.
    expect(parseProjectQuery('?logs=2')).toEqual({});
    expect(parseProjectQuery('?logs=')).toEqual({});
    expect(parseProjectQuery('?logs=true')).toEqual({});
  });

  it('only follows same-origin paths after login', () => {
    expect(safeNext('/c/1?x=2')).toBe('/c/1?x=2');
    expect(safeNext('https://evil.example')).toBe('/');
    expect(safeNext('//evil.example')).toBe('/');
    expect(safeNext('/\\evil.example')).toBe('/');
    expect(safeNext(null)).toBe('/');
  });

  it('navigates through the installed navigator', () => {
    const seen: string[] = [];
    const restore = setNavigator(to => seen.push(to));
    navigate('/p/1');
    restore();
    expect(seen).toEqual(['/p/1']);
  });
});
