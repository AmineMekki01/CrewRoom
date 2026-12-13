import { addTurns, turnRows, turnsBySession } from '../crew/cost';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Db } from '../data/db';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { AsyncQueue } from '../agents/asyncQueue';
import type { Account, Provider, SwarmEvent, Usage } from '../../shared/types';

type RateLimit = Extract<SwarmEvent, { kind: 'rate_limit' }>;
const HOUR = 60 * 60_000;

/**
 * Exact usage of a login, from the SDK's /usage call: no prompt, no tokens (verified 2026-11-22, spec §23).
 * ponytail: the call is marked experimental; callers treat any failure as "unknown" and fall back to stream events.
 */
/** `p`, or an error after `ms`; the timer is cleared either way. */
export function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(message)), ms); })]).finally(() => clearTimeout(timer));
}

export async function sdkUsage(configDir: string | null): Promise<Usage> {
  const input = new AsyncQueue<never>();
  const q = query({ prompt: input, options: { settingSources: [], persistSession: false, tools: [],
    ...(configDir ? { env: { ...process.env, CLAUDE_CONFIG_DIR: configDir } as Record<string, string> } : {}) } });
  try {
    const call = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
    const r = await withTimeout(call, 10_000, 'usage call timed out');
    const rl = r.rate_limits;
    if (!r.rate_limits_available || !rl) throw new Error('no plan limits for this login');
    const resets = [rl.five_hour?.resets_at, rl.seven_day?.resets_at].filter((x): x is string => !!x).map((x) => Date.parse(x));
    return { fiveHour: rl.five_hour?.utilization ?? null, weekly: rl.seven_day?.utilization ?? null, resetsAt: resets.length ? Math.min(...resets) : null, at: Date.now() };
  } finally {
    input.end();
    q.close();
  }
}

interface CodexWindow { used_percent?: number; window_minutes?: number; resets_at?: number }

/**
 * Codex usage from its own session logs (spec §24, verified 2026-11-23): after every turn Codex writes
 * `rate_limits` into `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl`. The newest log's last entry wins. No tokens.
 * Windows up to 5 hours count as the 5-hour limit, longer ones as the weekly (or monthly) limit.
 */
export function codexUsage(codexHome: string): Usage {
  const empty: Usage = { fiveHour: null, weekly: null, resetsAt: null, at: Date.now() };
  const root = path.join(codexHome, 'sessions');
  const files: { f: string; t: number }[] = [];
  const walk = (dir: string, depth: number) => {
    let names: string[];
    try { names = fs.readdirSync(dir).sort().reverse(); } catch { return; }
    for (const n of depth < 3 ? names.slice(0, 31) : names) { // newest folders first; a month of days is plenty
      const p = path.join(dir, n);
      if (depth < 3) walk(p, depth + 1);
      else if (n.startsWith('rollout-') && n.endsWith('.jsonl')) files.push({ f: p, t: fs.statSync(p).mtimeMs });
    }
  };
  walk(root, 0);
  for (const { f } of files.sort((a, b) => b.t - a.t).slice(0, 20)) {
    const lines = fs.readFileSync(f, 'utf8').trimEnd().split('\n').reverse();
    for (const l of lines) {
      if (!l.includes('"rate_limits"')) continue;
      try {
        const rl = (JSON.parse(l) as { payload?: { rate_limits?: { primary?: CodexWindow | null; secondary?: CodexWindow | null } } }).payload?.rate_limits;
        if (!rl) continue;
        const u: Usage = { ...empty };
        const resets: number[] = [];
        for (const w of [rl.primary, rl.secondary]) {
          if (!w || w.used_percent == null) continue;
          const key = (w.window_minutes ?? 0) <= 300 ? 'fiveHour' : 'weekly';
          u[key] = Math.max(u[key] ?? 0, Math.round(w.used_percent));
          if (w.resets_at) resets.push(w.resets_at * 1000);
        }
        u.resetsAt = resets.length ? Math.min(...resets) : null;
        return u;
      } catch {
        // a half-written line: try the one before
      }
    }
  }
  return empty;
}

/** Email and plan of a Codex login, read from its login file (no network, no tokens used or shown). */
export function codexInfo(codexHome: string): { email: string; plan: string } {
  let idToken: unknown;
  try {
    idToken = (JSON.parse(fs.readFileSync(path.join(codexHome, 'auth.json'), 'utf8')) as { tokens?: { id_token?: unknown } }).tokens?.id_token;
  } catch {
    throw new Error('Not logged in to Codex yet.');
  }
  if (typeof idToken !== 'string' || idToken.split('.').length !== 3) throw new Error('Not logged in to Codex yet.');
  const claims = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8')) as Record<string, unknown>;
  const auth = (claims['https://api.openai.com/auth'] ?? {}) as { chatgpt_plan_type?: string };
  return { email: String(claims.email ?? ''), plan: auth.chatgpt_plan_type ?? '' };
}

/** Email and plan of a login (no tokens). */
export async function sdkInfo(configDir: string | null): Promise<{ email: string; plan: string }> {
  const input = new AsyncQueue<never>();
  const q = query({ prompt: input, options: { ...(configDir ? { env: { ...process.env, CLAUDE_CONFIG_DIR: configDir } as Record<string, string> } : {}) } });
  try {
    // A login that never answers would leave "Done" hanging: it is given up after 15 s.
    const i = await withTimeout(q.accountInfo(), 15_000, 'the login check timed out');
    return { email: i.email ?? '', plan: i.subscriptionType ?? '' };
  } finally {
    input.end();
    q.close();
  }
}

interface Row { id: number; provider: Provider; label: string; config_dir: string | null; cap: number; enabled: number; email: string | null; plan: string | null; created_at: number; retired?: number; api_key?: string | null; daily_usd?: number | null }
const toAccount = (r: Row): Account => ({
  id: r.id, provider: r.provider ?? 'claude-code', label: r.label, configDir: r.config_dir, cap: r.cap, enabled: !!r.enabled, email: r.email, plan: r.plan, createdAt: r.created_at, retired: !!r.retired, apiKey: !!r.api_key, dailyUsd: r.daily_usd ?? null,
});
const NAME: Record<Provider, string> = { 'claude-code': 'Claude', codex: 'Codex', opencode: 'OpenCode' };
const clampCap = (n: number) => Math.min(100, Math.max(10, Math.round(n)));

export interface AccountsOptions {
  home: string;
  /** Where the terminal login keeps its files (default ~/.claude). Tests point it elsewhere. */
  terminalDir?: string;
  /** Where the terminal's Codex login keeps its files (default ~/.codex). */
  codexHomeDir?: string;
  /** Usage of the login in this config dir (null = the terminal login). Tests inject it. */
  usageOf?: (configDir: string | null) => Promise<Usage>;
  /** Email and plan of the login in this config dir. */
  infoOf?: (configDir: string | null) => Promise<{ email: string; plan: string }>;
  /** `opencode auth list` in the agents' own OpenCode home: what it's signed in to. */
  opencodeAuth?: () => Promise<string>;
}

/** The Claude accounts agents run on, their caps and usage (spec §13, §23). */
export class Accounts {
  private usages = new Map<number, Usage>();
  private listeners = new Set<() => void>();

  constructor(private db: Db, private o: AccountsOptions) {}

  /** Called on every usage change (for the UI and to wake waiting sessions). */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private wake: ReturnType<typeof setTimeout> | null = null;

  private set(id: number, u: Usage): void {
    this.usages.set(id, u);
    this.notify();
  }

  /** Tells listeners (UI, waiting sessions), each on its own; and wakes them again at the next known reset. */
  private notify(): void {
    for (const fn of this.listeners) {
      try { fn(); } catch (e) { console.error('accounts: a listener failed:', e); }
    }
    if (this.wake) clearTimeout(this.wake);
    const next = [...this.usages.values()].map((x) => x.resetsAt).filter((t): t is number => !!t && t > Date.now());
    // A daily $ limit frees its account at midnight.
    if (this.list().some((a) => a.apiKey && a.dailyUsd != null)) next.push(new Date().setHours(24, 0, 0, 0));
    // A limit that resets frees the account even when the usage call is down (spec §23).
    if (next.length) this.wake = setTimeout(() => this.notify(), Math.min(Math.min(...next) - Date.now() + 1000, 2 ** 31 - 1));
  }

  usage(id: number): Usage | null {
    return this.usages.get(id) ?? null;
  }

  /** Asks each account (or one) for its usage; a failure keeps the last known value. */
  async refresh(id?: number): Promise<void> {
    const usageOf = this.o.usageOf;
    await Promise.all((id != null ? [this.get(id)!] : this.list()).filter(Boolean).map(async (a) => {
      if (a.provider === 'opencode' || a.apiKey || (a.provider === 'claude-code' && !usageOf)) return; // cost, not limits
      try {
        const u = a.provider === 'codex' ? codexUsage(this.dirOf(a)) : await usageOf!(a.configDir);
        // A limit we hit stays full until its reset, even if the usage call disagrees for a moment.
        const prev = this.usages.get(a.id);
        const held = prev && prev.fiveHour === 100 && prev.weekly === 100 && prev.resetsAt && prev.resetsAt > Date.now();
        if (!held) this.set(a.id, u);
      } catch (e) {
        console.error(`accounts: usage of ${a.label} unavailable:`, (e as Error).message);
      }
    }));
  }

  /** Reads email and plan for each account (after a login); failures leave them as they were. */
  async refreshInfo(id?: number): Promise<void> {
    const infoOf = this.o.infoOf;
    await Promise.all((id != null ? [this.get(id)!] : this.list()).filter(Boolean).map(async (a) => {
      if (a.provider === 'opencode') {
        // Read from OpenCode itself, so a sign-in from the browser, the terminal tab or before this run all show.
        if (this.o.opencodeAuth) await this.o.opencodeAuth().then((out) => this.update(a.id, { email: opencodeSignedIn(out) }), () => undefined);
        return;
      }
      if (a.apiKey || (a.provider === 'claude-code' && !infoOf)) return;
      try {
        const i = a.provider === 'codex' ? codexInfo(this.dirOf(a)) : await infoOf!(a.configDir);
        const now = this.get(a.id)!;
        // The terminal login follows whatever the terminal is signed in to: if that changed, stop using it silently.
        if (now.configDir == null && now.email && i.email && i.email !== now.email) {
          this.switched.set(a.id, { from: now.email, to: i.email });
          this.update(a.id, { email: i.email, plan: i.plan || null, enabled: false });
          return;
        }
        this.update(a.id, { email: i.email || null, plan: i.plan || null });
      } catch (e) {
        console.error(`accounts: ${a.label} isn't logged in yet:`, (e as Error).message);
      }
    }));
  }

  /** Terminal logins whose account changed under them (this run), for the notice. */
  private switched = new Map<number, { from: string; to: string }>();

  /** Why an account needs attention, or null: its terminal login changed, or another enabled account shares its login. */
  notice(id: number): string | null {
    const a = this.get(id);
    if (!a) return null;
    const s = this.switched.get(id);
    if (s && !a.enabled) {
      return `Your terminal switched from ${s.from} to ${s.to}, and this account follows the terminal: switched off. Add ${s.from} as its own account so agents never depend on the terminal.`;
    }
    const twin = a.enabled && a.email ? this.list(a.provider).find((x) => x.id !== a.id && x.enabled && x.email === a.email) : undefined;
    return twin ? `Same login as ${twin.label} (${a.email}): they share one usage limit. Turn one off, or sign it in to another account.` : null;
  }

  /** Reads the usage of every account every `everyMs` (and checks the terminal logins). Returns a stop function. */
  startPolling(everyMs = 120_000): () => void {
    const tick = () => {
      void this.refresh();
      for (const a of this.list()) if (a.configDir == null) void this.refreshInfo(a.id);
    };
    tick();
    const t = setInterval(tick, everyMs);
    return () => clearInterval(t);
  }

  /** A rate_limit event from a session on this account. */
  observe(id: number, e: RateLimit): void {
    const prev = this.usages.get(id) ?? { fiveHour: null, weekly: null, resetsAt: null, at: 0 };
    const key = e.limitType === 'five_hour' ? 'fiveHour' : e.limitType?.startsWith('seven_day') ? 'weekly' : null;
    if (e.status === 'rejected') {
      const resetsAt = e.resetsAt ? e.resetsAt * 1000 : Date.now() + HOUR;
      this.set(id, { ...prev, ...(key ? { [key]: 100 } : { fiveHour: 100, weekly: 100 }), resetsAt, at: Date.now() });
    } else if (key && e.utilization != null) {
      this.set(id, { ...prev, [key]: Math.round(e.utilization * 100), at: Date.now() });
    }
  }

  /** A hard limit error: the account is full until the reset it reported, or for an hour. */
  limitHit(id: number, resetsAt?: number): void {
    const prev = this.usages.get(id);
    this.set(id, { fiveHour: 100, weekly: 100, resetsAt: resetsAt ?? (prev?.resetsAt && prev.resetsAt > Date.now() ? prev.resetsAt : Date.now() + HOUR), at: Date.now() });
  }

  /** Percent left before the fuller window runs out (unknown counts as empty). */
  room(id: number): number {
    const raw = this.usages.get(id);
    const u = raw?.resetsAt != null && raw.resetsAt <= Date.now() ? undefined : raw; // past its reset: unknown again
    return 100 - Math.max(u?.fiveHour ?? 0, u?.weekly ?? 0);
  }

  /** The usable account with the most room (a pinned one first while it's usable); null when every one is full. */
  pick(a?: number | null | Provider, b: Provider = 'claude-code'): Account | null {
    const provider = typeof a === 'string' ? a : b;
    const pinned = typeof a === 'number' ? a : null;
    const usable = this.list(provider).filter((x) => this.usable(x.id));
    const p = pinned != null ? usable.find((a) => a.id === pinned) : undefined;
    return p ?? usable.sort((a, b) => this.room(b.id) - this.room(a.id) || a.id - b.id)[0] ?? null;
  }

  /** The config folder an account's sessions live in. */
  dirOf(a: Account): string {
    return a.configDir ?? this.defaultDir(a.provider);
  }

  /** A character's `account:` (an account id or label) → its id, or null. */
  resolve(ref?: string | null): number | null {
    if (!ref) return null;
    const a = this.list().find((x) => String(x.id) === ref.trim() || x.label.toLowerCase() === ref.trim().toLowerCase());
    return a?.id ?? null;
  }

  /** Enabled, under its cap, and logged in (an added account counts once its email is known). */
  usable(id: number | null | undefined): boolean {
    const a = id != null ? this.get(id) : undefined;
    return !!a && !a.retired && a.enabled && this.loggedIn(a) && !this.overCap(a.id);
  }

  /** The terminal logins count as logged in; an added account once Crewroom saw its login. */
  private loggedIn(a: Account): boolean {
    if (a.configDir == null) return true;
    return a.provider === 'codex' ? fs.existsSync(path.join(a.configDir, 'auth.json')) : !!a.email;
  }

  private defaultDir(provider: Provider): string {
    if (provider === 'opencode') return path.join(this.o.home, 'opencode'); // the agents' own OpenCode home (spec §30)
    return provider === 'codex' ? this.o.codexHomeDir ?? path.join(os.homedir(), '.codex') : this.o.terminalDir ?? path.join(os.homedir(), '.claude');
  }

  /** Whether the tool has at least one account switched on and logged in (full or not). */
  ready(provider: Provider): boolean {
    return this.list(provider).some((a) => a.enabled && this.loggedIn(a));
  }

  /** An account's folder by id, also for one that was removed (its folder stays on disk). */
  dirOfId(id: number): string {
    const a = this.get(id);
    return a ? this.dirOf(a) : path.join(this.o.home, 'accounts', String(id));
  }

  /** The earliest time an enabled account's limit resets, when known. */
  earliestReset(provider?: Provider): number | null {
    const r = this.list(provider).filter((a) => a.enabled).map((a) => this.usages.get(a.id)?.resetsAt).filter((x): x is number => !!x);
    return r.length ? Math.min(...r) : null;
  }

  overCap(id: number): boolean {
    const a = this.get(id);
    if (a?.apiKey && a.dailyUsd != null && this.spentToday(id) >= a.dailyUsd) return true; // its $ for today is used up
    return !a || 100 - this.room(id) >= a.cap;
  }

  /** $ the account's sessions spent since midnight (local time), at API prices. */
  spentToday(id: number): number {
    // Asked before every turn: read again at most every 15 s.
    const hit = this.spent.get(id);
    if (hit && Date.now() - hit.at < 15_000) return hit.usd;
    const since = new Date().setHours(0, 0, 0, 0);
    const total = [...turnsBySession(turnRows(this.db, { accountId: id, since })).values()]
      .reduce((n, t) => n + addTurns(t, since, (x) => x.accountId === id).usd, 0);
    const usd = Math.round(total * 1e4) / 1e4;
    this.spent.set(id, { at: Date.now(), usd });
    return usd;
  }
  private spent = new Map<number, { at: number; usd: number }>();

  /** A turn on the account ended: its spend is read again next time. */
  spendChanged(id: number): void {
    this.spent.delete(id);
  }

  /** The accounts in use (retired terminal logins left out). */
  list(provider?: Provider): Account[] {
    return this.listAll(provider).filter((a) => !a.retired);
  }

  /** Every account, retired ones too: where older conversations may live. */
  listAll(provider?: Provider): Account[] {
    const all = (this.db.prepare('SELECT * FROM accounts ORDER BY id').all() as Row[]).map(toAccount);
    return provider ? all.filter((a) => a.provider === provider) : all;
  }

  /**
   * Crewroom never uses the terminal's login: whatever the user signs in to in their terminal must not move agents.
   * Each terminal login becomes an account of Crewroom's own (same name and cap, its own folder, signed in once);
   * the old one is retired, kept only so earlier conversations can be found and carried over.
   */
  ownLogins(provider: Provider): void {
    for (const old of this.list(provider).filter((a) => a.configDir == null && provider !== 'opencode')) {
      const own = this.add(provider);
      this.db.prepare('UPDATE accounts SET retired = 1, enabled = 0, label = ? WHERE id = ?').run(`${old.label} (terminal, retired)`, old.id);
      this.db.prepare('UPDATE accounts SET label = ?, cap = ? WHERE id = ?').run(old.label, old.cap, own.id);
    }
    this.notify();
  }

  /**
   * An account billed per use with an API key (no subscription login). `sealed` is the key as the app stores it
   * (encrypted with the OS keychain); `key` only gives the last characters to show.
   */
  addApiKey(provider: Provider, sealed: string, key: string): Account {
    const a = this.add(provider);
    this.db.prepare('UPDATE accounts SET api_key = ?, email = ?, plan = ? WHERE id = ?').run(sealed, `API key …${key.trim().slice(-4)}`, 'Pay per use', a.id);
    this.notify();
    return this.get(a.id)!;
  }

  /** The stored (sealed) API key of an account, if it uses one. */
  apiKey(id: number): string | null {
    return (this.db.prepare('SELECT api_key FROM accounts WHERE id = ?').get(id) as { api_key: string | null } | undefined)?.api_key ?? null;
  }

  /** An account of Crewroom's own to sign in to, when the tool has none. */
  ensureOwn(provider: Provider): Account {
    return this.list(provider)[0] ?? this.add(provider);
  }

  get(id: number): Account | undefined {
    const r = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as Row | undefined;
    return r && toAccount(r);
  }

  /** Account 1: the user's terminal login, so a single-account setup works exactly as before. */
  ensureDefault(provider: Provider = 'claude-code'): Account {
    const first = this.list(provider)[0];
    if (first) return first;
    const r = this.db.prepare('INSERT INTO accounts (provider, label, config_dir, created_at) VALUES (?, ?, NULL, ?)').run(provider, `${NAME[provider]} 1`, Date.now());
    return this.get(Number(r.lastInsertRowid))!;
  }

  /** A new account with its own config folder; the user logs in there once. */
  add(provider: Provider = 'claude-code'): Account {
    const taken = new Set(this.listAll(provider).map((a) => a.label));
    let n = this.list(provider).length + 1;
    while (taken.has(`${NAME[provider]} ${n}`)) n++;
    const r = this.db.prepare('INSERT INTO accounts (provider, label, config_dir, created_at) VALUES (?, ?, NULL, ?)').run(provider, `${NAME[provider]} ${n}`, Date.now());
    const id = Number(r.lastInsertRowid);
    const dir = path.join(this.o.home, 'accounts', String(id));
    fs.mkdirSync(dir, { recursive: true });
    // The same agents on another account: share the terminal login's Claude settings, instructions and subagents.
    const terminal = provider === 'codex' ? this.defaultDir('codex') : this.defaultDir('claude-code');
    for (const f of provider === 'codex' ? ['config.toml', 'AGENTS.md'] : ['settings.json', 'CLAUDE.md', 'agents']) {
      if (fs.existsSync(path.join(terminal, f)) && !fs.existsSync(path.join(dir, f))) fs.symlinkSync(path.join(terminal, f), path.join(dir, f));
    }
    this.db.prepare('UPDATE accounts SET config_dir = ? WHERE id = ?').run(dir, id);
    return this.get(id)!;
  }

  update(id: number, patch: { cap?: number; enabled?: boolean; label?: string; email?: string | null; plan?: string | null; dailyUsd?: number | null }): Account {
    const a = this.get(id);
    if (!a) throw new Error(`no account ${id}`);
    if (patch.dailyUsd !== undefined) {
      // 0 is a real limit (no new work on the account); empty is none.
      const v = patch.dailyUsd == null || !(patch.dailyUsd >= 0) ? null : Math.round(patch.dailyUsd * 100) / 100;
      this.db.prepare('UPDATE accounts SET daily_usd = ? WHERE id = ?').run(v, id);
    }
    this.db.prepare('UPDATE accounts SET cap = ?, enabled = ?, label = ?, email = ?, plan = ? WHERE id = ?').run(
      patch.cap != null ? clampCap(patch.cap) : a.cap, (patch.enabled ?? a.enabled) ? 1 : 0, patch.label?.trim() || a.label,
      patch.email !== undefined ? patch.email : a.email, patch.plan !== undefined ? patch.plan : a.plan, id);
    this.notify();
    return this.get(id)!;
  }

  remove(id: number): void {
    const a = this.get(id);
    if (!a) return;
    if (a.configDir == null) throw new Error("The terminal login can't be removed.");
    this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
    this.usages.delete(id);
    this.notify();
  }
}

/** What `opencode auth list` says it's signed in to ("OpenCode Console · Personal"), or null when nothing. */
export function opencodeSignedIn(out: string): string | null {
  const seen = new Set<string>();
  for (const line of out.split('\n')) {
    const [integration, account] = line.trim().split(/\s{2,}/);
    if (integration && account && !/^No authenticated/i.test(integration)) seen.add(`${integration} · ${account}`);
  }
  return seen.size ? [...seen].join(', ') : null;
}
