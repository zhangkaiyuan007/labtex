// clientIp: X-Forwarded-For is believed only from trusted proxies, and only up to the first untrusted hop.

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, test } from 'vitest';
import { parseBootConfig } from '../config/boot.ts';
import { startTestServer, type TestServer } from '../testing/server.ts';
import type { App } from './app.ts';
import { clientIp, clientIpOf, normalizeIp, ProxyTrust, resolveClientIp } from './client-ip.ts';

/** Response JSON for assertions (the DOM lib types it as unknown). */
const read = (res: Response): Promise<any> => res.json();

describe('normalizeIp', () => {
  test('canonical forms', () => {
    expect(normalizeIp('1.2.3.4')).toBe('1.2.3.4');
    expect(normalizeIp(' 1.2.3.4 ')).toBe('1.2.3.4');
    expect(normalizeIp('1.2.3.4:5678')).toBe('1.2.3.4');
    expect(normalizeIp('::ffff:10.0.0.1')).toBe('10.0.0.1');
    expect(normalizeIp('::FFFF:10.0.0.1')).toBe('10.0.0.1');
    expect(normalizeIp('2001:DB8::1')).toBe('2001:db8::1');
    expect(normalizeIp('[2001:db8::1]:443')).toBe('2001:db8::1');
    expect(normalizeIp('[::1]')).toBe('::1');
    expect(normalizeIp('fe80::1%eth0')).toBe('fe80::1');
  });

  test('anything else is null', () => {
    for (const bad of [undefined, null, '', 'unknown', 'example.com', '1.2.3', '1.2.3.4.5', '256.0.0.1', '[1.2.3.4', '_hidden', '1.2.3.4:x']) {
      expect(normalizeIp(bad), String(bad)).toBeNull();
    }
  });
});

describe('ProxyTrust', () => {
  test('addresses and CIDRs of both families; IPv4-mapped entries count as IPv4', () => {
    const t = new ProxyTrust(['127.0.0.1', '::1', '10.0.0.0/8', '2001:db8::/32', '::ffff:192.168.0.0/112']);
    expect(['127.0.0.1', '::1', '10.255.0.1', '2001:db8:1::5', '192.168.3.4'].map(ip => t.has(ip))).toEqual([true, true, true, true, true]);
    expect(['127.0.0.2', '11.0.0.1', '2001:db9::1', '192.169.0.1', '::2'].map(ip => t.has(ip))).toEqual([false, false, false, false, false]);
    expect(new ProxyTrust([]).has('127.0.0.1')).toBe(false);
    expect(() => new ProxyTrust(['localhost'])).toThrow(/not an IP/);
  });
});

describe('resolveClientIp', () => {
  const trust = new ProxyTrust(['127.0.0.1', '::1', '10.0.0.0/8']);

  test('an untrusted peer is the client, whatever X-Forwarded-For claims (spoofing)', () => {
    expect(resolveClientIp('203.0.113.9', '1.1.1.1', trust)).toBe('203.0.113.9');
    expect(resolveClientIp('203.0.113.9', '127.0.0.1', trust)).toBe('203.0.113.9');
    expect(resolveClientIp('::ffff:203.0.113.9', '1.1.1.1', trust)).toBe('203.0.113.9');
  });

  test('a trusted peer: the right-most hop that is not a trusted proxy', () => {
    expect(resolveClientIp('127.0.0.1', '198.51.100.7', trust)).toBe('198.51.100.7');
    // The client prepended a fake address; the proxy appended the real one.
    expect(resolveClientIp('127.0.0.1', '1.1.1.1, 198.51.100.7', trust)).toBe('198.51.100.7');
    // Two proxies of ours (CDN edge in 10/8 → Caddy on loopback): skip both.
    expect(resolveClientIp('::ffff:127.0.0.1', '1.1.1.1, 198.51.100.7, 10.1.2.3', trust)).toBe('198.51.100.7');
    expect(resolveClientIp('::1', '[2001:db8::7]:5000', trust)).toBe('2001:db8::7');
  });

  test('no header, all hops trusted, unparsable hops', () => {
    expect(resolveClientIp('127.0.0.1', undefined, trust)).toBe('127.0.0.1');
    expect(resolveClientIp('127.0.0.1', '', trust)).toBe('127.0.0.1');
    expect(resolveClientIp('127.0.0.1', '10.0.0.5, 10.0.0.6', trust)).toBe('10.0.0.5');
    // An entry that is not an address stops the walk at the last address a trusted proxy vouched for.
    expect(resolveClientIp('127.0.0.1', '198.51.100.7, unknown', trust)).toBe('127.0.0.1');
    expect(resolveClientIp('127.0.0.1', 'garbage, 10.0.0.6', trust)).toBe('10.0.0.6');
    expect(resolveClientIp('127.0.0.1', '198.51.100.7,,', trust)).toBe('127.0.0.1');
    expect(resolveClientIp(undefined, '198.51.100.7', trust)).toBeNull();
  });
});

describe('against a real server (socket peer 127.0.0.1)', () => {
  const mount = (app: App) => {
    app.get('/api/test/ip', c => c.json({ ip: clientIp(c) }));
  };
  const ipOf = async (s: TestServer, xff?: string) =>
    (await read(await fetch(`${s.url}/api/test/ip`, { headers: xff === undefined ? {} : { 'X-Forwarded-For': xff } }))).ip;

  test('default trustedProxies (loopback): the proxy-supplied address is used', async () => {
    const s = await startTestServer({ mount });
    try {
      expect(s.deps.config.http.trustedProxies).toEqual(['127.0.0.1', '::1']);
      expect(await ipOf(s)).toBe('127.0.0.1');
      expect(await ipOf(s, '198.51.100.7')).toBe('198.51.100.7');
      expect(await ipOf(s, '6.6.6.6, 198.51.100.7')).toBe('198.51.100.7');
      // No socket at all (in-process request): null rather than a guess.
      expect(await read(await s.core.app.request('/api/test/ip', { headers: { 'X-Forwarded-For': '1.1.1.1' } }))).toEqual({ ip: null });
    } finally {
      await s.close();
    }
  });

  test('peer not trusted: a spoofed X-Forwarded-For is ignored', async () => {
    const s = await startTestServer({ mount, http: { trustedProxies: ['10.0.0.0/8'] } });
    try {
      expect(await ipOf(s, '198.51.100.7')).toBe('127.0.0.1');
      expect(await ipOf(s, '10.0.0.1')).toBe('127.0.0.1');
    } finally {
      await s.close();
    }
  });

  test('clientIpOf reads a raw node:http request the same way (WebSocket upgrades)', async () => {
    const trusted = parseBootConfig({
      listen: { host: '127.0.0.1', port: 0 }, publicUrl: 'http://x', dataDir: '/d', cookieSecure: false, worker: { runner: 'fake' },
    }, '/');
    const untrusted = { ...trusted, http: { ...trusted.http, trustedProxies: [] } };
    const seen: Array<[string | null, string | null]> = [];
    const server = http.createServer((req, res) => {
      seen.push([clientIpOf(req, trusted), clientIpOf(req, untrusted)]);
      res.end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      await fetch(`http://127.0.0.1:${port}/`, { headers: { 'X-Forwarded-For': '198.51.100.7' } });
      expect(seen).toEqual([['198.51.100.7', '127.0.0.1']]);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});
