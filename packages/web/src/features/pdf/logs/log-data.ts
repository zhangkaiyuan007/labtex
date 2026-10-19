// Build logs on demand (ARCH §6.13 "按需取日志", §8.6). log.json can be hundreds of KB because every entry
// carries its raw text, which is too much to pull across a slow link after every build. So:
//
// - a build's log is fetched only when it has errors or warnings, or when the log panel is open;
// - the list comes from `log.json?view=summary` (every `raw` is ''), and an entry's full text from
//   `log.json?entry=<i>` when the reader expands it;
// - the raw `output.log` only when the reader opens it in the "全部" tab.
//
// Builds are immutable (the endpoints answer with immutable cache headers), so results are cached by
// buildId for the life of the tab, the eight most recent builds' logs at most.

import { BINARY, type BuildView, type LogEntry, type ParsedLog } from '@labtex/shared';
import { QueryObserver } from '@tanstack/react-query';
import { create } from 'zustand';
import { qk, queryClient } from '../../../app/query.ts';
import type { CompileSnapshot } from '../local-types.ts';

export type Loadable<T> = { status: 'loading' } | { status: 'ready'; value: T } | { status: 'error'; message: string };

interface LogStore {
  logs: Readonly<Record<string, Loadable<ParsedLog>>>;
  /** Full entries by `<buildId>:<index>`. */
  entries: Readonly<Record<string, Loadable<LogEntry>>>;
  /** Raw output.log by buildId. */
  raw: Readonly<Record<string, Loadable<string>>>;
}

export const useLogStore = create<LogStore>()(() => ({ logs: {}, entries: {}, raw: {} }));

const MAX_CACHED_BUILDS = 8;
const order: string[] = [];

function remember(buildId: string): void {
  const i = order.indexOf(buildId);
  if (i >= 0) order.splice(i, 1);
  order.push(buildId);
  while (order.length > MAX_CACHED_BUILDS) {
    const old = order.shift()!;
    useLogStore.setState(s => ({
      logs: omit(s.logs, k => k === old),
      entries: omit(s.entries, k => k.startsWith(`${old}:`)),
      raw: omit(s.raw, k => k === old),
    }));
  }
}

function omit<V>(rec: Readonly<Record<string, V>>, drop: (key: string) => boolean): Record<string, V> {
  return Object.fromEntries(Object.entries(rec).filter(([k]) => !drop(k)));
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(res.status === 404 ? '这次编译的日志已经被清理' : `日志加载失败（${res.status}）`);
  return (await res.json()) as T;
}

/** Whether a build's log is worth fetching without the panel open. */
export function logWanted(build: BuildView | null, panelOpen: boolean): boolean {
  if (!build || !build.artifacts.includes('log.json')) return false;
  return panelOpen || build.errors + build.warnings > 0;
}

export function logUrl(build: Pick<BuildView, 'projectId' | 'buildId'>, query: string): string {
  return `${BINARY.artifact(build.projectId, build.buildId, 'log.json')}?${query}`;
}

type Slot = keyof LogStore;

/**
 * Fetches one thing about a build into `slot[key]` unless it is cached or on its way. The build becomes the
 * most recently used one; a result that arrives after its build was evicted is dropped, so the cache never
 * holds more than MAX_CACHED_BUILDS builds.
 */
function load<V>(slot: Slot, buildId: string, key: string, fetchValue: () => Promise<V>): void {
  const cur = useLogStore.getState()[slot][key];
  if (cur && cur.status !== 'error') return;
  remember(buildId);
  const put = (v: Loadable<V>) => {
    if (!order.includes(buildId)) return;
    useLogStore.setState(s => ({ [slot]: { ...s[slot], [key]: v } }));
  };
  put({ status: 'loading' });
  fetchValue().then(
    value => put({ status: 'ready', value }),
    (err: unknown) => put({ status: 'error', message: messageOf(err) }),
  );
}

/** Starts fetching the summary of `build`'s log unless it is cached or on its way. */
export function ensureLog(build: BuildView): void {
  load<ParsedLog>('logs', build.buildId, build.buildId, () => getJson(logUrl(build, 'view=summary')));
}

/** Starts fetching entry `index` of `build`'s log in full (with `raw`). */
export function ensureEntry(build: BuildView, index: number): void {
  load<LogEntry>('entries', build.buildId, `${build.buildId}:${index}`, () => getJson(logUrl(build, `entry=${index}`)));
}

/** Starts fetching `build`'s output.log as text. */
export function ensureRawLog(build: BuildView): void {
  load<string>('raw', build.buildId, build.buildId, async () => {
    const res = await fetch(BINARY.artifact(build.projectId, build.buildId, 'output.log'), { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`日志加载失败（${res.status}）`);
    return res.text();
  });
}

function messageOf(err: unknown): string {
  return err instanceof Error && err.message ? err.message : '日志加载失败';
}

/**
 * Follows the latest build of a project and its log outside React (the editor's lint extension): calls
 * `cb` with the parsed log of the latest build once it is there, or null while there is none worth
 * showing. Fetches the log when the build has errors or warnings.
 */
export function subscribeLatestLog(projectId: number, cb: (build: BuildView | null, log: ParsedLog | null) => void): () => void {
  const observer = new QueryObserver<CompileSnapshot>(queryClient, { queryKey: qk.compile(projectId), enabled: false });
  let build: BuildView | null = observer.getCurrentResult().data?.build ?? null;
  let last: ParsedLog | null | undefined;
  const emit = () => {
    if (build && logWanted(build, false)) ensureLog(build);
    const entry = build ? useLogStore.getState().logs[build.buildId] : undefined;
    const log = entry?.status === 'ready' ? entry.value : null;
    if (log === last) return;
    last = log;
    cb(build, log);
  };
  const offQuery = observer.subscribe(r => {
    const next = r.data?.build ?? null;
    if (next?.buildId === build?.buildId) return;
    build = next;
    emit();
  });
  const offLogs = useLogStore.subscribe(emit);
  emit();
  return () => {
    offQuery();
    offLogs();
  };
}

/** Test hook. */
export function resetLogStoreForTests(): void {
  order.length = 0;
  useLogStore.setState({ logs: {}, entries: {}, raw: {} });
}
