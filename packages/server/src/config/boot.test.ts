import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  ConfigError, DEFAULT_MAX_BODY_BYTES, isIpOrCidr, loadBootConfig, parseBootConfig, publicOrigin, readWorkerSecret,
} from './boot.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'labtex-config-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const minimal = {
  listen: { host: '127.0.0.1', port: 3001 },
  publicUrl: 'https://tex.lab.example',
  dataDir: '/var/lib/labtex',
  cookieSecure: true,
  worker: { runner: 'fake' },
};

function writeConfig(obj: unknown, name = 'core.json'): string {
  const p = join(dir, name);
  writeFileSync(p, JSON.stringify(obj));
  return p;
}

describe('BootConfig', () => {
  test('defaults: devOrigins [], webDist null, worker url and secretFile', () => {
    const c = parseBootConfig(minimal, '/etc/labtex');
    expect(c).toMatchObject({ devOrigins: [], webDist: null, worker: { runner: 'fake', url: 'http://127.0.0.1:3101', secretFile: null } });
    expect(publicOrigin(c)).toBe('https://tex.lab.example');
    expect(c.http).toEqual({ trustedProxies: ['127.0.0.1', '::1'], maxBodyBytes: 100 * 1024 * 1024 });
    expect(DEFAULT_MAX_BODY_BYTES).toBe(104_857_600);
  });

  test('http: trustedProxies takes IPs and CIDRs; maxBodyBytes is an integer ≥ 1 KiB; partial sections keep defaults', () => {
    const c = parseBootConfig({ ...minimal, http: { trustedProxies: ['10.0.0.0/8', '2001:db8::/32', '203.0.113.5'] } }, '/');
    expect(c.http).toEqual({ trustedProxies: ['10.0.0.0/8', '2001:db8::/32', '203.0.113.5'], maxBodyBytes: DEFAULT_MAX_BODY_BYTES });
    expect(parseBootConfig({ ...minimal, http: { maxBodyBytes: 4096 } }, '/').http.trustedProxies).toEqual(['127.0.0.1', '::1']);
    expect(parseBootConfig({ ...minimal, http: { trustedProxies: [] } }, '/').http.trustedProxies).toEqual([]);
    expect(() => parseBootConfig({ ...minimal, http: { trustedProxies: ['localhost'] } }, '/')).toThrow(/http\.trustedProxies\.0/);
    expect(() => parseBootConfig({ ...minimal, http: { maxBodyBytes: 100.5 } }, '/')).toThrow(/http\.maxBodyBytes/);
    expect(() => parseBootConfig({ ...minimal, http: { maxBodyBytes: 10 } }, '/')).toThrow(/http\.maxBodyBytes/);
    expect(() => parseBootConfig({ ...minimal, http: { trustProxy: true } }, '/')).toThrow(/http/);
  });

  test('isIpOrCidr', () => {
    for (const ok of ['127.0.0.1', '::1', '10.0.0.0/8', '0.0.0.0/0', '1.2.3.4/32', '2001:db8::/32', '::/0', 'fe80::/128', '::ffff:10.0.0.0/104']) {
      expect(isIpOrCidr(ok), ok).toBe(true);
    }
    for (const bad of ['', 'localhost', '10.0.0.0/33', '::/129', '10.0.0.0/', '10.0.0.0/8/8', '10.0.0/8', '1.2.3.4:80', '[::1]', '10.0.0.0/-1', '10.0.0.0/08x']) {
      expect(isIpOrCidr(bad), bad).toBe(false);
    }
  });

  test('--config wins over LABTEX_CONFIG; relative paths resolve against the file; env overrides', () => {
    const p = writeConfig({ ...minimal, dataDir: './data', webDist: 'dist', worker: { runner: 'http', secretFile: 'secret' } });
    const other = writeConfig({ ...minimal, publicUrl: 'https://other.example' }, 'other.json');
    const c = loadBootConfig({ argv: ['--config', p], env: { LABTEX_CONFIG: other }, cwd: '/' });
    expect(c.publicUrl).toBe('https://tex.lab.example');
    expect(c.dataDir).toBe(join(dir, 'data'));
    expect(c.webDist).toBe(join(dir, 'dist'));
    expect(c.worker.secretFile).toBe(join(dir, 'secret'));

    const e = loadBootConfig({
      argv: [], cwd: '/srv',
      env: { LABTEX_CONFIG: p, LABTEX_PORT: '4310', LABTEX_DATA_DIR: 'e2e-data', LABTEX_WORKER_URL: 'http://127.0.0.1:4311' },
    });
    expect(e.listen.port).toBe(4310);
    expect(e.dataDir).toBe('/srv/e2e-data');
    expect(e.worker.url).toBe('http://127.0.0.1:4311');
  });

  test('errors name the bad fields', () => {
    expect(() => parseBootConfig({ ...minimal, extra: 1 }, '/')).toThrow(ConfigError);
    expect(() => parseBootConfig({ ...minimal, listen: { host: 'x', port: 70000 } }, '/')).toThrow(/listen\.port/);
    expect(() => parseBootConfig({ ...minimal, devOrigins: ['http://localhost:5173/'] }, '/')).toThrow(/devOrigins\.0/);
    expect(() => parseBootConfig({ ...minimal, worker: { runner: 'http' } }, '/')).toThrow(/worker\.secretFile/);
    expect(() => loadBootConfig({ argv: ['--config', join(dir, 'missing.json')], env: {} })).toThrow(/cannot read/);
    expect(() => loadBootConfig({ argv: ['--config', writeConfig([1, 2])], env: {} })).toThrow(/JSON object/);
    expect(() => loadBootConfig({ argv: ['--config', writeConfig(minimal)], env: { LABTEX_PORT: 'abc' } })).toThrow(/LABTEX_PORT/);
  });

  test('the repository dev config validates and uses the fake runner', () => {
    const path = fileURLToPath(new URL('../../../../labtex.dev.json', import.meta.url));
    const c = loadBootConfig({ argv: ['--config', path], env: {} });
    expect(c.worker.runner).toBe('fake');
    expect(c.cookieSecure).toBe(false);
    expect(c.devOrigins).toContain('http://localhost:5173');
    expect(c.http).toEqual({ trustedProxies: ['127.0.0.1', '::1'], maxBodyBytes: DEFAULT_MAX_BODY_BYTES });
  });

  test('readWorkerSecret', () => {
    writeFileSync(join(dir, 's'), '  abc\n');
    expect(readWorkerSecret(parseBootConfig({ ...minimal, worker: { runner: 'http', secretFile: 's' } }, dir))).toBe('abc');
    expect(readWorkerSecret(parseBootConfig(minimal, dir))).toBeNull();
  });
});
