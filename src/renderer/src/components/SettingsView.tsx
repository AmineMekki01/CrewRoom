import { useEffect, useState } from 'react';
import type { Account, Character, CharacterError, ModelChoice, Provider, Usage } from '../../../shared/types';
import { Avatar } from './Avatar';
import { personalityFor } from '../../../shared/characterCopy';
import { swarm } from '../api';

export type SettingsTab = 'characters' | 'accounts';
export type AccountRow = Account & { usage: Usage | null; notice?: string | null };

const ROLES = ['lead', 'dev', 'reviewer', 'qa', 'designer'] as const;
const ROLE_HELP: Record<(typeof ROLES)[number], string> = {
  lead: 'plans tickets', dev: 'builds tickets', reviewer: 'reviews pull requests', qa: 'tests in the browser', designer: 'briefs and checks what users see',
};
const TOOLS: { v: Provider; label: string }[] = [{ v: 'claude-code', label: 'Claude Code' }, { v: 'codex', label: 'Codex' }, { v: 'opencode', label: 'OpenCode' }];
/** A model picker that shows the tool's own list, as the tool names it; older models under "More models". */
function ModelSelect({ value, list, onChange, defaultLabel }: { value: string; list: ModelChoice[]; onChange: (v: string) => void; defaultLabel?: string }) {
  const label = (m: ModelChoice) => (m.value === '' && defaultLabel ? defaultLabel : m.description ? `${m.name} · ${m.description}` : m.name);
  const known = list.some((m) => m.value === value);
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      {list.filter((m) => !m.more).map((m) => <option key={m.value} value={m.value}>{label(m)}</option>)}
      {list.some((m) => m.more) && <optgroup label="More models">{list.filter((m) => m.more).map((m) => <option key={m.value} value={m.value}>{label(m)}</option>)}</optgroup>}
      {!known && value && <option value={value}>{value}</option>}
    </select>
  );
}

/** The tools' model lists, loaded once. */
export function useModels(): Record<Provider, ModelChoice[]> {
  const [models, setModels] = useState<Record<Provider, ModelChoice[]>>({ 'claude-code': [{ value: '', name: 'Default', description: '', more: false }], codex: [{ value: '', name: 'Default', description: '', more: false }], opencode: [{ value: '', name: "OpenCode's default", description: '', more: false }] });
  useEffect(() => {
    const load = () => { swarm.listModels().then(setModels).catch(() => undefined); };
    load();
    return swarm.onSignIn((e) => { if (e.done) load(); }); // a new sign-in can bring other models
  }, []);
  return models;
}

/** A model's name as its tool calls it ("sonnet" → "Sonnet 5.5"). */
export const modelName = (list: ModelChoice[], value?: string) => (value ? list.find((m) => m.value === value)?.name ?? value : '');
const toolName = (p: Provider) => TOOLS.find((t) => t.v === p)!.label;
const message = (e: unknown) => String((e as Error).message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

interface Draft {
  name: string; tool: Provider; model: string; chatModel: string; roles: string[]; personality: string; account: number | null;
  backup: Provider | null; returnToMain: 'ticket-end' | 'asap';
}
const EMPTY: Draft = { name: '', tool: 'claude-code', model: '', chatModel: '', roles: ['dev'], personality: '', account: null, backup: null, returnToMain: 'ticket-end' };
const draftOf = (c: Character, accounts: AccountRow[]): Draft => ({
  name: c.name, tool: c.tool, model: c.model ?? '', chatModel: c.chatModel ?? '', roles: c.roles, personality: c.personality,
  backup: c.backup ?? null, returnToMain: c.returnToMain ?? 'ticket-end',
  account: accounts.find((a) => String(a.id) === c.account || a.label === c.account)?.id ?? null,
});

function CharacterForm({ original, copyOf, initial, accounts, onSaved, onDeleted, onDuplicate }: {
  original: Character | null; copyOf?: string; initial: Draft; accounts: AccountRow[]; onSaved: (name: string) => void; onDeleted: () => void; onDuplicate?: () => void;
}) {
  const models = useModels();
  const [d, setD] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  // Functional update: quick successive changes each build on the latest form state.
  const set = (patch: Partial<Draft> | ((d: Draft) => Partial<Draft>)) => { setD((prev) => ({ ...prev, ...(typeof patch === 'function' ? patch(prev) : patch) })); setSaved(false); };
  const save = async () => {
    try {
      await swarm.saveCharacter({ name: d.name, tool: d.tool, model: d.model || undefined, chatModel: d.chatModel || undefined, roles: d.roles,
        personality: copyOf ? personalityFor(d.personality, copyOf, d.name.trim()) : d.personality,
        account: d.account, backup: d.backup, returnToMain: d.returnToMain }, original?.name);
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
        <span className="note">{original
          ? 'Names are permanent: sessions, tickets and memory use them. To use another name, duplicate this character (the copy starts without its history).'
          : `${copyOf ? `Copy of ${copyOf}: same settings and personality, new name, no history. ${copyOf} in the personality becomes the new name. ` : ''}Pick the name carefully: it's permanent, because sessions, tickets and memory use it.`}</span>
      </label>
      <fieldset>
        <legend>Roles</legend>
        {ROLES.map((r) => (
          <label key={r} className="check">
            <input type="checkbox" checked={d.roles.includes(r)}
              onChange={(e) => { const on = e.target.checked; set((prev) => ({ roles: on ? [...prev.roles, r] : prev.roles.filter((x) => x !== r) })); }} />
            <span>{r}</span><span className="note">{ROLE_HELP[r]}</span>
          </label>
        ))}
      </fieldset>
      <div className="settings-row">
        <label>Main tool
          <select value={d.tool} onChange={(e) => { const tool = e.target.value as Provider; set((prev) => ({ tool, model: '', chatModel: '', account: null, backup: prev.backup === tool ? null : prev.backup })); }}>
            {TOOLS.map((t) => <option key={t.v} value={t.v}>{t.label}</option>)}
          </select>
        </label>
        <label>Model
          <ModelSelect value={d.model} list={models[d.tool]} onChange={(model) => set({ model })} />
        </label>
      </div>
      <div className="settings-row">
        <label>Chat model
          <ModelSelect value={d.chatModel} list={models[d.tool]} onChange={(chatModel) => set({ chatModel })}
            defaultLabel={d.tool === 'claude-code' ? `Default for chats (${modelName(models['claude-code'], 'haiku') || 'Haiku'}, cheaper)` : undefined} />
          <span className="note">For talking with them on their page; their work uses the model above.</span>
        </label>
      </div>
      <div className="settings-row">
        <label>Account
          <select value={d.account ?? ''} onChange={(e) => set({ account: e.target.value ? Number(e.target.value) : null })}>
            <option value="">Any (most room)</option>
            {accounts.filter((a) => a.provider === d.tool).map((a) => <option key={a.id} value={a.id}>{a.label}{a.email ? ` · ${a.email}` : ''}</option>)}
          </select>
        </label>
        <label>When every {toolName(d.tool)} account is full
          <select value={d.backup ?? ''} onChange={(e) => set({ backup: (e.target.value || null) as Provider | null })}>
            <option value="">Wait</option>
            {TOOLS.filter((t) => t.v !== d.tool).map((t) => <option key={t.v} value={t.v}>Continue on {t.label}</option>)}
          </select>
        </label>
      </div>
      {d.backup && (
        <label>When {toolName(d.tool)} has room again
          <select value={d.returnToMain} onChange={(e) => set({ returnToMain: e.target.value as Draft['returnToMain'] })}>
            <option value="ticket-end">Stay on {toolName(d.backup)} until the ticket is done</option>
            <option value="asap">Move back at the next step</option>
          </select>
          <span className="note">Moving between tools starts from a short summary of the work so far, not the whole conversation.</span>
        </label>
      )}
      <label>Personality
        <textarea rows={5} value={d.personality} onChange={(e) => set({ personality: e.target.value })}
          placeholder="How they work and talk, in a few lines. e.g. Sara is a strict reviewer who asks for tests." />
      </label>
      {error && <div className="error-row" role="alert">{error}</div>}
      <div className="settings-actions">
        <button type="submit" className="primary">{original ? 'Save' : 'Create character'}</button>
        {original && onDuplicate && <button type="button" onClick={onDuplicate}>Duplicate</button>}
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
  const models = useModels();
  const [selected, setSelected] = useState<string | 'new' | null>(characters[0]?.name ?? 'new');
  const [copyOf, setCopyOf] = useState<Character | null>(null); // "+ New character" filled from this one
  const current = characters.find((c) => c.name === selected) ?? null;
  const pick = (s: string | 'new') => { setSelected(s); setCopyOf(null); };
  return (
    <div className="settings-split">
      <div className="settings-list">
        {characters.map((c) => (
          <button key={c.name} className={`settings-item ${c.name === selected ? 'on' : ''}`} onClick={() => pick(c.name)}>
            <Avatar name={c.name} />
            <span className="title">{c.name}</span>
            <span className="note">{c.roles.join(', ')} · {toolName(c.tool)}{c.model ? ` ${modelName(models[c.tool], c.model)}` : ''}{c.backup ? ` → ${toolName(c.backup)}` : ''}</span>
          </button>
        ))}
        <button className={`settings-item new ${selected === 'new' ? 'on' : ''}`} onClick={() => pick('new')}>+ New character</button>
        {errors.map((e) => <div key={e.file} className="char-error">{e.file.split('/').pop()}: {e.message}</div>)}
        <button className="linkish" onClick={() => swarm.openCharactersFolder()}>Open the characters folder</button>
      </div>
      <div className="settings-detail">
        <CharacterForm key={`${selected ?? 'none'}:${copyOf?.name ?? ''}`} original={current} copyOf={copyOf?.name}
          initial={current ? draftOf(current, accounts) : copyOf ? { ...draftOf(copyOf, accounts), name: '' } : EMPTY} accounts={accounts}
          onSaved={async (name) => { await onChanged(); pick(name); }} onDeleted={async () => { await onChanged(); pick('new'); }}
          onDuplicate={current ? () => { setSelected('new'); setCopyOf(current); } : undefined} />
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

type SignInState = { waiting?: boolean; url?: string; error?: string };

/** A sign-in in progress on an account: the browser is open; a link in case it isn't; a code if the page shows one. */
function SignInPanel({ a, s }: { a: AccountRow; s: SignInState }) {
  const [code, setCode] = useState('');
  // OpenCode's device sign-in: the code the page should show, to compare before approving.
  const code0 = s.url ? new URL(s.url).searchParams.get('user_code') : null;
  if (s.error) return <div className="callout small bad" role="alert">Sign-in didn't finish: {s.error}</div>;
  if (!s.waiting) return null;
  return (
    <div className="signin-panel" role="status">
      <span>Waiting for you in your browser…{a.provider === 'codex' ? ' Sign in with your ChatGPT account.' : a.provider === 'opencode' ? ' Approve the sign-in on opencode.ai, in the workspace agents should use.' : ' Approve the sign-in on claude.ai.'}</span>
      {code0 && <span>Check that opencode.ai shows the code <b>{code0}</b>.</span>}
      {s.url && <button className="linkish" onClick={() => swarm.openExternal(s.url!)}>Open the sign-in page</button>}
      {a.provider !== 'opencode' && <form className="signin-code" onSubmit={(e) => { e.preventDefault(); if (code.trim()) { void swarm.signInCode(a.id, code); setCode(''); } }}>
        <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="Code from the page, only if it shows one" aria-label="Sign-in code" />
        <button type="submit" disabled={!code.trim()}>Send code</button>
      </form>}
      <button className="linkish" onClick={() => swarm.cancelSignIn(a.id)}>Cancel</button>
    </div>
  );
}

function AccountRowView({ a, onError, signIn: s }: { a: AccountRow; onError: (m: string) => void; signIn?: SignInState }) {
  const resets = a.usage?.resetsAt ? `resets ${new Date(a.usage.resetsAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` : '';
  const who = [a.configDir == null && a.provider !== 'opencode' ? 'Terminal login (follows whatever your terminal is signed in to)' : '', a.email ?? (a.configDir != null ? 'Not signed in yet' : a.provider === 'opencode' ? 'Free models only (not signed in)' : ''), a.plan ?? ''].filter(Boolean).join(' · ');
  const signIn = async () => { try { await swarm.signIn(a.id); } catch (e) { onError(message(e)); } };
  return (
    <div className={`account-row ${a.enabled ? '' : 'off'}`}>
      <div className="account-head">
        <span className="title">{a.label}</span>
        <span className="note">{who}</span>
        {(a.provider === 'opencode' || a.configDir != null) && !a.email && !s?.waiting && <button className="primary" onClick={signIn}>Sign in</button>}
        <label className="check toggle"><input type="checkbox" checked={a.enabled} onChange={(e) => swarm.updateAccount(a.id, { enabled: e.target.checked })} /> On</label>
      </div>
      {a.notice && <div className="callout small bad" role="alert">{a.notice}</div>}
      {s && <SignInPanel a={a} s={s} />}
      {a.provider === 'opencode' || a.apiKey ? <p className="note">{a.apiKey ? 'Billed per use with your API key: no usage limits to watch.' : 'OpenCode reports what each turn costs, not usage limits: no cap.'}</p> : (
        <>
          <Bar label="5-hour" pct={a.usage?.fiveHour ?? null} cap={a.cap} />
          <Bar label={a.provider === 'codex' ? 'Longer' : 'Weekly'} pct={a.usage?.weekly ?? null} cap={a.cap} />
        </>
      )}
      {a.provider !== 'opencode' && <div className="account-foot">
        <label>Cap <input type="number" min={10} max={100} step={5} defaultValue={a.cap} key={a.cap}
          onBlur={(e) => { const n = Number(e.target.value); if (n && n !== a.cap) void swarm.updateAccount(a.id, { cap: n }); }} /> %</label>
        <span className="note">{resets}</span>
        {a.configDir != null && <button className="danger-link" onClick={() => swarm.removeAccount(a.id).catch((e) => onError(message(e)))}>Remove</button>}
      </div>}
    </div>
  );
}

function AccountsTab({ accounts, onLogin }: { accounts: AccountRow[]; onLogin: (tab: { accountId: number; ptyId: string; title: string }) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [signIns, setSignIns] = useState<Record<number, SignInState>>({});
  const [sso, setSso] = useState(false);
  const [keyOpen, setKeyOpen] = useState(false);
  const [key, setKey] = useState('');
  useEffect(() => swarm.onSignIn((e) => setSignIns((m) => {
    const next = { ...m };
    if (e.done) delete next[e.accountId];
    else next[e.accountId] = { ...m[e.accountId], ...(e.waiting ? { waiting: true, error: undefined, url: undefined } : {}), ...(e.url ? { url: e.url } : {}), ...(e.error ? { error: e.error, waiting: false } : {}) };
    return next;
  })), []);
  const add = async (p: Provider, terminal = false) => {
    try {
      const r = await swarm.addAccount(p, p === 'claude-code' && sso ? { sso: true } : terminal ? { terminal: true } : {});
      if (r.ptyId) onLogin({ accountId: r.account.id, ptyId: r.ptyId, title: r.title ?? '' }); // OpenCode: its terminal sign-in
    } catch (e) { setError(message(e)); }
  };
  const saveKey = async () => {
    try { await swarm.addApiKey(key); setKey(''); setKeyOpen(false); setError(null); } catch (e) { setError(message(e)); }
  };
  return (
    <div className="accounts">
      <p className="note">Each account has its own login inside Crewroom: signing in or out in your terminal never changes what agents use. Agents start on the account with the most room. At an account's cap they move to another account of the same tool and keep their conversation; a character with a backup tool continues there when every account of its main tool is full.</p>
      {TOOLS.map((t) => (
        <section key={t.v} className="accounts-tool">
          <h2 className="memory-h2">{t.label}</h2>
          {accounts.filter((a) => a.provider === t.v).map((a) => <AccountRowView key={a.id} a={a} onError={setError} signIn={signIns[a.id]} />)}
          {!accounts.some((a) => a.provider === t.v) && <p className="note">No {t.label} account yet.</p>}
          {t.v === 'opencode' ? (
            <div className="settings-actions">
              {!accounts.some((a) => a.provider === 'opencode') && <button className="primary" onClick={() => add('opencode')}>Sign in OpenCode for agents</button>}
              <button onClick={() => add('opencode', true)}>Use another provider…</button>
              <span className="note">Sign in opens your OpenCode Console in the browser: agents then get your account's models. Another provider (your own API key) uses OpenCode's sign-in in a terminal tab. Agents use their own OpenCode, separate from yours, and only reach model providers and package registries, never GitHub.</span>
            </div>
          ) : (
            <>
              <div className="settings-actions">
                <button className="primary" onClick={() => add(t.v)}>Add {t.label} account</button>
                {t.v === 'claude-code' && <button onClick={() => setKeyOpen((o) => !o)}>Add API key</button>}
                {t.v === 'claude-code' && <label className="check"><input type="checkbox" checked={sso} onChange={(e) => setSso(e.target.checked)} /> Team SSO</label>}
                <span className="note">{t.v === 'codex' ? 'Opens the ChatGPT sign-in in your browser.' : 'Opens the claude.ai sign-in in your browser: approve it and the account is ready.'}</span>
              </div>
              {t.v === 'claude-code' && keyOpen && (
                <form className="settings-actions" onSubmit={(e) => { e.preventDefault(); void saveKey(); }}>
                  <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="sk-ant-… from console.anthropic.com" aria-label="Anthropic API key" autoFocus />
                  <button type="submit" className="primary" disabled={!key.trim()}>Save key</button>
                  <span className="note">Billed per use on your Anthropic Console account. Checked with Anthropic, then kept encrypted in your keychain.</span>
                </form>
              )}
            </>
          )}
        </section>
      ))}
      {error && <div className="error-row" role="alert">{error}</div>}
      <div className="settings-actions"><button onClick={() => swarm.refreshAccounts()}>Check usage now</button></div>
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
