import { expect, test } from 'vitest';
import { NOTIFY_GROUPS, shouldNotify } from '../src/shared/notify';
import { openDb } from '../src/core/data/db';
import { Store } from '../src/core/data/store';

test('by default you hear about what needs you; learned notes and playbook changes never notify', () => {
  expect(NOTIFY_GROUPS.map((g) => g.id)).toEqual(['asks', 'merge', 'plans', 'problems', 'meetings']);
  for (const k of ['question', 'permission', 'review', 'plan', 'proposal', 'alert'] as const) expect(shouldNotify(k, {})).toBe(true);
  expect(shouldNotify('meeting', {})).toBe(false);
  expect(shouldNotify('memory', { meetings: true })).toBe(false);
  expect(shouldNotify('playbook', {})).toBe(false);
});

test('turning a group off silences its kinds only', () => {
  expect(shouldNotify('plan', { plans: false })).toBe(false);
  expect(shouldNotify('proposal', { plans: false })).toBe(false);
  expect(shouldNotify('question', { plans: false })).toBe(true);
  expect(shouldNotify('meeting', { meetings: true })).toBe(true);
});

test('settings are kept in the database', () => {
  const store = new Store(openDb(':memory:'));
  expect(store.getSetting('notifications')).toBeNull();
  store.setSetting('notifications', JSON.stringify({ plans: false }));
  expect(JSON.parse(store.getSetting('notifications')!)).toEqual({ plans: false });
});

test('a broken saved choice falls back to the defaults instead of failing', () => {
  expect(shouldNotify('plan', null)).toBe(true);
  expect(shouldNotify('plan', { plans: 'no' } as never)).toBe(true);
});
