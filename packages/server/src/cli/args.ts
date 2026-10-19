// Command-line parsing for the `labtex` operations CLI (ARCH §10.6). Deliberately tiny: every command
// declares the flags it accepts, so a typo ("--pasword-stdin") is a usage error instead of being ignored.
//
//   --name value | --name=value   string flag
//   --name                        boolean flag
//   --                            everything after it is positional

/** Wrong invocation: printed together with the command's usage, exit code 2. */
export class UsageError extends Error {
  override readonly name = 'UsageError';
}

/** A failure the operator can act on (bad input, refused operation); printed without a stack, exit code 1. */
export class CliError extends Error {
  override readonly name = 'CliError';
}

export type FlagKind = 'string' | 'boolean';
export type FlagSpec = Readonly<Record<string, FlagKind>>;

export interface ParsedArgs {
  positionals: string[];
  strings: Map<string, string>;
  booleans: Set<string>;
}

export function parseArgs(argv: readonly string[], spec: FlagSpec): ParsedArgs {
  const out: ParsedArgs = { positionals: [], strings: new Map(), booleans: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      out.positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--') || arg === '--') {
      out.positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    const kind = spec[name];
    if (kind === undefined) throw new UsageError(`unknown option --${name}`);
    if (kind === 'boolean') {
      if (eq !== -1) throw new UsageError(`--${name} does not take a value`);
      out.booleans.add(name);
      continue;
    }
    let value: string | undefined;
    if (eq !== -1) {
      value = arg.slice(eq + 1);
    } else {
      value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`--${name} needs a value`);
    }
    if (out.strings.has(name)) throw new UsageError(`--${name} given twice`);
    out.strings.set(name, value);
  }
  return out;
}

/** An integer flag within [min, max]; `fallback` when absent. */
export function intFlag(args: ParsedArgs, name: string, min: number, max: number, fallback: number): number {
  const raw = args.strings.get(name);
  if (raw === undefined) return fallback;
  if (!/^-?\d+$/.test(raw)) throw new UsageError(`--${name} must be an integer`);
  const n = Number(raw);
  if (n < min || n > max) throw new UsageError(`--${name} must be between ${min} and ${max}`);
  return n;
}
