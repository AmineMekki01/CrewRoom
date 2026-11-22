import fs from 'node:fs';
import path from 'node:path';
import type { Db } from './db';
import type { Account, Usage } from '../shared/types';

interface Row { id: number; label: string; config_dir: string | null; cap: number; enabled: number; email: string | null; plan: string | null; created_at: number }
const toAccount = (r: Row): Account => ({
  id: r.id, label: r.label, configDir: r.config_dir, cap: r.cap, enabled: !!r.enabled, email: r.email, plan: r.plan, createdAt: r.created_at,
});
const clampCap = (n: number) => Math.min(100, Math.max(10, Math.round(n)));

export interface AccountsOptions {
  home: string;
  /** Usage of the login in this config dir (null = the terminal login). Tests inject it. */
  usageOf?: (configDir: string | null) => Promise<Usage>;
  /** Email and plan of the login in this config dir. */
  infoOf?: (configDir: string | null) => Promise<{ email: string; plan: string }>;
}

/** The Claude accounts agents run on, their caps and usage (spec §13, §23). */
export class Accounts {
  constructor(private db: Db, private o: AccountsOptions) {}

  list(): Account[] {
    return (this.db.prepare('SELECT * FROM accounts ORDER BY id').all() as Row[]).map(toAccount);
  }

  get(id: number): Account | undefined {
    const r = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as Row | undefined;
    return r && toAccount(r);
  }

  /** Account 1: the user's terminal login, so a single-account setup works exactly as before. */
  ensureDefault(): Account {
    const first = this.list()[0];
    if (first) return first;
    this.db.prepare('INSERT INTO accounts (id, label, config_dir, created_at) VALUES (1, ?, NULL, ?)').run('Claude 1', Date.now());
    return this.get(1)!;
  }

  /** A new account with its own config folder; the user logs in there once. */
  add(): Account {
    const n = this.list().length + 1;
    const r = this.db.prepare('INSERT INTO accounts (label, config_dir, created_at) VALUES (?, NULL, ?)').run(`Claude ${n}`, Date.now());
    const id = Number(r.lastInsertRowid);
    const dir = path.join(this.o.home, 'accounts', String(id));
    fs.mkdirSync(dir, { recursive: true });
    this.db.prepare('UPDATE accounts SET config_dir = ? WHERE id = ?').run(dir, id);
    return this.get(id)!;
  }

  update(id: number, patch: { cap?: number; enabled?: boolean; label?: string; email?: string | null; plan?: string | null }): Account {
    const a = this.get(id);
    if (!a) throw new Error(`no account ${id}`);
    this.db.prepare('UPDATE accounts SET cap = ?, enabled = ?, label = ?, email = ?, plan = ? WHERE id = ?').run(
      patch.cap != null ? clampCap(patch.cap) : a.cap, (patch.enabled ?? a.enabled) ? 1 : 0, patch.label?.trim() || a.label,
      patch.email !== undefined ? patch.email : a.email, patch.plan !== undefined ? patch.plan : a.plan, id);
    return this.get(id)!;
  }

  remove(id: number): void {
    const a = this.get(id);
    if (!a) return;
    if (a.configDir == null) throw new Error("The terminal login can't be removed.");
    this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
  }
}
