// JSON-lines logger for core (ARCH §0.4: /healthz plus JSON line logs are all the observability v1 needs).
// One object per line on stdout, collected by journald in production:
//   {"t":1760430000000,"level":"info","msg":"listening","url":"http://127.0.0.1:3001"}
//
// The level comes from LABTEX_LOG_LEVEL (debug | info | warn | error | silent, default info). Tests set it
// to 'error' in testing/setup.ts; setLogSink() captures lines when a test wants to assert on them.

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';
export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** A logger that adds `bindings` to every line, e.g. log.child({ module: 'compile' }). */
  child(bindings: LogFields): Logger;
}

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

function parseLevel(v: string | undefined): LogLevel {
  return v !== undefined && Object.hasOwn(RANK, v) ? (v as LogLevel) : 'info';
}

let threshold = RANK[parseLevel(process.env.LABTEX_LOG_LEVEL)];
let sink: (line: string) => void = line => process.stdout.write(line + '\n');

export function setLogLevel(level: LogLevel): void {
  threshold = RANK[parseLevel(level)];
}

/** Replaces the output (default: stdout). Returns a function restoring the previous sink. */
export function setLogSink(next: (line: string) => void): () => void {
  const prev = sink;
  sink = next;
  return () => {
    sink = prev;
  };
}

/** Errors become {name, message, stack}; everything else must survive JSON.stringify. */
function serializeValue(_key: string, v: unknown): unknown {
  if (v instanceof Error) {
    const out: Record<string, unknown> = { name: v.name, message: v.message, stack: v.stack };
    const code = (v as { code?: unknown }).code;
    if (code !== undefined) out.code = code;
    return out;
  }
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Uint8Array) return `<${v.byteLength} bytes>`;
  return v;
}

function write(level: Exclude<LogLevel, 'silent'>, msg: string, bindings: LogFields, fields: LogFields | undefined): void {
  if (RANK[level] < threshold) return;
  let line: string;
  try {
    line = JSON.stringify({ t: Date.now(), level, msg, ...bindings, ...fields }, serializeValue);
  } catch {
    // Circular or otherwise unserializable fields: keep the message rather than lose the line.
    line = JSON.stringify({ t: Date.now(), level, msg, ...bindings, fieldsError: 'unserializable' });
  }
  sink(line);
}

function makeLogger(bindings: LogFields): Logger {
  return {
    debug: (msg, fields) => write('debug', msg, bindings, fields),
    info: (msg, fields) => write('info', msg, bindings, fields),
    warn: (msg, fields) => write('warn', msg, bindings, fields),
    error: (msg, fields) => write('error', msg, bindings, fields),
    child: extra => makeLogger({ ...bindings, ...extra }),
  };
}

export const log: Logger = makeLogger({});
