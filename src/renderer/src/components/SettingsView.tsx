import { useEffect, useState } from 'react';
import type { Account, Character, CharacterError, Usage } from '../../../shared/types';
import { Avatar } from './Avatar';
import { swarm } from '../api';

export type SettingsTab = 'characters' | 'accounts';
export type AccountRow = Account & { usage: Usage | null };

const ROLES = ['lead', 'dev', 'reviewer', 'qa'] as const;
const ROLE_HELP: Record<(typeof ROLES)[number], string> = {
  lead: 'plans tickets', dev: 'builds tickets', reviewer: 'reviews pull requests', qa: 'tests in the browser',
};
const MODELS = [{ v: '', label: 'Default' }, { v: 'opus', label: 'Opus' }, { v: 'sonnet', label: 'Sonnet' }, { v: 'haiku', label: 'Haiku' }];
const message = (e: unknown) => String((e as Error).message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

interface Draft { name: string; model: string; roles: string[]; personality: string; account: number | null }
const EMPTY: Draft = { name: '', model: '', roles: ['dev'], personality: '', account: null };
const draftOf = (c: Character, accounts: AccountRow[]): Draft => ({
  name: c.name, model: c.model ?? '', roles: c.roles, personality: c.personality,
  account: accounts.find((a) => String(a.id) === c.account || a.label === c.account)?.id ?? null,
});

function CharacterForm({ original, initial, accounts, onSaved, onDeleted }: {
  original: Character | null; initial: Draft; accounts: AccountRow[]; onSaved: (name: string) => void; onDeleted: () => void;
}) {
  const [d, setD] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const set = (patch: Partial<Draft>) => { setD({ ...d, ...patch }); setSaved(false); };
  const save = async () => {
    try {
      await swarm.saveCharacter({ name: d.name, model: d.model || undefined, roles: d.roles, personality: d.personality, account: d.account }, original?.name);
      setError(null);
      setSaved(true);
      onSaved(d.name.trim());
    } catch (e) {
      setError(message(e));
    }
  };
  return (
    <form className="settings-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <label>Name
        <input value={d.name} onChange={(e) => set({ name: e.target.value })} disabled={!!original} placeholder="e.g. Sara" autoFocus={!original} />
        {original && <span className="note">A name can't change: sessions, tickets and memory use it.</span>}
      </label>
      <fieldset>
        <legend>Roles</legend>
        {ROLES.map((r) => (
          <label key={r} className="check">
            <input type="checkbox" checked={d.roles.includes(r)}
              onChange={(e) => set({ roles: e.target.checked ? [...d.roles, r] : d.roles.filter((x) => x !== r) })} />
            <span>{r}</span><span className="note">{ROLE_HELP[r]}</span>
          </label>
        ))}
      </fieldset>
      <div className="settings-row">
        <label>Model
          <select value={d.model} onChange={(e) => set({ model: e.target.value })}>
            {MODELS.map((m) => <option key={m.v} value={m.v}>{m.label}</option>)}
          </select>
        </label>
        <label>Account
          <select value={d.account ?? ''} onChange={(e) => set({ account: e.target.value ? Number(e.target.value) : null })}>
            <option value="">Any (most room)</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.label}{a.email ? ` · ${a.email}` : ''}</option>)}
          </select>
        </label>
      </div>
      <label>Personality
        <textarea rows={5} value={d.personality} onChange={(e) => set({ personality: e.target.value })}
          placeholder="How they work and talk, in a few lines. e.g. Sara is a strict reviewer who asks for tests." />
      </label>
      {error && <div className="error-row" role="alert">{error}</div>}
      <div className="settings-actions">
        <button type="submit" className="primary">{original ? 'Save' : 'Create character'}</button>
        {saved && <span className="note">Saved.</span>}
        {original && (
          <button type="button" className="danger-link" onClick={async () => {
            try { await swarm.deleteCharacter(original.name); onDeleted(); } catch (e) { setError(message(e)); }
          }}>Delete</button>
        )}
      </div>
    </form>
  );
}

function CharactersTab({ characters, errors, accounts, onChanged }: {
  characters: Character[]; errors: CharacterError[]; accounts: AccountRow[]; onChanged: () => Promise<unknown>;
}) {
  const [selected, setSelected] = useState<string | 'new' | null>(characters[0]?.name ?? 'new');
  const current = characters.find((c) => c.name === selected) ?? null;
  return (
    <div className="settings-split">
      <div className="settings-list">
        {characters.map((c) => (
          <button key={c.name} className={`settings-item ${c.name === selected ? 'on' : ''}`} onClick={() => setSelected(c.name)}>
            <Avatar name={c.name} />
            <span className="title">{c.name}</span>
            <span className="note">{c.roles.join(', ')}{c.model ? ` · ${c.model}` : ''}</span>
          </button>
        ))}
        <button className={`settings-item new ${selected === 'new' ? 'on' : ''}`} onClick={() => setSelected('new')}>+ New character</button>
        {errors.map((e) => <div key={e.file} className="char-error">{e.file.split('/').pop()}: {e.message}</div>)}
        <button className="linkish" onClick={() => swarm.openCharactersFolder()}>Open the characters folder</button>
      </div>
      <div className="settings-detail">
        <CharacterForm key={selected ?? 'none'} original={current} initial={current ? draftOf(current, accounts) : EMPTY} accounts={accounts}
          onSaved={async (name) => { await onChanged(); setSelected(name); }} onDeleted={async () => { await onChanged(); setSelected('new'); }} />
      </div>
    </div>
  );
}

function Bar({ label, pct, cap }: { label: string; pct: number | null; cap: number }) {
  const v = pct ?? 0;
  const level = v >= cap ? 'bad' : v >= cap - 15 ? 'warn' : '';
  return (
    <div className="usage">
      <span className="usage-label">{label}</span>
      <span className="usage-track" role="meter" aria-valuenow={v} aria-valuemin={0} aria-valuemax={100} aria-label={`${label} used`}>
        <span className={`usage-fill ${level}`} style={{ width: `${v}%` }} />
        <span className="usage-cap" style={{ left: `${cap}%` }} title={`Cap ${cap}%`} />
      </span>
      <span className="usage-value">{pct == null ? '—' : `${pct}%`}</span>
    </div>
  );
}

function AccountsTab({ accounts, onLogin }: { accounts: AccountRow[]; onLogin: (tab: { accountId: number; ptyId: string; title: string }) => void }) {
  const [error, setError] = useState<string | null>(null);
  const resets = (a: AccountRow) => (a.usage?.resetsAt ? `resets ${new Date(a.usage.resetsAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` : '');
  return (
    <div className="accounts">
      <p className="note">Agents start on the account with the most room. At an account's cap they move to another one and keep their conversation. The cap applies to both the 5-hour and the weekly limit.</p>
      {accounts.map((a) => (
        <div key={a.id} className={`account-row ${a.enabled ? '' : 'off'}`}>
          <div className="account-head">
            <span className="title">{a.label}</span>
            <span className="note">{a.configDir == null ? 'Terminal login' : ''}{a.email ? `${a.configDir == null ? ' · ' : ''}${a.email}` : a.configDir != null ? 'Not logged in yet' : ''}{a.plan ? ` · ${a.plan}` : ''}</span>
            <label className="check toggle"><input type="checkbox" checked={a.enabled} onChange={(e) => swarm.updateAccount(a.id, { enabled: e.target.checked })} /> On</label>
          </div>
          <Bar label="5-hour" pct={a.usage?.fiveHour ?? null} cap={a.cap} />
          <Bar label="Weekly" pct={a.usage?.weekly ?? null} cap={a.cap} />
          <div className="account-foot">
            <label>Cap <input type="number" min={10} max={100} step={5} defaultValue={a.cap} key={a.cap}
              onBlur={(e) => { const n = Number(e.target.value); if (n && n !== a.cap) void swarm.updateAccount(a.id, { cap: n }); }} /> %</label>
            <span className="note">{resets(a)}</span>
            {a.configDir != null && <button className="danger-link" onClick={() => swarm.removeAccount(a.id).catch((e) => setError(message(e)))}>Remove</button>}
          </div>
        </div>
      ))}
      {error && <div className="error-row" role="alert">{error}</div>}
      <div className="settings-actions">
        <button className="primary" onClick={async () => { const r = await swarm.addAccount(); onLogin({ accountId: r.account.id, ptyId: r.ptyId, title: r.title }); }}>Add account</button>
        <button onClick={() => swarm.refreshAccounts()}>Check usage now</button>
        <span className="note">Add account opens a terminal tab below: type <code>/login</code> there, sign in, then click Done.</span>
      </div>
    </div>
  );
}

/** Settings (spec §23): the crew's characters and the Claude accounts they run on. */
export function SettingsView({ tab, onTab, characters, characterErrors, onCharactersChanged, onLogin }: {
  tab: SettingsTab; onTab: (t: SettingsTab) => void; characters: Character[]; characterErrors: CharacterError[];
  onCharactersChanged: () => Promise<unknown>; onLogin: (tab: { accountId: number; ptyId: string; title: string }) => void;
}) {
  const [accounts, setAccounts] = useState<AccountRow[]>([]);
  useEffect(() => {
    const load = () => swarm.listAccounts().then(setAccounts);
    load();
    return swarm.onAccounts(load);
  }, []);
  return (
    <div className="settings">
      <div className="board-head"><h1>Settings</h1></div>
      <div className="settings-tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'characters'} className={tab === 'characters' ? 'on' : ''} onClick={() => onTab('characters')}>Characters</button>
        <button role="tab" aria-selected={tab === 'accounts'} className={tab === 'accounts' ? 'on' : ''} onClick={() => onTab('accounts')}>Accounts</button>
      </div>
      {tab === 'characters'
        ? <CharactersTab characters={characters} errors={characterErrors} accounts={accounts} onChanged={onCharactersChanged} />
        : <AccountsTab accounts={accounts} onLogin={onLogin} />}
    </div>
  );
}
