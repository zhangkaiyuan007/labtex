// Contract test, TS side (ARCH §6.6, §9.1): every sample in fixtures/protocol parses with its zod schema.
// The Rust side round-trips the same files through serde (crates/labtex-worker/tests/protocol.rs).
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { WORKER_MESSAGE_SCHEMAS, type WorkerMessageType } from './worker-protocol.ts';

const dir = new URL('../../../fixtures/protocol/', import.meta.url);

/** 'job-result' → 'JobResult'. */
const typeOf = (file: string) =>
  file.split('.')[0]!.split('-').map(w => w[0]!.toUpperCase() + w.slice(1)).join('') as WorkerMessageType;

const fixtures = readdirSync(dir)
  .filter(f => f.endsWith('.json'))
  .sort()
  .map(file => ({ file, type: typeOf(file), json: JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as Record<string, unknown> }));

const parse = (type: WorkerMessageType, json: unknown) => WORKER_MESSAGE_SCHEMAS[type].safeParse(json);
const firstOf = (type: WorkerMessageType) => structuredClone(fixtures.find(f => f.type === type)!.json);

describe('fixtures/protocol', () => {
  it('has at least one sample per message type, and only known types', () => {
    const types = new Set(fixtures.map(f => f.type));
    for (const t of Object.keys(WORKER_MESSAGE_SCHEMAS)) expect(types, `no fixture for ${t}`).toContain(t);
    for (const t of types) expect(Object.keys(WORKER_MESSAGE_SCHEMAS), `unknown fixture type ${t}`).toContain(t);
  });

  it.each(fixtures)('$file parses as $type', ({ type, json }) => {
    const r = parse(type, json);
    expect(r.error?.issues ?? []).toEqual([]);
    expect(r.data).toEqual(json);   // nothing stripped, nothing added
  });
});

describe('schema strictness (mirrors serde deny_unknown_fields)', () => {
  it.each(fixtures)('$file rejects an unknown field', ({ type, json }) => {
    expect(parse(type, { ...json, unexpected: true }).success).toBe(false);
  });

  it('rejects unknown nested fields, missing nullable fields, other versions and non-integers', () => {
    const job = firstOf('JobRequest');
    (job.limits as Record<string, unknown>).gpuMb = 1;
    expect(parse('JobRequest', job).success).toBe(false);

    const result = firstOf('JobResult');
    delete result.reason;
    expect(parse('JobResult', result).success).toBe(false);

    expect(parse('WorkerHealth', { ...firstOf('WorkerHealth'), protocol: 2 }).success).toBe(false);
    expect(parse('WorkerHealth', { ...firstOf('WorkerHealth'), slots: 1.5 }).success).toBe(false);
    expect(parse('WorkerHealth', { ...firstOf('WorkerHealth'), busy: -1 }).success).toBe(false);
    expect(parse('JobRequest', { ...firstOf('JobRequest'), jobId: '../../etc' }).success).toBe(false);
    expect(parse('FormatResult', { ...firstOf('FormatResult'), status: 'done' }).success).toBe(false);
  });
});

// The fixtures double as golden examples for WP4 and WP5, so they must also obey §6.11, not just parse.
describe('fixtures/protocol agree with §6.11', () => {
  const byType = (t: WorkerMessageType) => fixtures.filter(f => f.type === t);
  const requests = new Map(byType('JobRequest').map(f => [f.json.jobId as string, f]));
  type Format = { state: string; key: string | null; hint: string | null };

  it.each(byType('JobRequest'))("$file: formatPolicy 'use' only when includeOnly is empty or the stage is full", ({ json }) => {
    if (json.formatPolicy !== 'use') return;
    const includeOnly = json.includeOnly as string[] | null;
    expect(includeOnly === null || includeOnly.length === 0 || json.stage === 'full').toBe(true);
  });

  it.each(byType('JobResult'))('$file: format.key is a 64-hex baseKey (or null) and fits the paired request', ({ json }) => {
    const format = json.format as Format;
    if (format.key !== null) expect(format.key).toMatch(/^[0-9a-f]{64}$/);
    if (['used', 'missing', 'failed', 'fallback'].includes(format.state)) expect(format.key).not.toBeNull();
    const req = requests.get(json.jobId as string)?.json;
    if (!req) return;
    if (req.formatPolicy === 'off') {
      expect(['disabled', 'unsupported']).toContain(format.state);
      const includeOnly = req.includeOnly as string[] | null;
      expect(format.hint).toBe(req.stage === 'fast' && includeOnly?.length ? 'include_only' : 'policy_off');
    }
  });

  it('the key a result used is the one the format request dumped (same project, compiler and preamble)', () => {
    const used = byType('JobResult').filter(f => (f.json.format as Format).state === 'used');
    const dumped = new Set(byType('FormatRequest').map(f => f.json.key));
    expect(used.length).toBeGreaterThan(0);
    for (const f of used) expect(dumped, f.file).toContain((f.json.format as Format).key);
  });
});
