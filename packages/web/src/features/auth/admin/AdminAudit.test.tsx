// The admin "审计" table (DESIGN §2.9): newest first, folded JSON, older pages with `before`.

import type { AuditEntry } from '@labtex/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { userSummary } from '../../../app/testing/fixtures.ts';
import { fakeServer, renderWithApp, signIn, teardown } from '../test-support.tsx';
import { AdminAudit, AUDIT_PAGE_SIZE } from './AdminAudit.tsx';

const entry = (id: number, over: Partial<AuditEntry> = {}): AuditEntry => ({
  id, userId: 2, action: 'invite.create', target: `invite:${id}`, data: { kind: 'site', role: 'member' },
  at: new Date(2026, 9, 15, 10, 0, id % 60).getTime(), ...over,
});

beforeEach(() => {
  signIn({ siteRole: 'admin' }, undefined, [userSummary(2, '张三')]);
});
afterEach(() => {
  teardown();
});

describe('AdminAudit', () => {
  test('rows: time, who (system for null, "用户 #id" for unknown), action as stored, target, folded data', async () => {
    fakeServer({
      'GET /api/admin/audit': {
        entries: [
          entry(3, { userId: null, action: 'settings.update', target: 'runtime', data: { compile: { fastTimeoutMs: 30000 } } }),
          entry(2, { userId: 9, action: 'admin.override', target: 'project:7', data: null }),
          entry(1),
        ],
      },
    });
    renderWithApp(<AdminAudit />);
    const row3 = within(await screen.findByTestId('admin-audit-3')).getAllByRole('cell');
    expect(row3.map(c => c.textContent).slice(0, 4)).toEqual(['2026-10-15 10:00:03', '系统', 'settings.update', 'runtime']);
    expect(row3[4]!.querySelector('details')).toBeTruthy();
    expect(row3[4]!.querySelector('pre')!.textContent).toContain('"fastTimeoutMs": 30000');
    const row2 = within(screen.getByTestId('admin-audit-2')).getAllByRole('cell').map(c => c.textContent);
    expect(row2).toEqual(['2026-10-15 10:00:02', '用户 #9', 'admin.override', 'project:7', '—']);
    expect(within(screen.getByTestId('admin-audit-1')).getAllByRole('cell')[1]!.textContent).toBe('张三');
    // Fewer than a page: nothing older to load.
    expect(screen.queryByRole('button', { name: '加载更早的记录' })).toBeNull();
  });

  test('a full page offers older entries, fetched with before = the oldest id shown', async () => {
    const first = Array.from({ length: AUDIT_PAGE_SIZE }, (_, i) => entry(500 - i));
    const server = fakeServer({
      'GET /api/admin/audit': ({ query }) => ({ entries: query.get('before') === null ? first : [entry(7), entry(6)] }),
    });
    renderWithApp(<AdminAudit />);
    fireEvent.click(await screen.findByRole('button', { name: '加载更早的记录' }));
    await screen.findByTestId('admin-audit-6');
    expect(server.callsTo('GET /api/admin/audit').map(c => [c.query.get('limit'), c.query.get('before')]))
      .toEqual([['100', null], ['100', '401']]);
    await waitFor(() => expect(screen.queryByRole('button', { name: '加载更早的记录' })).toBeNull());
  });

  test('empty log', async () => {
    fakeServer({ 'GET /api/admin/audit': { entries: [] } });
    renderWithApp(<AdminAudit />);
    await screen.findByText('还没有审计记录。');
  });
});
