import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { CollabSessionContext, useCollabSession, useCollabStatus, useEditorBus, usePresenceStates } from './contexts.ts';
import { FakeCollabSession } from './testing/FakeCollabSession.ts';

const sessions: FakeCollabSession[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.destroy();
});

function Probe() {
  const session = useCollabSession();
  const status = useCollabStatus(session);
  const states = usePresenceStates(session);
  const names = [...states.values()].map(s => `${s.user.name}:${s.mode}`).sort();
  return (
    <div>
      <span data-testid="status">{status}</span>
      <span data-testid="people">{names.join(',')}</span>
    </div>
  );
}

describe('workspace contexts', () => {
  it('re-render on presence and status changes', () => {
    const session = new FakeCollabSession(1, { user: { id: 1, name: 'Alice', colorIndex: 0 } });
    sessions.push(session);
    render(
      <CollabSessionContext.Provider value={session}>
        <Probe />
      </CollabSessionContext.Provider>,
    );
    expect(screen.getByTestId('status').textContent).toBe('connected');
    expect(screen.getByTestId('people').textContent).toBe('Alice:viewing');

    act(() => {
      session.addPeer({ id: 2, name: 'Bob', colorIndex: 1 }, { mode: 'editing' });
      session.setStatus('offline');
    });
    expect(screen.getByTestId('status').textContent).toBe('offline');
    expect(screen.getByTestId('people').textContent).toBe('Alice:viewing,Bob:editing');
  });

  it('throw a clear error outside the provider', () => {
    function Bus() {
      useEditorBus();
      return null;
    }
    const spy = console.error;
    console.error = () => {};
    try {
      expect(() => render(<Bus />)).toThrow(/EditorBusContext/);
    } finally {
      console.error = spy;
    }
  });
});
