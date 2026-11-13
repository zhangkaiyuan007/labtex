// Git subprocesses for the history module (ARCH §7.1).
//
// Every call is spawned with an argv (never a shell) and a fresh environment — nothing of process.env
// leaks in except PATH, so a GIT_DIR, GIT_CONFIG_PARAMETERS, XDG_CONFIG_HOME or ~/.gitconfig of whoever
// runs core cannot change what git does (hooksPath, fsmonitor, aliases, …). HOME points at
// $dataDir/git-home, the global config at /dev/null and the system config is off.
//
// Callers validate shas (GIT_SHA_RE) and put `--end-of-options` / `--` before refs and paths; paths
// are additionally passed with --literal-pathspecs so `:(glob)` and friends are plain names.

import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';

/** Per-call limit (§7.1). For streamed output it is an inactivity limit: no bytes from git for this long. */
export const GIT_TIMEOUT_MS = 30_000;

/** A streamed download whose reader takes nothing for this long is dropped (and git killed). */
export const STREAM_READER_TIMEOUT_MS = 15 * 60_000;

/** The tree with no entries; git knows it without it being stored. */
export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** The only environment a git child ever sees (§7.1). */
export function gitEnv(home: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ATTR_NOSYSTEM: '1',
  };
}

export class GitError extends Error {
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly timedOut: boolean;

  constructor(args: readonly string[], exitCode: number | null, stderr: string, timedOut = false) {
    const what = timedOut ? 'timed out' : `exited with ${exitCode}`;
    super(`git ${args.slice(0, 3).join(' ')} ${what}${stderr ? `: ${stderr.trim().slice(0, 500)}` : ''}`);
    this.name = 'GitError';
    this.args = args;
    this.exitCode = exitCode;
    this.stderr = stderr;
    this.timedOut = timedOut;
  }
}

export interface GitRunOptions {
  /** Written to stdin (with backpressure); the stream is ended afterwards. */
  input?: Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
  /** Default GIT_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Exit codes that count as success (default [0]). */
  okCodes?: readonly number[];
  /**
   * Stop reading (and kill git) once stdout exceeds this many bytes; the result then has
   * `truncated: true` and the bytes read so far. Default: unlimited.
   */
  maxStdoutBytes?: number;
  /**
   * Extra variables on top of the isolated environment (git push: GIT_OBJECT_DIRECTORY and
   * GIT_ALTERNATE_OBJECT_DIRECTORIES, to read a push's objects while they are still in quarantine).
   */
  env?: Readonly<Record<string, string>>;
}

export interface GitResult {
  stdout: Buffer;
  stderr: string;
  exitCode: number;
  truncated: boolean;
}

/** Runs git with an isolated environment. `gitDir` (a bare repository) is passed as --git-dir. */
export class GitRunner {
  /** The isolated environment (git over HTTP starts `git http-backend` with it, §7.6). */
  get env(): Readonly<Record<string, string>> {
    return this.#env;
  }

  get binary(): string {
    return this.#binary;
  }

  readonly #env: Record<string, string>;
  readonly #binary: string;
  readonly #timeoutMs: number;

  constructor(opts: { home: string; binary?: string; timeoutMs?: number }) {
    this.#env = gitEnv(opts.home);
    this.#binary = opts.binary ?? 'git';
    this.#timeoutMs = opts.timeoutMs ?? GIT_TIMEOUT_MS;
  }

  /** The full argv after the binary name: global options first. */
  argv(gitDir: string | null, args: readonly string[]): string[] {
    // gc.autoDetach=false: an auto-gc must finish inside our call (and our lock), not linger in the background.
    const globals = ['-c', 'gc.autoDetach=false', '-c', 'core.quotePath=false'];
    return gitDir === null ? [...globals, ...args] : [...globals, `--git-dir=${gitDir}`, ...args];
  }

  run(gitDir: string | null, args: readonly string[], o: GitRunOptions = {}): Promise<GitResult> {
    const argv = this.argv(gitDir, args);
    return new Promise<GitResult>((resolve, reject) => {
      const env = o.env ? { ...this.#env, ...o.env } : this.#env;
      const child = spawn(this.#binary, argv, { env, stdio: ['pipe', 'pipe', 'pipe'], shell: false });
      const out: Buffer[] = [];
      let outBytes = 0;
      let truncated = false;
      let stderr = '';
      let timedOut = false;
      let settled = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, o.timeoutMs ?? this.#timeoutMs);
      timer.unref?.();

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      child.on('error', fail);
      child.stdout.on('data', (b: Buffer) => {
        if (truncated) return;
        outBytes += b.byteLength;
        out.push(b);
        if (o.maxStdoutBytes !== undefined && outBytes > o.maxStdoutBytes) {
          truncated = true;
          child.kill('SIGKILL');
        }
      });
      child.stderr.on('data', (b: Buffer) => {
        if (stderr.length < 64 * 1024) stderr += b.toString('utf8');
      });
      child.on('close', code => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const stdout = Buffer.concat(out);
        if (truncated) {
          resolve({ stdout: stdout.subarray(0, o.maxStdoutBytes), stderr, exitCode: code ?? -1, truncated: true });
        } else if (timedOut) {
          reject(new GitError(args, code, stderr, true));
        } else if (code === null || !(o.okCodes ?? [0]).includes(code)) {
          reject(new GitError(args, code, stderr));
        } else {
          resolve({ stdout, stderr, exitCode: code, truncated: false });
        }
      });

      // stdin: git may exit early (bad input); EPIPE then surfaces as a non-zero exit, not as a crash.
      child.stdin.on('error', () => {});
      if (o.input) {
        const src = Readable.from(o.input as AsyncIterable<Uint8Array>, { objectMode: false });
        src.on('error', err => {
          child.kill('SIGKILL');
          fail(err);
        });
        src.pipe(child.stdin);
      } else {
        child.stdin.end();
      }
    });
  }

  /**
   * Runs git and hands its stdout over as a web stream (zip downloads). A non-zero exit errors the stream.
   *
   * Two clocks, one at a time: while the stream waits for git, `timeoutMs` without a byte means git hangs
   * and it is killed. While the consumer has a full queue (a slow link, a paused browser download), git
   * is paused and that is not git's fault; then `readerTimeoutMs` bounds how long a reader that stopped
   * reading may keep a git process around.
   */
  stream(gitDir: string | null, args: readonly string[], o: { timeoutMs?: number; readerTimeoutMs?: number } = {}): ReadableStream<Uint8Array> {
    const argv = this.argv(gitDir, args);
    const gitLimit = o.timeoutMs ?? this.#timeoutMs;
    const readerLimit = o.readerTimeoutMs ?? STREAM_READER_TIMEOUT_MS;
    const child = spawn(this.#binary, argv, { env: this.#env, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    let stderr = '';
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, ms);
      timer.unref?.();
    };
    arm(gitLimit);
    child.stderr.on('data', (b: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += b.toString('utf8');
    });

    let finished = false;   // the consumer cancelled, or the stream was closed or errored
    let paused = false;     // waiting for the consumer, not for git
    return new ReadableStream<Uint8Array>({
      start(controller) {
        const end = (err: Error | null) => {
          clearTimeout(timer);
          if (finished) return;
          finished = true;
          if (err) controller.error(err);
          else controller.close();
        };
        child.stdout.on('data', (b: Buffer) => {
          if (finished) return;
          controller.enqueue(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
          if ((controller.desiredSize ?? 1) <= 0) {
            paused = true;
            child.stdout.pause();
            arm(readerLimit);
          } else {
            arm(gitLimit);
          }
        });
        child.on('error', err => end(err));
        child.on('close', code => end(code === 0 && !timedOut ? null : new GitError(args, code, stderr, timedOut)));
      },
      pull() {
        if (!paused || finished) return;
        paused = false;
        arm(gitLimit);
        child.stdout.resume();
      },
      cancel() {
        finished = true;
        clearTimeout(timer);
        child.kill('SIGKILL');
      },
    }, { highWaterMark: 4 });
  }
}
