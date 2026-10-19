// The real client address behind reverse proxies and tunnels (REQUIREMENTS 部署目标补充; WP0.5).
//
//   clientIp(c)            — in a Hono handler or middleware
//   clientIpOf(req, config) — for a raw node:http request (the /collab WebSocket upgrade)
//
// Rule (the same as proxy-addr / Express "trust proxy" with a list):
//   - the socket peer is not a trusted proxy → the socket peer. X-Forwarded-For is ignored, so a client that
//     reaches core directly cannot pick its own address;
//   - otherwise walk X-Forwarded-For from the right (each proxy appends the address it received the request
//     from) and return the first hop that is not a trusted proxy;
//   - every hop trusted (e.g. the proxy's own health check) → the left-most hop;
//   - a hop that is not an IP address ends the walk: the last address that a trusted proxy vouched for is
//     returned instead of whatever the unparsable entry says.
// Addresses are normalised: IPv4-mapped IPv6 ('::ffff:1.2.3.4') becomes IPv4, ports, brackets and IPv6
// zone ids are dropped, IPv6 is lower-cased. So one client is one string, which is what rate limiters key on.
//
// The trusted set is startup config `http.trustedProxies` (config/boot.ts). CF-Connecting-IP is not read:
// with Cloudflare in front, its edge appends the client to X-Forwarded-For, and cloudflared (Tunnel) runs on
// the same host as core, so the default loopback entries already cover it.

import type * as http from 'node:http';
import { BlockList, isIP } from 'node:net';
import type { Context } from 'hono';
import type { BootConfig } from '../contracts.ts';
import type { AppEnv } from './app.ts';

/** A compiled `http.trustedProxies`. */
export class ProxyTrust {
  readonly #list = new BlockList();

  constructor(entries: readonly string[]) {
    for (const entry of entries) {
      const slash = entry.indexOf('/');
      const written = slash === -1 ? entry : entry.slice(0, slash);
      const addr = normalizeIp(written);
      if (addr === null) throw new Error(`not an IP address or CIDR: ${JSON.stringify(entry)}`);
      const type = isIP(addr) === 4 ? 'ipv4' : 'ipv6';
      if (slash === -1) {
        this.#list.addAddress(addr, type);
        continue;
      }
      // '::ffff:10.0.0.0/104' was normalised to IPv4, so its prefix loses the 96 bits of the mapping.
      const prefix = Number(entry.slice(slash + 1)) - (type === 'ipv4' && isIP(written) === 6 ? 96 : 0);
      if (!Number.isInteger(prefix) || prefix < 0) throw new Error(`bad CIDR prefix: ${JSON.stringify(entry)}`);
      this.#list.addSubnet(addr, prefix, type);
    }
  }

  /** `ip` must be normalised (normalizeIp). */
  has(ip: string): boolean {
    return this.#list.check(ip, isIP(ip) === 4 ? 'ipv4' : 'ipv6');
  }
}

/**
 * '1.2.3.4', '1.2.3.4:567', '[2001:DB8::1]:443', 'fe80::1%eth0', '::ffff:10.0.0.1' → canonical text
 * ('1.2.3.4', '2001:db8::1', 'fe80::1', '10.0.0.1'); null when it is not an IP address.
 */
export function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = raw.trim();
  const bracket = /^\[([^\]]+)\](?::\d+)?$/.exec(s);
  if (bracket) s = bracket[1]!;
  else if (/^[\d.]+:\d+$/.test(s)) s = s.slice(0, s.lastIndexOf(':'));
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  const family = isIP(s);
  if (family === 4) return s;
  if (family !== 6) return null;
  s = s.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  return mapped && isIP(mapped[1]!) === 4 ? mapped[1]! : s;
}

/** The client address from the socket peer and the X-Forwarded-For value (see the header for the rules). */
export function resolveClientIp(peer: string | null | undefined, forwardedFor: string | null | undefined, trust: ProxyTrust): string | null {
  const peerIp = normalizeIp(peer);
  if (peerIp === null || !forwardedFor || !trust.has(peerIp)) return peerIp;
  const hops = forwardedFor.split(',');
  let vouched = peerIp;
  for (let i = hops.length - 1; i >= 0; i--) {
    const ip = normalizeIp(hops[i]);
    if (ip === null) return vouched;
    if (!trust.has(ip)) return ip;
    vouched = ip;
  }
  return vouched;
}

const compiled = new WeakMap<BootConfig['http'], ProxyTrust>();

/** The ProxyTrust of a config, compiled once per config object. */
export function proxyTrust(config: BootConfig): ProxyTrust {
  let t = compiled.get(config.http);
  if (!t) {
    t = new ProxyTrust(config.http.trustedProxies);
    compiled.set(config.http, t);
  }
  return t;
}

/**
 * The client's address for this request; null only when there is no socket (Hono's in-process
 * app.request() in tests). WP1 uses it for login rate limits and Sessions.create({ ip }).
 */
export function clientIp(c: Context<AppEnv>): string | null {
  // @hono/node-server passes { incoming, outgoing } as the env; app.request() passes nothing.
  const env = c.env as { incoming?: http.IncomingMessage } | undefined;
  return resolveClientIp(env?.incoming?.socket?.remoteAddress, c.req.header('X-Forwarded-For'), proxyTrust(c.get('deps').config));
}

/** clientIp() for a raw node:http request, e.g. WP3's /collab upgrade handler. */
export function clientIpOf(req: http.IncomingMessage, config: BootConfig): string | null {
  const xff = req.headers['x-forwarded-for'];
  return resolveClientIp(req.socket?.remoteAddress, Array.isArray(xff) ? xff.join(', ') : xff, proxyTrust(config));
}
