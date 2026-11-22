import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { openDb } from '../src/core/db';
import { Accounts } from '../src/core/accounts';

export function accountsSetup(o: Partial<ConstructorParameters<typeof Accounts>[1]> = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-'));
  const db = openDb(':memory:');
  const accounts = new Accounts(db, { home, ...o });
  return { home, db, accounts };
}

test('the terminal login is account 1 and is created once', () => {
  const { accounts } = accountsSetup();
  const a = accounts.ensureDefault();
  accounts.ensureDefault();
  expect(accounts.list()).toHaveLength(1);
  expect(a).toMatchObject({ id: 1, configDir: null, cap: 90, enabled: true, label: 'Claude 1' });
});

test('added accounts get their own config folder', () => {
  const { accounts, home } = accountsSetup();
  accounts.ensureDefault();
  const b = accounts.add();
  expect(b.label).toBe('Claude 2');
  expect(b.configDir).toBe(path.join(home, 'accounts', String(b.id)));
  expect(fs.existsSync(b.configDir!)).toBe(true);
});

test("caps are clamped to 10-100 and account 1 can't be removed", () => {
  const { accounts } = accountsSetup();
  const a = accounts.ensureDefault();
  expect(accounts.update(a.id, { cap: 5 }).cap).toBe(10);
  expect(accounts.update(a.id, { cap: 250 }).cap).toBe(100);
  expect(accounts.update(a.id, { enabled: false }).enabled).toBe(false);
  expect(() => accounts.remove(a.id)).toThrow("The terminal login can't be removed.");
  const b = accounts.add();
  accounts.remove(b.id);
  expect(accounts.list().map((x) => x.id)).toEqual([a.id]);
});
