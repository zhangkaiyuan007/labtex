// The files in deploy/ (ARCH §10, §11 WP10): every configuration sample passes the validation the programs
// themselves apply, and the files agree with each other — ports, paths, secrets, trusted proxies, upload
// limits — so that following deploy/RUNBOOK.md yields a consistent installation. Checks that need a tool the
// machine may lack (nft in a user namespace, systemd-analyze, a built labtex-worker) are skipped without it.

import { spawnSync } from 'node:child_process';
import {
  accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { loadBootConfig, parseBootConfig, type BootConfig } from '../config/boot.ts';
import { originAllowed } from '../http/middleware.ts';
import { parseWorkerConfig, WORKER_PATH_DEFAULTS, WorkerConfigSchema, type WorkerConfig } from './worker-config.ts';

const ROOT = resolve(import.meta.dirname, '../../../..');
const DEPLOY = join(ROOT, 'deploy');
const read = (f: string) => readFileSync(join(DEPLOY, f), 'utf8');
const json = (f: string): unknown => JSON.parse(read(f));

/** Lines that are not comments (systemd, nftables, Caddy, sysctl and shell all use `#`). */
function activeLines(text: string): string[] {
  return text.split('\n').map(l => l.trim()).filter(l => l !== '' && !l.startsWith('#') && !l.startsWith(';'));
}

/** A systemd unit as section → key → values (keys may repeat). */
function parseUnit(text: string): Map<string, Map<string, string[]>> {
  const units = new Map<string, Map<string, string[]>>();
  let section: Map<string, string[]> | undefined;
  for (const line of activeLines(text)) {
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      section = new Map();
      units.set(header[1]!, section);
      continue;
    }
    const eq = line.indexOf('=');
    if (!section || eq === -1) throw new Error(`not a unit line: ${line}`);
    const key = line.slice(0, eq);
    section.set(key, [...(section.get(key) ?? []), line.slice(eq + 1)]);
  }
  return units;
}

function unitValue(unit: Map<string, Map<string, string[]>>, section: string, key: string): string {
  const v = unit.get(section)?.get(key);
  if (!v || v.length !== 1) throw new Error(`[${section}] ${key}: expected exactly one value, got ${JSON.stringify(v)}`);
  return v[0]!;
}

/** Space-separated systemd path lists, all values of the key together. */
function unitList(unit: Map<string, Map<string, string[]>>, key: string): string[] {
  return (unit.get('Service')?.get(key) ?? []).flatMap(v => v.split(/\s+/)).filter(Boolean);
}

/** A RUNBOOK section: from the heading that starts with `heading` to the next heading of level 2 or 3. */
function runbookSection(heading: string): string {
  const lines = read('RUNBOOK.md').split('\n');
  const start = lines.findIndex(l => l.startsWith(heading));
  if (start === -1) throw new Error(`RUNBOOK has no heading ${heading}`);
  const end = lines.findIndex((l, i) => i > start && /^#{2,3} /.test(l));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

/** The sshd drop-in RUNBOOK §2.1 writes: its file name and its lines. */
function sshDropIn(): { name: string; settings: string[] } {
  const m = /^printf '([^']+)' > \/etc\/ssh\/sshd_config\.d\/(\S+)$/m.exec(runbookSection('### 2.1 '));
  if (!m) throw new Error('RUNBOOK §2.1 writes no sshd_config.d drop-in');
  return { name: m[2]!, settings: m[1]!.split('\\n').filter(Boolean) };
}

const core: BootConfig = parseBootConfig(json('core.example.json'), DEPLOY);
const worker = parseWorkerConfig(json('worker.example.json'), join(DEPLOY, 'worker.example.json'), {});

describe('configuration samples', () => {
  test('core.example.json passes core\'s startup validation, http block included (§10.4)', () => {
    // The same path core takes at startup: file → overrides → schema.
    const loaded = loadBootConfig({ argv: ['--config', join(DEPLOY, 'core.example.json')], env: {}, cwd: ROOT });
    expect(loaded).toEqual(core);
    expect(core).toMatchObject({
      listen: { host: '127.0.0.1', port: 3001 },
      dataDir: '/var/lib/labtex',
      webDist: '/opt/labtex/packages/web/dist',
      cookieSecure: true,
      worker: { runner: 'http', url: 'http://127.0.0.1:3101', secretFile: '/etc/labtex/worker.secret' },
      http: { trustedProxies: ['127.0.0.1', '::1'], maxBodyBytes: 104_857_600 },
    });
    expect(new URL(core.publicUrl).protocol).toBe('https:');
    // Written out in full, not left to defaults: the RUNBOOK tells operators to edit these two.
    expect((json('core.example.json') as { http?: unknown }).http).toEqual({ trustedProxies: ['127.0.0.1', '::1'], maxBodyBytes: 104_857_600 });
  });

  test('worker.example.json has exactly the §10.4 keys with valid values', () => {
    expect(WorkerConfigSchema.safeParse(json('worker.example.json')).success).toBe(true);
    expect(worker.config).toMatchObject({ engine: 'texlive', sandbox: 'bwrap', limiter: 'auto', slots: 0, listen: '127.0.0.1:3101' });
    // A misspelt key is refused, as by the worker's serde(deny_unknown_fields).
    expect(WorkerConfigSchema.safeParse({ ...(json('worker.example.json') as object), slot: 2 }).success).toBe(false);
  });

  test('core and worker point at the same secret, directories and address', () => {
    expect(worker.paths.secretFile).toBe(core.worker.secretFile);
    expect(worker.paths.blobsDir).toBe(join(core.dataDir, 'blobs'));
    expect(worker.paths.buildsDir).toBe(join(core.dataDir, 'builds'));
    const url = new URL(core.worker.url);
    expect(`${url.hostname}:${url.port}`).toBe(worker.config.listen);
    // Neither process is reachable from outside: Caddy is the only public listener.
    expect(core.listen.host).toBe('127.0.0.1');
    expect(worker.config.listen.startsWith('127.0.0.1:')).toBe(true);
  });
});

describe('Caddyfile', () => {
  const caddy = activeLines(read('Caddyfile'));
  const has = (re: RegExp) => caddy.some(l => re.test(l));

  test('proxies to core with SSE unbuffered, HTTP/1.1, 2 and 3', () => {
    expect(caddy).toContain(`reverse_proxy ${core.listen.host}:${core.listen.port} {`);
    expect(caddy).toContain('flush_interval -1');
    expect(caddy).toContain('protocols h1 h2 h3');
    // Dynamic responses are compressed; the SSE stream is not (its frames would wait in the encoder), nor the
    // /collab WebSocket (permessage-deflate compresses it end to end; the upgrade must not go through encode).
    expect(caddy).toContain('@compressible not path /api/events /collab');
    expect(caddy).toContain('encode @compressible zstd gzip');
    expect(caddy.filter(l => /^encode\b/.test(l))).toEqual(['encode @compressible zstd gzip']);
  });

  test('its body limit is at least core\'s http.maxBodyBytes', () => {
    const m = caddy.map(l => /^max_size (\d+)(MB|MiB|GB|GiB)$/.exec(l)).find(Boolean);
    expect(m).toBeTruthy();
    const unit = { MB: 1e6, MiB: 2 ** 20, GB: 1e9, GiB: 2 ** 30 }[m![2] as 'MB' | 'MiB' | 'GB' | 'GiB'];
    expect(Number(m![1]) * unit).toBeGreaterThanOrEqual(core.http.maxBodyBytes);
  });

  test('trusted_proxies agrees with core\'s http.trustedProxies, and no Cache-Control is overridden', () => {
    // Every range Caddy trusts must be trusted by core too (§10.1); with none, core's loopback default matches
    // Caddy's own behaviour of rewriting X-Forwarded-For to the connecting address.
    const caddyRanges = caddy.filter(l => l.startsWith('trusted_proxies')).flatMap(l => l.split(/\s+/).slice(2));
    for (const r of caddyRanges) expect(core.http.trustedProxies).toContain(r);
    // Without any, core must trust exactly the loopback Caddy connects from (and nothing a client could spoof).
    if (caddyRanges.length === 0) expect([...core.http.trustedProxies].sort()).toEqual(['127.0.0.1', '::1']);
    expect(has(/^header\b.*cache-control/i)).toBe(false);
  });
});

describe('host files', () => {
  test('nftables: input policy drop; only TCP 22/80/443 and UDP 443 are accepted', () => {
    const lines = activeLines(read('nftables.conf'));
    expect(lines).toContain('type filter hook input priority 0; policy drop;');
    expect(lines.filter(l => /\bdport\b/.test(l))).toEqual(['tcp dport { 22, 80, 443 } accept', 'udp dport 443 accept']);
    expect(lines.join('\n')).not.toMatch(/\b(3001|3101)\b/);
  });

  test('sysctl: fq, bbr, no slow start after idle, notsent_lowat 16384', () => {
    expect(activeLines(read('sysctl-labtex.conf'))).toEqual([
      'net.core.default_qdisc = fq',
      'net.ipv4.tcp_congestion_control = bbr',
      'net.ipv4.tcp_slow_start_after_idle = 0',
      'net.ipv4.tcp_notsent_lowat = 16384',
    ]);
  });

  test('texlive.profile: scheme-full without docs and sources, at the root worker.json names', () => {
    const profile = new Map(activeLines(read('texlive.profile')).map(l => [l.split(/\s+/)[0]!, l.split(/\s+/).slice(1).join(' ')]));
    expect(profile.get('selected_scheme')).toBe('scheme-full');
    expect(profile.get('TEXDIR')).toBe(worker.config.texlive!.root);
    expect(worker.config.texlive!.bin).toBe(`${profile.get('TEXDIR')}/bin/x86_64-linux`);
    expect(profile.get('tlpdbopt_install_docfiles')).toBe('0');
    expect(profile.get('tlpdbopt_install_srcfiles')).toBe('0');
  });
});

test('the worker config mirror fills in the same path defaults as the worker (config.rs resolve())', () => {
  const rs = readFileSync(join(ROOT, 'crates/labtex-worker/src/config.rs'), 'utf8');
  const defaults = Object.fromEntries([...rs.matchAll(/resolve_opt\(\s*"(\w+)",\s*[^,]+,\s*"([^"]+)",?\s*\)/g)].map(m => [m[1]!, m[2]!]));
  expect(defaults).toEqual(WORKER_PATH_DEFAULTS);
  const bare = parseWorkerConfig({ workerId: 'w', listen: '127.0.0.1:3101', secretFile: '/etc/labtex/worker.secret', engine: 'fake' }, '/etc/labtex/worker.json', {});
  expect(bare.paths).toEqual({ secretFile: '/etc/labtex/worker.secret', ...WORKER_PATH_DEFAULTS });
});

describe('systemd units', () => {
  const coreUnit = parseUnit(read('labtex-core.service'));
  const workerUnit = parseUnit(read('labtex-worker.service'));

  test('no end-of-line comments: systemd would take them as part of the value', () => {
    for (const f of ['labtex-core.service', 'labtex-worker.service', 'labtex-backup.service', 'labtex-backup.timer']) {
      for (const line of activeLines(read(f))) expect(line, `${f}: ${line}`).not.toMatch(/\s#/);
    }
  });

  test('core: labtex user, UMask 0077, the config path, writes only dataDir', () => {
    expect(unitValue(coreUnit, 'Service', 'User')).toBe('labtex');
    expect(unitValue(coreUnit, 'Service', 'UMask')).toBe('0077');
    expect(unitValue(coreUnit, 'Service', 'Environment').split(' ')).toContain('LABTEX_CONFIG=/etc/labtex/core.json');
    expect(unitValue(coreUnit, 'Service', 'ExecStart')).toBe('/usr/bin/node /opt/labtex/packages/server/src/main.ts');
    expect(existsSync(join(ROOT, 'packages/server/src/main.ts'))).toBe(true);
    expect(unitList(coreUnit, 'ReadWritePaths')).toEqual([core.dataDir]);
    expect(unitValue(coreUnit, 'Service', 'ProtectSystem')).toBe('strict');
    expect(Number(unitValue(coreUnit, 'Service', 'TimeoutStopSec'))).toBeGreaterThanOrEqual(40);
  });

  test('worker: own user in the labtex group, cgroup delegation, selftest first, cannot reach the database', () => {
    expect(unitValue(workerUnit, 'Service', 'User')).toBe('labtex-worker');
    expect(unitValue(workerUnit, 'Service', 'SupplementaryGroups')).toBe('labtex');
    expect(unitValue(workerUnit, 'Service', 'Delegate')).toBe('yes');
    expect(unitValue(workerUnit, 'Service', 'ExecStartPre')).toBe('/opt/labtex/bin/labtex-worker selftest --config /etc/labtex/worker.json');
    expect(unitValue(workerUnit, 'Service', 'ExecStart')).toBe('/opt/labtex/bin/labtex-worker serve --config /etc/labtex/worker.json');
    expect(unitList(workerUnit, 'ReadWritePaths')).toEqual(expect.arrayContaining([worker.paths.workRoot, worker.paths.cacheRoot]));
    // dataDir is an empty read-only tmpfs for the worker, with exactly blobs/ (read-only) and builds/ bound back
    // in: labtex.db, its -wal / -shm, git/ and tmp/ are hidden whenever they are created (per-path
    // InaccessiblePaths= with "-" skips whatever does not exist yet when the unit starts).
    expect(unitList(workerUnit, 'TemporaryFileSystem')).toEqual([`${core.dataDir}:ro`]);
    expect(unitList(workerUnit, 'BindReadOnlyPaths')).toEqual([worker.paths.blobsDir]);
    expect(unitList(workerUnit, 'BindPaths')).toEqual([worker.paths.buildsDir]);
    expect(workerUnit.get('Service')!.has('InaccessiblePaths')).toBe(false);
    // bwrap creates user namespaces.
    expect(workerUnit.get('Service')!.has('RestrictNamespaces')).toBe(false);
    expect(workerUnit.get('Service')!.has('PrivateUsers')).toBe(false);
  });

  test('backup: the labtex user writes dataDir and the backup root the script uses; daily at 03:30 Beijing time', () => {
    const svc = parseUnit(read('labtex-backup.service'));
    expect(unitValue(svc, 'Service', 'User')).toBe('labtex');
    expect(unitValue(svc, 'Service', 'ExecStart')).toBe('/opt/labtex/deploy/labtex-backup.sh');
    const root = /LABTEX_BACKUP_ROOT:-([^}]+)\}/.exec(read('labtex-backup.sh'))![1]!;
    // ONE writable path above both: ProtectSystem=strict bind-mounts each ReadWritePaths= entry separately, and
    // link(2) across two mounts is EXDEV, so two entries would turn every blob hard link into a copy.
    const rw = unitList(svc, 'ReadWritePaths');
    expect(rw).toHaveLength(1);
    for (const p of [core.dataDir, root]) expect(p === rw[0] || p.startsWith(`${rw[0]}/`), `${p} under ${rw[0]}`).toBe(true);
    const timer = parseUnit(read('labtex-backup.timer'));
    expect(unitValue(timer, 'Timer', 'OnCalendar')).toBe('*-*-* 03:30:00 Asia/Shanghai');
    expect(unitValue(timer, 'Timer', 'Persistent')).toBe('true');
  });

  test('backup: the settings the script reads are the ones its header and RUNBOOK §4.1 document', () => {
    const script = read('labtex-backup.sh');
    const header = script.slice(0, script.indexOf('\nset -euo pipefail'));
    const names = (text: string) => [...new Set(text.match(/\bLABTEX_BACKUP_[A-Z_]+/g) ?? [])].sort();
    expect(names(script.slice(header.length))).toEqual(names(header));
    expect(names(runbookSection('### 4.1 '))).toEqual(names(header));
  });

  test('backup: a root other than the default is created and added to the unit\'s ReadWritePaths= (RUNBOOK §4.1)', () => {
    // ProtectSystem=strict leaves the job only its ReadWritePaths=: any other root is read-only for it.
    expect(unitValue(parseUnit(read('labtex-backup.service')), 'Service', 'ProtectSystem')).toBe('strict');
    const section = runbookSection('### 4.1 ');
    const created = /^install -d -o labtex -g labtex -m 0700 (\S+)/m.exec(section)?.[1];
    const dropIn = /^printf '\[Service\]\\nReadWritePaths=(\S+)\\n' > \/etc\/systemd\/system\/labtex-backup\.service\.d\/[\w-]+\.conf/m
      .exec(section)?.[1];
    const env = /^echo 'LABTEX_BACKUP_ROOT=(\S+)' >> \/etc\/labtex\/backup\.env$/m.exec(section)?.[1];
    expect(created).toBeDefined();
    expect([dropIn, env]).toEqual([created, created]);
    expect(section).toMatch(/^systemctl daemon-reload && systemctl start labtex-backup\.service/m);
    // The default root needs none of it: the unit lists it (test above) and RUNBOOK §2.6 creates it.
    expect(runbookSection('### 2.6 ')).toMatch(/^install -d -o labtex -g labtex -m 0700 \/var\/backups\/labtex /m);
  });

  test('the scripts the units and the RUNBOOK run are executable and point at the CLI', () => {
    for (const f of ['labtex', 'labtex-backup.sh']) accessSync(join(DEPLOY, f), constants.X_OK);
    expect(read('labtex')).toContain('/packages/server/src/cli/main.ts');
    expect(existsSync(join(ROOT, 'packages/server/src/cli/main.ts'))).toBe(true);
  });
});

describe('Docker files (UNVERIFIED as a deployment; checked for consistency only)', () => {
  const compose = read('compose.yaml');
  const dockerCore = parseBootConfig(json('docker/core.json'), join(DEPLOY, 'docker'));
  const dockerWorker = parseWorkerConfig(JSON.parse(dockerWorkerJson()), '/etc/labtex/worker.json', {});

  test('docker/core.json passes validation and trusts the compose network\'s gateway', () => {
    const gateway = /^\s+gateway: (\S+)$/m.exec(compose)![1]!;
    expect(dockerCore.http.trustedProxies).toEqual(['127.0.0.1', '::1', gateway]);
    expect(compose).toContain(`"127.0.0.1:${dockerCore.listen.port}:${dockerCore.listen.port}"`);
    expect(dockerCore.dataDir).toBe('/var/lib/labtex');
  });

  test('the worker template is a valid worker config that matches core and the compose mounts', () => {
    expect(dockerWorker.config.engine).toBe('texlive');
    const url = new URL(dockerCore.worker.url);
    expect(`${url.hostname}:${url.port}`).toBe(dockerWorker.config.listen);
    expect(dockerWorker.paths.secretFile).toBe(dockerCore.worker.secretFile);
    expect(compose).toContain('network_mode: "service:core"');
    expect(compose).toContain(`target: ${dockerWorker.paths.blobsDir}`);
    expect(compose).toContain(`target: ${dockerWorker.paths.buildsDir}`);
    expect(compose).toContain(`- ${dockerWorker.paths.workRoot}:size=8g`);
    expect(compose).toContain(`worker-cache:${dockerWorker.paths.cacheRoot}`);
    for (const opt of ['seccomp=unconfined', 'apparmor=unconfined']) expect(compose).toContain(`- ${opt}`);
  });

  test('the Dockerfiles copy files that exist and start the programs the units start', () => {
    for (const f of ['Dockerfile.core', 'Dockerfile.worker']) {
      for (const m of read(f).matchAll(/^COPY (?!--from)(.+) \S+$/gm)) {
        for (const src of m[1]!.split(/\s+/)) expect(existsSync(join(ROOT, src)), `${f}: COPY ${src}`).toBe(true);
      }
    }
    expect(read('Dockerfile.core')).toContain('CMD ["node", "packages/server/src/main.ts"]');
    expect(read('Dockerfile.worker')).toMatch(/labtex-worker selftest --config \/etc\/labtex\/worker\.json && exec labtex-worker serve/);
  });
});

describe('RUNBOOK', () => {
  const runbook = read('RUNBOOK.md');
  const headings = runbook.split('\n').filter(l => /^#{2,3} /.test(l));

  test('has the six required parts in order (§11 WP10)', () => {
    const order = [/^## 1\. 选线验收/, /^## 2\. Debian 12\/13 从零安装/, /^## 3\. 主机规格/, /^## 4\. 备份、异地备份与恢复演练/,
      /^## 5\. 迁移到大陆多线 BGP/, /^## 附录 A：闲置机器 \+ 隧道/];
    const at = order.map(re => headings.findIndex(h => re.test(h)));
    expect(at.every(i => i >= 0), JSON.stringify(at)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  test('says what the acceptance steps and the requirements need', () => {
    for (const needle of [
      '20:00–23:00', 'mtr', 'NextTrace', 'itdog', 'AS4809', '59.43', 'AS9929', 'AS10099', 'AS58453', 'AS58807', '校园网', '手机流量',
      'PDF 首屏', 'UDP 443', 'trusted_proxies', 'http.trustedProxies', 'labtex admin:create', '还没有任何用户', '/admin/invites',
      'trycloudflare', 'SSE', 'tcpMux', 'Tailscale Funnel', 'labtex restore', 'ICP', '切 DNS', 'UNVERIFIED', '/sw.js', 'Ubuntu 24.04',
    ]) expect(runbook, needle).toContain(needle);
    // The four sysctl lines verbatim, as in the file it installs.
    for (const line of activeLines(read('sysctl-labtex.conf'))) expect(runbook).toContain(line);
  });

  test('SSH: the key-only drop-in is read before cloud-init\'s, and its effective values are checked before the reload', () => {
    // sshd keeps the first value it reads for a keyword, and reads sshd_config.d/*.conf in name order.
    const { name, settings } = sshDropIn();
    expect(name < '50-cloud-init.conf', name).toBe(true);
    expect(settings).toEqual(['PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'PermitRootLogin prohibit-password']);
    const section = runbookSection('### 2.1 ');
    const check = section.search(/^sshd -T \| grep -Ei /m);
    expect(check).toBeGreaterThan(section.indexOf(name));
    expect(section.indexOf('systemctl reload ssh')).toBeGreaterThan(check);
  });

  test('restore drill (§4.3): no certificate, no DNS — core stays on loopback, the browser comes through an SSH tunnel', () => {
    const section = runbookSection('### 4.3 ');
    // The drill host's core.json: 2.9's install of the sample, then the drill's sed instead of 2.9's.
    const sed = /^ *(sed -i -e .+ \/etc\/labtex\/core\.json)$/m.exec(section)?.[1];
    expect(sed).toBeDefined();
    const dir = mkdtempSync(join(tmpdir(), 'labtex-drill-'));
    try {
      const file = join(dir, 'core.json');
      writeFileSync(file, read('core.example.json'));
      const r = spawnSync('sh', ['-c', sed!.replace('/etc/labtex/core.json', '"$1"'), 'sh', file], { encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      const drill = parseBootConfig(JSON.parse(readFileSync(file, 'utf8')), DEPLOY);
      expect(drill.cookieSecure).toBe(false);
      expect(drill.listen).toEqual(core.listen);
      // The tunnel's local end is the origin the browser sends, and the only one core's Origin check accepts.
      const tunnel = /ssh -N -L (\d+):127\.0\.0\.1:(\d+) /.exec(section);
      expect(tunnel).not.toBeNull();
      expect(Number(tunnel![2])).toBe(core.listen.port);
      expect(new URL(drill.publicUrl).origin).toBe(`http://localhost:${tunnel![1]}`);
      expect(originAllowed(drill, `http://localhost:${tunnel![1]}`)).toBe(true);
      expect(originAllowed(drill, core.publicUrl)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // Nothing that would need a certificate the drill host cannot get (the A record points at production) or
    // that HSTS would refuse to click through.
    expect(section).not.toMatch(/\/etc\/hosts/);
    expect(section).toMatch(/2\.10 不做/);
  });

  test('migration (§5.2–5.4): Caddy takes the domain only after DNS points at the new host, and says so in its log', () => {
    const prepare = runbookSection('### 5.2 ');
    expect(prepare).not.toMatch(/> \/etc\/caddy\/Caddyfile$/m);
    expect(prepare).not.toMatch(/systemctl (reload|restart) caddy/);
    const staged = /> (\/etc\/caddy\/Caddyfile\.\w+)$/m.exec(prepare)?.[1];
    expect(staged).toBeDefined();
    expect(prepare).toContain(`caddy validate --config ${staged}`);
    const cutover = runbookSection('### 5.4 ');
    const resolved = cutover.search(/getent ahostsv4/);
    const enabled = cutover.indexOf(`install -m 0644 ${staged} /etc/caddy/Caddyfile && systemctl restart caddy`);
    expect(resolved).toBeGreaterThan(-1);
    expect(enabled).toBeGreaterThan(resolved);
    expect(cutover.indexOf('certificate obtained successfully')).toBeGreaterThan(enabled);
  });

  test('migration: the old host stops backing up, and the new one gets its own offsite directory', () => {
    const block = /```bash\n# 旧机（香港）\n([\s\S]*?)\n# 新机/.exec(runbookSection('### 5.3 '))?.[1];
    expect(block).toBeDefined();
    const lines = block!.split('\n');
    const stop = lines.findIndex(l => l.startsWith('systemctl stop labtex-core labtex-worker'));
    const timer = lines.findIndex(l => l.startsWith('systemctl disable --now labtex-backup.timer'));
    expect(stop).toBeGreaterThan(-1);
    expect(timer).toBeGreaterThan(stop);
    const after = runbookSection('### 5.4 ');
    expect(after).toMatch(/新名字和新目录/);
    expect(after).toMatch(/labtex-pull bgp <新机IP> && labtex-snapshot bgp/);
    expect(after).toContain('/srv/labtex-backup/bgp');
  });

  test('offsite (§4.2): every key the RUNBOOK authorizes is restricted to rsync in one directory; the host keeps no key core can swap', () => {
    const section = runbookSection('### 4.2 ');
    const authorized = section.split('\n').filter(l => /authorized_keys/.test(l) && /^echo /.test(l));
    expect(authorized).toHaveLength(2);
    for (const line of authorized) expect(line).toMatch(/^echo 'restrict,command="rrsync -(ro|wo) \/\S+" ssh-ed25519 /);
    // The pull key reads only the backup root the script writes; the push key writes only this host's directory.
    const root = /LABTEX_BACKUP_ROOT:-([^}]+)\}/.exec(read('labtex-backup.sh'))![1]!;
    expect(authorized.some(l => l.includes(`rrsync -ro ${root}"`))).toBe(true);
    expect(authorized.some(l => l.includes('rrsync -wo /srv/labtex-backup/hk"'))).toBe(true);
    // No key, known_hosts or ssh config in the labtex user's home: it is dataDir, which core can write.
    expect(section).not.toMatch(new RegExp(`${core.dataDir}/\\.ssh`));
    const ssh = /^LABTEX_BACKUP_SSH=(.+)$/m.exec(section)![1]!;
    expect(ssh).toMatch(/^ssh -F none -i \/etc\/labtex\/\S+ -o UserKnownHostsFile=\/etc\/labtex\/\S+ /);
    // School-side snapshots belong to root, outside the directory the push key may write.
    expect(section).toMatch(/rsync -aH --no-owner --no-group \$\{prev:\+--link-dest="\$prev"\} "\$mirror\/" "\$today\.tmp\/"/);
    expect(section).toMatch(/\*\*A\. 学校的机器每天来拉（推荐）\*\*/);
  });

  test('the school machine\'s scripts (§4.2 A/B): valid sh; a snapshot a day, 30 kept, and an error when nothing new arrived', () => {
    const section = runbookSection('### 4.2 ');
    const script = (name: string) => new RegExp(`^cat > /usr/local/sbin/${name} <<'SH'\n([\\s\\S]*?)\nSH$`, 'm').exec(section)?.[1];
    const pull = script('labtex-pull');
    const snapshot = script('labtex-snapshot');
    expect(pull).toBeDefined();
    expect(snapshot).toBeDefined();
    const dir = mkdtempSync(join(tmpdir(), 'labtex-school-'));
    try {
      for (const [name, text] of [['labtex-pull', pull!], ['labtex-snapshot', snapshot!]] as const) {
        writeFileSync(join(dir, name), text.replaceAll('/srv/labtex-backup', join(dir, 'srv')), { mode: 0o755 });
        const r = spawnSync('sh', ['-n', join(dir, name)], { encoding: 'utf8' });
        expect(r.status, `${name}: ${r.stderr}`).toBe(0);
      }
      // rsync is not on every test machine: a stand-in that copies <src>/ into <dst>/ as `rsync -a` would.
      mkdirSync(join(dir, 'bin'));
      writeFileSync(join(dir, 'bin', 'rsync'), '#!/bin/sh\nfor a; do src=$dst; dst=$a; done\nmkdir -p "$dst" && cp -a "$src." "$dst"\n', { mode: 0o755 });
      const srv = join(dir, 'srv');
      mkdirSync(join(srv, 'hk', '2026-10-18'), { recursive: true });
      writeFileSync(join(srv, 'hk', '2026-10-18', 'manifest.json'), '{}');
      for (let d = 1; d <= 30; d++) mkdirSync(join(srv, 'snapshots', `hk-2026-09-${String(d).padStart(2, '0')}`), { recursive: true });
      const run = () => spawnSync(join(dir, 'labtex-snapshot'), ['hk'], { encoding: 'utf8', env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}` } });
      const first = run();
      expect(first.status, first.stderr).toBe(0);
      const snaps = readdirSync(join(srv, 'snapshots')).sort();
      expect(snaps).toHaveLength(30);
      expect(snaps[0]).toBe('hk-2026-09-02');
      const today = snaps.at(-1)!;
      expect(existsSync(join(srv, 'snapshots', today, '2026-10-18', 'manifest.json'))).toBe(true);
      // Nothing new for two days: the cron job reports it (and makes no second snapshot today).
      const old = new Date(Date.now() - 3 * 86_400_000);
      utimesSync(join(srv, 'hk', '2026-10-18', 'manifest.json'), old, old);
      const stale = run();
      expect(stale.status).toBe(1);
      expect(stale.stderr).toMatch(/no complete backup newer than two days/);
      expect(readdirSync(join(srv, 'snapshots'))).toHaveLength(30);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('chapter 4 never truncates /etc/labtex/backup.env: 4.1 may have written LABTEX_BACKUP_ROOT into it', () => {
    const chapter = [runbookSection('### 4.1 '), runbookSection('### 4.2 ')].join('\n');
    expect(chapter).not.toMatch(/(cat|echo|printf)[^\n]*[^>]> \/etc\/labtex\/backup\.env/);
    for (const line of chapter.split('\n').filter(l => /install [^\n]*\/dev\/null \/etc\/labtex\/backup\.env/.test(l))) {
      expect(line).toMatch(/^\[ -e \/etc\/labtex\/backup\.env \] \|\| install /);
    }
    expect(chapter).toMatch(/^cat >> \/etc\/labtex\/backup\.env <<'EOF'$/m);
  });

  test('附录 B: upgrades can be rolled back from the pre-upgrade backup; a TeX Live switch edits no tracked file', () => {
    const upgrade = runbookSection('### B.1 ');
    const pre = /labtex backup (\/var\/backups\/labtex\/pre-upgrade-)/.exec(upgrade)?.[1];
    expect(pre).toBeDefined();
    const steps = ['systemctl stop labtex-core labtex-worker', 'mv /var/lib/labtex /var/lib/labtex.failed',
      'install -d -o labtex -g labtex -m 0750 /var/lib/labtex', 'git checkout <', `labtex restore ${pre}`, 'systemctl start labtex-worker labtex-core'];
    const at = steps.map(step => upgrade.indexOf(step));
    expect(at.every(i => i > 0), JSON.stringify(at)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);

    const texlive = runbookSection('### B.2 ');
    expect(texlive).not.toMatch(/sed -i[^\n]*deploy\//);
    const fetched = texlive.indexOf('curl -LO https://mirror.ctan.org/systems/texlive/tlnet/install-tl-unx.tar.gz');
    const unpacked = texlive.search(/tar xf install-tl-unx\.tar\.gz && cd install-tl-20\*/);
    const run = texlive.search(/^perl \.\/install-tl --profile=(\S+)/m);
    expect(fetched).toBeGreaterThan(-1);
    expect([fetched < unpacked, unpacked < run]).toEqual([true, true]);
    const profile = /^perl \.\/install-tl --profile=(\S+)/m.exec(texlive)![1]!;
    expect(profile.startsWith('/opt/labtex/')).toBe(false);
    expect(texlive).toContain(`> ${profile}`);
  });

  test('every "RUNBOOK §x" reference in deploy/ and the CLI names a section that exists', () => {
    const sources = [
      ...['Caddyfile', 'nftables.conf', 'sysctl-labtex.conf', 'texlive.profile', 'apparmor-bwrap', 'labtex-core.service',
        'labtex-worker.service', 'labtex-backup.service', 'labtex-backup.sh', 'Dockerfile.core', 'Dockerfile.worker', 'compose.yaml']
        .map(f => read(f)),
      ...['context.ts', 'main.ts', 'doctor.ts', 'verify.ts'].map(f => readFileSync(join(import.meta.dirname, f), 'utf8')),
    ].join('\n');
    const refs = [...sources.matchAll(/RUNBOOK(?:\.md)? ?(?:§(\d+(?:\.\d+)?)|附录 ([A-D](?:\.\d+)?)|第 (\d+) 章)/g)];
    expect(refs.length).toBeGreaterThan(5);
    for (const [ref, num, appendix, chapter] of refs) {
      const want = num !== undefined
        ? (num.includes('.') ? new RegExp(`^### ${num.replace('.', '\\.')} `) : new RegExp(`^## ${num}\\. `))
        : appendix !== undefined
          ? (appendix.includes('.') ? new RegExp(`^### ${appendix.replace('.', '\\.')} `) : new RegExp(`^## 附录 ${appendix}：`))
          : new RegExp(`^## ${chapter}\\. `);
      expect(headings.some(h => want.test(h)), ref).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// With the real tools, where the machine has them
// ---------------------------------------------------------------------------------------------------------------

function works(cmd: string, args: string[]): boolean {
  try {
    return spawnSync(cmd, args, { encoding: 'utf8', timeout: 10_000 }).status === 0;
  } catch {
    return false;
  }
}

const canNft = works('unshare', ['--user', '--map-root-user', '--net', 'nft', '--version']);
const SSHD = ['/usr/sbin/sshd', '/usr/bin/sshd'].find(p => existsSync(p));
const canSshKeygen = works('sh', ['-c', 'command -v ssh-keygen']);
const canSystemdAnalyze = works('systemd-analyze', ['--version']);
const canSystemdRunUser = works('systemd-run', ['--user', '--wait', '--quiet', '-p', 'ProtectSystem=strict', 'true']);
const WORKER_BIN = process.env.LABTEX_WORKER_BIN ?? join(ROOT, 'target', 'debug', 'labtex-worker');

describe('with the real tools', () => {
  test.skipIf(!canNft)('nft loads deploy/nftables.conf (in a private network namespace)', () => {
    const r = spawnSync('unshare', ['--user', '--map-root-user', '--net', 'sh', '-c', 'nft -f "$1" && nft list ruleset', 'sh', join(DEPLOY, 'nftables.conf')],
      { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('tcp dport { 22, 80, 443 } accept');
    expect(r.stdout).toContain('udp dport 443 accept');
  });

  test.skipIf(!SSHD || !canSshKeygen)('sshd -T: against cloud-init\'s PasswordAuthentication yes, the RUNBOOK\'s drop-in wins and its check shows it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'labtex-sshd-'));
    try {
      mkdirSync(join(dir, 'sshd_config.d'));
      expect(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'host_key')]).status).toBe(0);
      // Debian 12/13's sshd_config starts with the Include, so whatever it says after that loses to the drop-ins.
      writeFileSync(join(dir, 'sshd_config'),
        `Include ${dir}/sshd_config.d/*.conf\nHostKey ${dir}/host_key\nKbdInteractiveAuthentication yes\nPermitRootLogin yes\n`);
      writeFileSync(join(dir, 'sshd_config.d', '50-cloud-init.conf'), 'PasswordAuthentication yes\n');
      const { name, settings } = sshDropIn();
      writeFileSync(join(dir, 'sshd_config.d', name), settings.map(l => `${l}\n`).join(''));
      const r = spawnSync(SSHD!, ['-T', '-f', join(dir, 'sshd_config')], { encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      // The RUNBOOK's own grep, on this sshd's output (whose keyword case differs between OpenSSH versions).
      const grep = new RegExp(/^sshd -T \| grep -Ei '([^']+)'$/m.exec(runbookSection('### 2.1 '))![1]!, 'i');
      expect(r.stdout.split('\n').filter(l => grep.test(l)).map(l => l.toLowerCase()).sort())
        .toEqual(['kbdinteractiveauthentication no', 'passwordauthentication no', 'permitrootlogin prohibit-password']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!canSystemdAnalyze)('systemd-analyze verify finds nothing but the binaries this machine lacks', () => {
    const units = ['labtex-core.service', 'labtex-worker.service', 'labtex-backup.service', 'labtex-backup.timer'].map(f => join(DEPLOY, f));
    const r = spawnSync('systemd-analyze', ['verify', ...units], { encoding: 'utf8' });
    const problems = `${r.stdout}${r.stderr}`.split('\n').filter(l => l.trim() !== '')
      .filter(l => !/Command \/opt\/labtex\/\S+ is not executable: No such file or directory/.test(l));
    expect(problems).toEqual([]);
  });

  test.skipIf(!canSystemdRunUser)('under the backup unit\'s ProtectSystem= and ReadWritePaths=, a blob hard-links into the default root', () => {
    // The unit's paths, moved under a scratch directory: /var/lib/labtex → <dir>/var/lib/labtex, and so on.
    const dir = mkdtempSync(join(tmpdir(), 'labtex-exdev-'));
    try {
      const svc = parseUnit(read('labtex-backup.service'));
      const root = /LABTEX_BACKUP_ROOT:-([^}]+)\}/.exec(read('labtex-backup.sh'))![1]!;
      const live = join(dir, core.dataDir, 'blob');
      const copy = join(dir, root, 'blob');
      mkdirSync(join(dir, core.dataDir), { recursive: true });
      mkdirSync(join(dir, root), { recursive: true });
      writeFileSync(live, 'content-addressed and immutable\n');
      const sandbox = (rw: string[]) => spawnSync('systemd-run', ['--user', '--wait', '--pipe', '--quiet',
        '-p', `ProtectSystem=${unitValue(svc, 'Service', 'ProtectSystem')}`, '-p', `ReadWritePaths=${rw.join(' ')}`, 'ln', live, copy],
      { encoding: 'utf8', timeout: 30_000 });
      const shipped = sandbox(unitList(svc, 'ReadWritePaths').map(p => join(dir, p)));
      expect(shipped.status, shipped.stderr).toBe(0);
      expect(statSync(live).nlink).toBe(2);
      // What the unit had before: the two directories as separate entries, i.e. separate mounts.
      rmSync(copy);
      const separate = sandbox([join(dir, core.dataDir), join(dir, root)]);
      expect(separate.status).not.toBe(0);
      expect(separate.stderr).toMatch(/cross-device/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!existsSync(WORKER_BIN))('labtex-worker\'s own parser accepts worker.example.json and the Docker template', () => {
    // Everything as written except where the worker would act on it: the secret (so it stops right after
    // parsing) and the port (so a machine that does have the secret cannot start a second worker on 3101).
    const dir = mkdtempSync(join(tmpdir(), 'labtex-deploy-'));
    try {
      for (const [name, text] of [['example.json', read('worker.example.json')], ['docker.json', dockerWorkerJson()]] as const) {
        const raw = { ...(JSON.parse(text) as WorkerConfig), secretFile: join(dir, 'no-such-secret'), listen: '127.0.0.1:0' };
        const file = join(dir, name);
        writeFileSync(file, JSON.stringify(raw));
        const env = { ...process.env };
        delete env.LABTEX_ENGINE;
        const r = spawnSync(WORKER_BIN, ['serve', '--config', file], { encoding: 'utf8', env, timeout: 10_000 });
        expect(r.stderr, name).not.toMatch(/invalid worker config|unknown field|missing field|unknown variant/);
        expect(r.status, `${name}: ${r.stderr}`).not.toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** deploy/docker/worker.json.in filled in the way Dockerfile.worker does for a TeX Live 2026 image. */
function dockerWorkerJson(): string {
  return read('docker/worker.json.in')
    .replace('@TL_ROOT@', '/usr/local/texlive/2026')
    .replace('@TL_BIN@', '/usr/local/texlive/2026/bin/x86_64-linux')
    .replace('@ENGINE_IMPL@', 'texlive-2026-0123abcd');
}

// ---------------------------------------------------------------------------------------------------------------
// labtex-backup.sh, with a stand-in `labtex` on PATH that records its arguments
// ---------------------------------------------------------------------------------------------------------------

describe('labtex-backup.sh', () => {
  let dir: string;
  const run = (root: string, extra: Record<string, string> = {}) => {
    const calls = join(dir, 'calls');
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LABTEX_BACKUP_|RESTIC_)/.test(k)));
    const r = spawnSync(join(DEPLOY, 'labtex-backup.sh'), [], {
      encoding: 'utf8', env: { ...env, PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`, CALLS: calls, LABTEX_BACKUP_ROOT: root, ...extra },
    });
    return { status: r.status, stderr: r.stderr, calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] };
  };
  const setUp = () => {
    dir = mkdtempSync(join(tmpdir(), 'labtex-backup-sh-'));
    mkdirSync(join(dir, 'bin'));
    // Stand-ins that record their name and arguments, one per line (arguments separated by '|').
    for (const tool of ['labtex', 'rsync', 'restic']) {
      const name = tool === 'labtex' ? '' : `${tool}|`;
      writeFileSync(join(dir, 'bin', tool), `#!/bin/sh\n(printf '${name}'; IFS='|'; echo "$*") >> "$CALLS"\n`, { mode: 0o755 });
    }
  };
  const tearDown = () => {
    if (existsSync(join(dir, 'ro'))) chmodSync(join(dir, 'ro'), 0o700);
    rmSync(dir, { recursive: true, force: true });
  };

  test('backs up into <root>/<date>, then prunes the root with the default retention', () => {
    setUp();
    try {
      const root = join(dir, 'root');
      mkdirSync(root);
      const r = run(root);
      expect(r.status, r.stderr).toBe(0);
      expect(r.calls).toHaveLength(2);
      expect(r.calls[0]).toMatch(new RegExp(`^backup\\|${root}/\\d{4}-\\d{2}-\\d{2}$`));
      expect(r.calls[1]).toBe(`backup:prune|${root}|--keep-daily|7|--keep-weekly|4`);
    } finally {
      tearDown();
    }
  });

  test('offsite: rsync mirrors the root without reading ~/.ssh/config; restic\'s retention groups all snapshots together', () => {
    setUp();
    try {
      const root = join(dir, 'root');
      mkdirSync(root);
      const r = run(root, { LABTEX_BACKUP_OFFSITE: 'labtex-backup@backup.school.example:.', LABTEX_BACKUP_RESTIC_REPOSITORY: 's3:https://s3.example/b/labtex' });
      expect(r.status, r.stderr).toBe(0);
      const [rsync, ...restic] = r.calls.slice(2);
      // ~/.ssh is in dataDir (the labtex user's home), where core can write: a planted ProxyCommand would run here.
      expect(rsync!.split('|')).toEqual(['rsync', '-aH', '--delete', '--partial', '--info=stats1', '-e', 'ssh -F none -o BatchMode=yes',
        `${root}/`, 'labtex-backup@backup.school.example:./']);
      const backup = restic[0]!.split('|');
      expect(backup.slice(0, 4)).toEqual(['restic', '-r', 's3:https://s3.example/b/labtex', 'backup']);
      expect(backup.at(-1)).toMatch(new RegExp(`^${root}/\\d{4}-\\d{2}-\\d{2}$`));
      // Every snapshot has its own path (<root>/<date>); grouped by host,paths (restic's default) each would be
      // the only one in its group, and --keep-daily / --keep-weekly would keep all of them forever.
      const forget = restic[1]!.split('|');
      expect(forget.slice(0, 4)).toEqual(['restic', '-r', 's3:https://s3.example/b/labtex', 'forget']);
      expect(forget[forget.indexOf('--group-by') + 1]).toBe('host,tags');
      expect(forget).toEqual(expect.arrayContaining(['--tag', 'labtex', '--host', 'labtex', '--keep-daily', '7', '--keep-weekly', '4', '--prune']));
      expect(forget.indexOf('--group-by')).toBeGreaterThan(0);
      // The ssh command the RUNBOOK writes for the push mode keeps -F none as well.
      const env = /^LABTEX_BACKUP_SSH=(.+)$/m.exec(runbookSection('### 4.2 '))?.[1];
      expect(env?.split(/\s+/).slice(0, 3)).toEqual(['ssh', '-F', 'none']);
    } finally {
      tearDown();
    }
  });

  test('a root that is missing or not writable stops the job before `labtex backup`, saying how to fix it', () => {
    setUp();
    try {
      const missing = run(join(dir, 'nope'));
      expect(missing.status).toBe(1);
      expect(missing.stderr).toMatch(/is not a directory .* can write.*install -d -o labtex -g labtex -m 0700 .*ReadWritePaths=.*RUNBOOK §4\.1/s);
      expect(missing.calls).toEqual([]);
      // What ProtectSystem=strict does to a root outside ReadWritePaths= (EROFS), as far as a test can without
      // systemd: a directory this user cannot write. root can write anywhere, so the check is skipped for it.
      if (process.getuid?.() !== 0) {
        mkdirSync(join(dir, 'ro'), { mode: 0o500 });
        const readOnly = run(join(dir, 'ro'));
        expect(readOnly.status).toBe(1);
        expect(readOnly.calls).toEqual([]);
      }
    } finally {
      tearDown();
    }
  });
});
