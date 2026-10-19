// `labtex` — the operations CLI of core (ARCH §10.6). `labtex` is `node packages/server/src/cli/main.ts`;
// deploy/labtex is the wrapper installed as /usr/local/bin/labtex (runs it as the labtex user).
//
//   labtex admin:create --username <u> [--display-name <n>] [--color <0-7>] [--password-stdin]
//   labtex user:create  --username <u> --display-name <n> [--admin | --guest] [--color <0-7>] [--email <e>] [--password-stdin]
//   labtex backup <dir>
//   labtex backup:prune <root> [--keep-daily 7] [--keep-weekly 4] [--dry-run]
//   labtex restore <backup-dir> [--no-verify]
//   labtex verify [--full]
//   labtex doctor [--worker-config <worker.json>] [--backup-root <dir>]
//
// Global options: --config <core.json> (else $LABTEX_CONFIG, else /etc/labtex/core.json), --data-dir <dir>
// (overrides dataDir; then no config file is needed), --json (machine-readable output), --help.
// Exit codes: 0 success, 1 failure (a check failed, the operation was refused), 2 wrong usage.

import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setLogLevel } from '../log.ts';
import { CliError, intFlag, parseArgs, UsageError, type FlagSpec, type ParsedArgs } from './args.ts';
import { createBackup, pruneBackups, restoreBackup } from './backup.ts';
import { formatChecks, hasFailure, type CheckResult } from './checks.ts';
import { openForWrite, resolveTarget, type CliIo, type GlobalOptions } from './context.ts';
import { runDoctor } from './doctor.ts';
import { formatBytes } from './files.ts';
import { createUser, passwordFromStdin, type CreatedUser } from './users.ts';
import { verifyDataDir } from './verify.ts';

const GLOBAL_FLAGS: FlagSpec = { config: 'string', 'data-dir': 'string', json: 'boolean', help: 'boolean' };

interface Command {
  usage: string;
  summary: string;
  flags: FlagSpec;
  positionals: number;
  run(args: ParsedArgs, g: GlobalOptions, json: boolean, io: CliIo): Promise<number>;
}

const COMMANDS: Record<string, Command> = {
  'admin:create': {
    usage: 'labtex admin:create --username <u> [--display-name <name>] [--color <0-7>] [--password-stdin]',
    summary: 'create a site administrator (prints a temporary password unless --password-stdin)',
    flags: { username: 'string', 'display-name': 'string', color: 'string', 'password-stdin': 'boolean' },
    positionals: 0,
    run: (a, g, json, io) => userCommand(a, g, json, io, 'admin'),
  },
  'user:create': {
    usage: 'labtex user:create --username <u> --display-name <name> [--admin | --guest] [--color <0-7>] [--email <e>] [--password-stdin]',
    summary: 'create a member, administrator or guest account',
    flags: {
      username: 'string', 'display-name': 'string', admin: 'boolean', guest: 'boolean', color: 'string', email: 'string',
      'password-stdin': 'boolean',
    },
    positionals: 0,
    run: (a, g, json, io) => userCommand(a, g, json, io, null),
  },
  backup: {
    usage: 'labtex backup <dir>',
    summary: 'consistent backup of the database, blobs and git repositories into <dir> (core may keep running)',
    flags: {},
    positionals: 1,
    async run(a, g, json, io) {
      const { dataDir } = resolveTarget(g, io);
      const m = await createBackup({ dataDir, dest: a.positionals[0]!, io, progress: json ? undefined : l => io.err(`${l}\n`) });
      if (json) {
        io.out(`${JSON.stringify(m)}\n`);
      } else {
        const unchanged = m.git.filter(g => g.linkedFrom !== undefined);
        io.out(`backup written to ${a.positionals[0]}\n` +
          `  database  ${formatBytes(m.db.bytes)}, integrity ${m.db.integrity}, ${m.counts.users} users, ${m.counts.projects} projects, ${m.counts.messages} messages\n` +
          `  blobs     ${m.blobs.count} (${formatBytes(m.blobs.bytes)}): ${m.blobs.linked} linked, ${m.blobs.linkedFromPrevious} linked from ${m.previous ?? 'the previous backup'}, ${m.blobs.copied} copied\n` +
          `  git       ${m.git.length} bundle(s)${unchanged.length ? `, ${unchanged.length} unchanged (linked from ${unchanged[0]!.linkedFrom})` : ''}` +
          `${m.emptyRepos.length ? `, ${m.emptyRepos.length} empty repositor${m.emptyRepos.length === 1 ? 'y' : 'ies'}` : ''}\n`);
        const hint = unlinkedBlobsHint(dataDir, a.positionals[0]!, m.blobs);
        if (hint) io.err(hint);
      }
      return 0;
    },
  },
  'backup:prune': {
    usage: 'labtex backup:prune <root> [--keep-daily 7] [--keep-weekly 4] [--dry-run]',
    summary: 'keep the newest backup of the last N days and M weeks under <root>, delete the rest',
    flags: { 'keep-daily': 'string', 'keep-weekly': 'string', 'dry-run': 'boolean' },
    positionals: 1,
    async run(a, _g, json, io) {
      const keep = { daily: intFlag(a, 'keep-daily', 1, 3650, 7), weekly: intFlag(a, 'keep-weekly', 0, 520, 4) };
      const dryRun = a.booleans.has('dry-run');
      const r = pruneBackups(a.positionals[0]!, keep, { dryRun });
      if (json) {
        io.out(`${JSON.stringify({ ...r, dryRun })}\n`);
      } else {
        const verb = dryRun ? 'would remove' : 'removed';
        io.out(`kept ${r.kept.length}: ${r.kept.join(', ') || '-'}\n${verb} ${r.removed.length}: ${r.removed.join(', ') || '-'}\n`);
        if (r.removedPartial.length) io.out(`${verb} ${r.removedPartial.length} interrupted backup(s): ${r.removedPartial.join(', ')}\n`);
      }
      return 0;
    },
  },
  restore: {
    usage: 'labtex restore <backup-dir> [--no-verify]   (into dataDir, which must be empty; then runs verify --full)',
    summary: 'restore a backup into an empty dataDir and verify it',
    flags: { 'no-verify': 'boolean' },
    positionals: 1,
    async run(a, g, json, io) {
      const { dataDir } = resolveTarget(g, io);
      const r = await restoreBackup({ src: a.positionals[0]!, dataDir, io, progress: json ? undefined : l => io.err(`${l}\n`) });
      const results = a.booleans.has('no-verify') ? [] : await verifyDataDir({ dataDir, io, full: true });
      if (json) {
        io.out(`${JSON.stringify({ dataDir, blobs: r.blobs, repos: r.repos, from: r.manifest.createdAt, verify: results })}\n`);
      } else {
        io.out(`restored the backup of ${new Date(r.manifest.createdAt).toISOString()} into ${dataDir}: ` +
          `${r.blobs.linked + r.blobs.copied} blob(s), ${r.repos} repositor${r.repos === 1 ? 'y' : 'ies'}\n`);
        if (results.length) io.out(`\nlabtex verify --full\n${formatChecks(results)}`);
        io.out(`builds/ is not part of a backup: ${r.compiles} compile record(s) pointing into it were dropped. ` +
          'Each paper compiles again when it is opened with its PDF shown (or with 编译 / Ctrl+Enter).\n');
      }
      return hasFailure(results) ? 1 : 0;
    },
  },
  verify: {
    usage: 'labtex verify [--full]',
    summary: 'check database, documents, blobs (1 %, or all with --full) and git repositories',
    flags: { full: 'boolean' },
    positionals: 0,
    async run(a, g, json, io) {
      const { dataDir } = resolveTarget(g, io);
      const results = await verifyDataDir({ dataDir, io, full: a.booleans.has('full') });
      printChecks(`labtex verify — ${dataDir}`, results, json, io);
      return hasFailure(results) ? 1 : 0;
    },
  },
  doctor: {
    usage: 'labtex doctor [--worker-config <worker.json>] [--backup-root <dir>]',
    summary: 'check versions, permissions, disk, database, backups, worker and web build of this installation',
    flags: { 'worker-config': 'string', 'backup-root': 'string' },
    positionals: 0,
    async run(a, g, json, io) {
      const target = resolveTarget(g, io);
      const results = await runDoctor({ target, io, workerConfig: a.strings.get('worker-config'), backupRoot: a.strings.get('backup-root') });
      printChecks(`labtex doctor — ${target.configPath ?? target.dataDir}`, results, json, io);
      return hasFailure(results) ? 1 : 0;
    },
  },
};

/**
 * Blobs that were not hard-linked to the live store although the backup lies on its filesystem: the backup
 * process could not link across its mounts (labtex-backup.service with one ReadWritePaths= entry per directory
 * under ProtectSystem=strict, RUNBOOK §4.1), so every backup stores the blobs again.
 */
export function unlinkedBlobsHint(dataDir: string, dest: string, blobs: { linkedFromPrevious: number; copied: number }): string | null {
  if (blobs.linkedFromPrevious + blobs.copied === 0) return null;
  let same: boolean;
  try {
    same = statSync(join(dataDir, 'blobs')).dev === statSync(dest).dev;
  } catch {
    return null;
  }
  if (!same) return null;
  return `note: ${blobs.linkedFromPrevious + blobs.copied} blob(s) were not hard-linked to ${join(dataDir, 'blobs')} although the backup ` +
    'is on the same filesystem: this process cannot link across its mounts. Under systemd, give labtex-backup.service ONE ' +
    'ReadWritePaths= entry that holds both directories (deploy/labtex-backup.service has /var; RUNBOOK §4.1).\n';
}

function printChecks(title: string, results: CheckResult[], json: boolean, io: CliIo): void {
  if (json) io.out(`${JSON.stringify({ ok: !hasFailure(results), checks: results })}\n`);
  else io.out(`${title}\n\n${formatChecks(results)}`);
}

async function userCommand(a: ParsedArgs, g: GlobalOptions, json: boolean, io: CliIo, fixedRole: 'admin' | null): Promise<number> {
  const username = a.strings.get('username');
  if (username === undefined) throw new UsageError('--username is required');
  const displayName = a.strings.get('display-name') ?? (fixedRole ? username : undefined);
  if (displayName === undefined) throw new UsageError('--display-name is required');
  if (a.booleans.has('admin') && a.booleans.has('guest')) throw new UsageError('--admin and --guest exclude each other');
  const siteRole = fixedRole ?? (a.booleans.has('admin') ? 'admin' : a.booleans.has('guest') ? 'guest' : 'member');
  const color = a.strings.has('color') ? intFlag(a, 'color', 0, 7, 0) : undefined;
  const password = a.booleans.has('password-stdin') ? passwordFromStdin(await io.readStdin()) : undefined;

  const { dataDir } = resolveTarget(g, io);
  const db = openForWrite(dataDir, io);
  let u: CreatedUser;
  try {
    u = await createUser(db, {
      username, displayName, siteRole, email: a.strings.get('email') ?? null, password,
      ...(color === undefined ? {} : { colorIndex: color as CreatedUser['colorIndex'] }),
    });
  } finally {
    db.close();
  }
  if (json) {
    io.out(`${JSON.stringify(u)}\n`);
  } else {
    io.out(`created ${u.siteRole} ${u.username} (id ${u.id}, "${u.displayName}", colour ${u.colorIndex})\n`);
    if (u.temporaryPassword) {
      io.out(`temporary password: ${u.temporaryPassword}\n(shown once; it must be changed at the first login)\n`);
    }
  }
  return 0;
}

function helpText(): string {
  const width = Math.max(...Object.keys(COMMANDS).map(k => k.length));
  const rows = Object.entries(COMMANDS).map(([name, c]) => `  ${name.padEnd(width)}  ${c.summary}`);
  return [
    'usage: labtex <command> [options]',
    '',
    'commands:',
    ...rows,
    '',
    'global options:',
    '  --config <core.json>  core startup config (default: $LABTEX_CONFIG, then /etc/labtex/core.json)',
    '  --data-dir <dir>      use this dataDir (the config file is then optional)',
    '  --json                machine-readable output',
    '',
    '`labtex <command> --help` shows a command\'s options. Run as the owner of dataDir (deploy/labtex does).',
    '',
  ].join('\n');
}

/** Runs one CLI invocation; returns the exit code. Errors are reported on io.err, never thrown. */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const [name, ...rest] = argv;
  if (name === undefined || name === '--help' || name === '-h' || name === 'help') {
    io.out(helpText());
    return name === undefined ? 2 : 0;
  }
  const cmd = COMMANDS[name];
  if (!cmd) {
    io.err(`labtex: unknown command "${name}"\n\n${helpText()}`);
    return 2;
  }
  try {
    const args = parseArgs(rest, { ...GLOBAL_FLAGS, ...cmd.flags });
    if (args.booleans.has('help')) {
      io.out(`usage: ${cmd.usage}\n`);
      return 0;
    }
    if (args.positionals.length !== cmd.positionals) {
      throw new UsageError(cmd.positionals === 0 ? 'unexpected arguments' : `expected ${cmd.positionals} argument(s)`);
    }
    const g: GlobalOptions = { config: args.strings.get('config'), dataDir: args.strings.get('data-dir') };
    return await cmd.run(args, g, args.booleans.has('json'), io);
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`labtex ${name}: ${err.message}\nusage: ${cmd.usage}\n`);
      return 2;
    }
    if (err instanceof CliError) {
      io.err(`labtex ${name}: ${err.message}\n`);
      return 1;
    }
    io.err(`labtex ${name}: ${(err as Error).stack ?? String(err)}\n`);
    return 1;
  }
}

/** The real process environment. */
export function processIo(): CliIo {
  return {
    out: s => process.stdout.write(s),
    err: s => process.stderr.write(s),
    readStdin: () => Promise.resolve(readFileSync(0, 'utf8')),
    env: process.env,
    cwd: process.cwd(),
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
  };
}

if (import.meta.main) {
  // Same as core: nothing created here is readable by the worker's group unless chmod'ed (§3.1).
  process.umask(0o077);
  // Module code (migrations) logs JSON lines at info level; an interactive tool only wants problems.
  setLogLevel((process.env.LABTEX_LOG_LEVEL as Parameters<typeof setLogLevel>[0] | undefined) ?? 'warn');
  process.exitCode = await runCli(process.argv.slice(2), processIo());
}
