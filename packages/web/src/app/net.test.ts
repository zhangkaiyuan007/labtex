import { describe, expect, it } from 'vitest';
import { onNetworkChange, RESUME_HIDDEN_MS, type NetworkChange, type NetworkEnv } from './net.ts';

/** A controllable environment: plain EventTargets and a settable clock. */
function fakeEnv(opts: { connection?: boolean; hidden?: boolean } = {}) {
  let t = 1_000_000;
  let visibility: DocumentVisibilityState = opts.hidden ? 'hidden' : 'visible';
  const win = new EventTarget();
  // defineProperty, not Object.assign: assign would copy the getter's current value, not the getter.
  const doc = Object.defineProperty(new EventTarget(), 'visibilityState', { get: () => visibility }) as EventTarget & {
    readonly visibilityState: DocumentVisibilityState;
  };
  const connection = opts.connection === false ? null : new EventTarget();
  const env: NetworkEnv = { window: win, document: doc, connection, now: () => t };
  return {
    env,
    advance(ms: number) {
      t += ms;
    },
    setVisibility(v: DocumentVisibilityState) {
      visibility = v;
      doc.dispatchEvent(new Event('visibilitychange'));
    },
    fire(target: EventTarget | null, type: string, init: Record<string, unknown> = {}) {
      target!.dispatchEvent(Object.assign(new Event(type), init));
    },
    win,
    doc,
    connection,
  };
}

function record(env: NetworkEnv) {
  const seen: NetworkChange[] = [];
  const off = onNetworkChange(c => seen.push(c), env);
  return { seen, off };
}

describe('onNetworkChange', () => {
  it('reports online, offline and connection changes', () => {
    const f = fakeEnv();
    const { seen } = record(f.env);
    f.fire(f.win, 'offline');
    f.fire(f.win, 'online');
    f.fire(f.connection, 'change');
    expect(seen).toEqual(['offline', 'online', 'connection-change']);
  });

  it('works without the Network Information API', () => {
    const f = fakeEnv({ connection: false });
    const { seen } = record(f.env);
    f.fire(f.win, 'online');
    expect(seen).toEqual(['online']);
  });

  it('reports a bfcache restore as resume, but not a normal pageshow', () => {
    const f = fakeEnv();
    const { seen } = record(f.env);
    f.fire(f.win, 'pageshow', { persisted: false });
    expect(seen).toEqual([]);
    f.fire(f.win, 'pageshow', { persisted: true });
    expect(seen).toEqual(['resume']);
  });

  it('reports resume after the page was hidden for at least 30 s, not after a short switch', () => {
    const f = fakeEnv();
    const { seen } = record(f.env);
    f.setVisibility('hidden');
    f.advance(RESUME_HIDDEN_MS - 1);
    f.setVisibility('visible');
    expect(seen).toEqual([]);

    f.setVisibility('hidden');
    f.advance(RESUME_HIDDEN_MS);
    f.setVisibility('visible');
    expect(seen).toEqual(['resume']);
  });

  it('counts a page that started hidden (background tab) from the moment it subscribed', () => {
    const f = fakeEnv({ hidden: true });
    const { seen } = record(f.env);
    f.advance(RESUME_HIDDEN_MS + 5000);
    f.setVisibility('visible');
    expect(seen).toEqual(['resume']);
  });

  it('reports a Page Lifecycle resume, and one return only once', () => {
    const f = fakeEnv();
    const { seen } = record(f.env);
    f.setVisibility('hidden');
    f.advance(60_000);
    // A frozen tab that comes back fires resume and visibilitychange, a bfcache one pageshow too.
    f.fire(f.doc, 'resume');
    f.setVisibility('visible');
    f.fire(f.win, 'pageshow', { persisted: true });
    expect(seen).toEqual(['resume']);
    f.advance(5000);
    f.fire(f.doc, 'resume');
    expect(seen).toEqual(['resume', 'resume']);
  });

  it('stops listening when unsubscribed', () => {
    const f = fakeEnv();
    const { seen, off } = record(f.env);
    off();
    f.fire(f.win, 'online');
    f.fire(f.win, 'offline');
    f.fire(f.connection, 'change');
    f.fire(f.win, 'pageshow', { persisted: true });
    expect(seen).toEqual([]);
  });

  it('is inert without a browser environment', () => {
    expect(() => onNetworkChange(() => {}, null)()).not.toThrow();
  });
});
