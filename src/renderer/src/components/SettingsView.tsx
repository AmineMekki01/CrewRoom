import { KINDS } from './RepoPickDialog';
import { hostName, repoUrl } from '../../../shared/repos';
import { usdText } from '../../../shared/spend';
import { Fragment, useEffect, useState } from 'react';
import type { Account, Character, Decision, ModelChoice, NativeCheck, NativeFix, PermissionRule, Project, Provider, RepoKind, Repo, RepoSettings, Safety, Testing, Usage } from '../../../shared/types';
import type { ThemeChoice } from '../theme';
import { personalityFor } from '../../../shared/characterCopy';
import { swarm } from '../api';
import { PlaybookView } from './PlaybookView';
import { NOTIFY_GROUPS } from '../../../shared/notify';

export type AccountRow = Account & { usage: Usage | null; notice?: string | null };

const ROLES = ['lead', 'dev', 'reviewer', 'qa', 'designer', 'chief'] as const;
const ROLE_HELP: Record<(typeof ROLES)[number], string> = {
  lead: 'plans tickets', dev: 'builds tickets', reviewer: 'reviews pull requests', qa: 'tests in the browser', designer: 'briefs and checks what users see',
  chief: 'answers about every project (one character)',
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
/** A date in a few words: Dec 10, 8:42 PM. */
const when = (at: number) => new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const message = (e: unknown) => String((e as Error).message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

interface Draft {
  name: string; tool: Provider; model: string; chatModel: string; roles: string[]; personality: string; account: number | null;
  backup: Provider | null; returnToMain: 'ticket-end' | 'asap';
}
export const draftOf = (c: Character, accounts: AccountRow[]): Draft => ({
  name: c.name, tool: c.tool, model: c.model ?? '', chatModel: c.chatModel ?? '', roles: c.roles, personality: c.personality,
  backup: c.backup ?? null, returnToMain: c.returnToMain ?? 'ticket-end',
  account: accounts.find((a) => String(a.id) === c.account || a.label === c.account)?.id ?? null,
});

export function CharacterForm({ original, copyOf, initial, accounts, onSaved, onDeleted, onDuplicate }: {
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
      {a.apiKey && a.provider === 'codex' ? (
        <div className="account-foot">
          <span className="note">Billed per use with your API key. Codex doesn't report what it costs, so there is no daily $ limit for it.</span>
          {a.configDir != null && <button className="danger-link" onClick={() => swarm.removeAccount(a.id).catch((e) => onError(message(e)))}>Remove</button>}
        </div>
      ) : a.apiKey ? (
        <div className="account-foot">
          <span className="note">Billed per use. Today: {usdText(a.spentToday ?? 0)}{a.dailyUsd != null ? ` of ${usdText(a.dailyUsd)}` : ''}</span>
          <label>Daily limit $ <input type="number" min={0} step="any" placeholder="none" defaultValue={a.dailyUsd ?? ''} key={a.dailyUsd ?? 'none'} aria-label="Daily limit in dollars"
            onBlur={(e) => { const v = e.target.value.trim(); const n = v === '' ? null : Number(v); if (n !== (a.dailyUsd ?? null)) void swarm.updateAccount(a.id, { dailyUsd: n }); }} /></label>
          <span className="note">At the limit, no new work starts on this account until tomorrow; running work finishes its turn.</span>
          {a.configDir != null && <button className="danger-link" onClick={() => swarm.removeAccount(a.id).catch((e) => onError(message(e)))}>Remove</button>}
        </div>
      ) : a.provider === 'opencode' ? <p className="note">OpenCode reports what each turn costs, not usage limits: no cap.</p> : (
        <>
          <Bar label="5-hour" pct={a.usage?.fiveHour ?? null} cap={a.cap} />
          <Bar label={a.provider === 'codex' ? 'Longer' : 'Weekly'} pct={a.usage?.weekly ?? null} cap={a.cap} />
        </>
      )}
      {a.provider !== 'opencode' && !a.apiKey && <div className="account-foot">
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

/** Settings like any desktop app: General (appearance), Projects (each project's own settings), Accounts. */
export type SettingsSection = 'general' | 'projects' | 'accounts';
export function SettingsView({ section, onSection, projectId, onProject, onLogin, themeChoice, onTheme, projects, onAddProject, onRemoveProject, onSetMax, maxAgents, onMaxAgents }: {
  /** The project the Projects section shows: one page per project. */
  projectId: number | null; onProject: (id: number) => void;
  /** "Agents at once, all projects". */
  maxAgents: number; onMaxAgents: (n: number) => void;
  section: SettingsSection; onSection: (s: SettingsSection) => void; onLogin: (tab: { accountId: number; ptyId: string; title: string }) => void;
  themeChoice: ThemeChoice; onTheme: (c: ThemeChoice) => void;
  projects: Project[]; onAddProject: () => void; onRemoveProject: (id: number) => void; onSetMax: (id: number, n: number) => void;
}) {
  const [accounts, setAccounts] = useState<AccountRow[]>([]);
  useEffect(() => {
    const load = () => swarm.listAccounts().then(setAccounts);
    load();
    return swarm.onAccounts(load);
  }, []);
  const shown = projects.find((p) => p.id === projectId) ?? projects[0];
  const item = (on: boolean, label: string, go: () => void, cls = '') => (
    <button key={label} className={`nav-item ${cls} ${on ? 'on' : ''}`} aria-current={on ? 'page' : undefined} onClick={go}>{label}</button>
  );
  return (
    <div className="settings-page">
      <nav className="settings-nav" aria-label="Settings">
        <h1>Settings</h1>
        {item(section === 'general', 'General', () => onSection('general'))}
        {item(section === 'accounts', 'Accounts', () => onSection('accounts'))}
        <div className="settings-nav-head">Projects</div>
        {projects.map((p) => item(section === 'projects' && p.id === shown?.id, p.name, () => { onProject(p.id); onSection('projects'); }, 'sub'))}
        {item(false, 'Add a project', onAddProject, 'sub add')}
      </nav>
      <div className="settings-body">
        {section === 'general' && (
          <>
            <h2>General</h2>
            <div className="group-card">
              <div className="setting-row">
                <div className="grow"><b>Appearance</b><div className="note">System follows your Mac's light or dark setting.</div></div>
                <div className="segmented" role="group" aria-label="Appearance">
                  {(['light', 'night', 'system'] as ThemeChoice[]).map((c) => (
                    <button key={c} className={themeChoice === c ? 'on' : ''} aria-pressed={themeChoice === c} onClick={() => onTheme(c)}>{c === 'night' ? 'Dark' : c[0].toUpperCase() + c.slice(1)}</button>
                  ))}
                </div>
              </div>
              <div className="setting-row">
                <div className="grow"><b>Up to {maxAgents} agents at once, in all projects</b><div className="note">The most tickets worked on at the same time across every project. Each project also has its own limit, under Projects. A ticket held back by this says so on its board.</div></div>
                <span className="stepper" role="group" aria-label="Agents at once, all projects">
                  <button onClick={() => onMaxAgents(maxAgents - 1)} disabled={maxAgents <= 1} aria-label="Fewer">−</button>
                  <b>{maxAgents}</b>
                  <button onClick={() => onMaxAgents(maxAgents + 1)} disabled={maxAgents >= 24} aria-label="More">+</button>
                </span>
              </div>
              <ResumeSetting />
              <div className="setting-row">
                <div className="grow"><b>Characters</b><div className="note">Who's on the crew, their tools, models and personalities: on the Crew page.</div></div>
                <button onClick={() => swarm.openCharactersFolder()}>Open the characters folder</button>
              </div>
            </div>
            <h2>Notifications</h2>
            <Notifications />
          </>
        )}
        {section === 'projects' && (
          <>
            {!shown && <div className="page-head"><h2>Projects</h2><span className="grow" /><button className="primary" onClick={onAddProject}>Add a project</button></div>}
            {!shown && <p className="note">No project yet.</p>}
            {shown && [shown].map((p) => (
              <Fragment key={p.id}>
                <div className="project-head">
                  <h2>{p.name}</h2>
                  <span className="note">{p.path.replace(/^\/Users\/[^/]+/, '~')}</span>
                </div>
                <ReposSetting project={p} />
                <section className="settings-section">
                  <h3>Work</h3>
                  <div className="group-card">
                <div className="setting-row">
                  <div className="grow"><b>Up to {p.maxConcurrent} at once</b><div className="note">The most tickets worked on at the same time. The lead plans what can run in parallel; tickets that change the same files wait for each other, and none start while every account they could use is full.</div></div>
                  <span className="stepper">
                    <button onClick={() => onSetMax(p.id, p.maxConcurrent - 1)} disabled={p.maxConcurrent <= 1} aria-label="Fewer">−</button>
                    <b>{p.maxConcurrent}</b>
                    <button onClick={() => onSetMax(p.id, p.maxConcurrent + 1)} disabled={p.maxConcurrent >= 8} aria-label="More">+</button>
                  </span>
                </div>
                <TestingSetting project={p} />
                  </div>
                </section>
                <section className="settings-section">
                  <h3>What agents can reach</h3>
                  <div className="group-card"><SafetySetting project={p} /></div>
                </section>
                <div className="group-card"><PlaybookView projectId={p.id} repos={p.repos} /></div>
                <section className="settings-section">
                  <div className="group-card">
                    <div className="setting-row">
                      <div className="grow"><b>Remove {p.name}</b><div className="note">Deletes its sessions and history from Crewroom. Your files and repos are not touched.</div></div>
                      <button className="danger-button" onClick={() => onRemoveProject(p.id)}>Remove project</button>
                    </div>
                  </div>
                </section>
              </Fragment>
            ))}
          </>
        )}
        {section === 'accounts' && (<><h2>Accounts</h2><AccountsTab accounts={accounts} onLogin={onLogin} /></>)}
      </div>
    </div>
  );
}

const SAFETY: { id: Safety; label: string; hint: string }[] = [
  { id: 'careful', label: 'Careful', hint: 'Agents reach package registries only and ask before any other website. Every new package is listed on Ready to merge.' },
  { id: 'balanced', label: 'Balanced', hint: 'Package registries and known dev sites (Expo, Playwright) are fine; other websites ask. Odd packages are flagged on Ready to merge.' },
  { id: 'handsoff', label: 'Hands-off', hint: 'Devs and QA may reach any website, and packages are only listed on the ticket. Your secrets (listed under What agents can do) stay off limits.' },
];

/** How much agents ask, what they can and can't do, the user's rules and the last decisions (spec: contain, don't ask). */
function SafetySetting({ project }: { project: Project }) {
  const [rules, setRules] = useState<PermissionRule[]>([]);
  const [decisions, setDecisions] = useState<Decision[]>([]);
  const [error, setError] = useState<string | null>(null);
  const load = () => Promise.all([swarm.listRules(project.id), swarm.recentDecisions(project.id)]).then(([r, d]) => { setRules(r); setDecisions(d); }).catch((e) => setError(message(e)));
  useEffect(() => { void load(); }, [project.id]);
  const level = SAFETY.find((s) => s.id === project.safety) ?? SAFETY[1];
  return (
    <div className="setting-row safety">
      <div className="grow">
        <b>How much should they ask?</b>
        <div className="note">{level.hint}</div>
        <div className="segmented" role="group" aria-label="How much should agents ask?">
          {SAFETY.map((s) => (
            <button key={s.id} className={project.safety === s.id ? 'on' : ''} aria-pressed={project.safety === s.id} title={s.hint}
              onClick={() => swarm.setSafety(project.id, s.id).then(() => setError(null), (e) => setError(message(e)))}>{s.label}</button>
          ))}
        </div>
        {error && <div className="callout small bad" role="alert">{error}</div>}
        <details className="safety-details">
          <summary>What agents can do</summary>
          <div className="can-grid">
            <div>
              <div className="can-head">They can</div>
              <ul className="can-list yes">
                <li>Read the project, and change it only in their own copy of the branch</li>
                <li>Run its tests and the app, and see their own ticket's screenshots</li>
                <li>Reach {project.safety === 'careful' ? 'package registries (npm, PyPI…)' : project.safety === 'handsoff' ? 'any website' : 'package registries and known dev sites (Expo, Playwright)'}{project.safety === 'handsoff' ? '' : ', plus your rules. Anything else asks you'}</li>
              </ul>
            </div>
            <div>
              <div className="can-head">They never</div>
              <ul className="can-list no">
                <li>Read your secrets: .env files (not .env.example), ~/.ssh, ~/.aws, cloud and package tokens, the logins of Crewroom, Claude, Codex and OpenCode, browser data and shell history</li>
                <li>Write or delete outside their folders, push, merge or change git settings</li>
              </ul>
            </div>
          </div>
          <p className="note can-foot">Crewroom checks every hand-in for keys, tokens and .env files before it pushes, and checks new npm packages. Claude characters are held to all this by macOS's sandbox. Codex and OpenCode ones can only write in their own folder, but can still read files like ~/.ssh or .env: keep them on projects without secrets, or move them to Claude.</p>
        </details>
        <details className="safety-details">
          <summary>Your rules ({rules.length})</summary>
          {rules.length ? (
            <ul className="log-rows">
              {rules.map((r) => (
                <li key={r.id}>
                  <span>{r.kind === 'host' ? <>Reach <code>{r.value}</code></> : <>Read files in <code>{r.value.replace(/^\/Users\/[^/]+/, '~')}</code></>}</span>
                  <span className="note">added {when(r.createdAt)}</span>
                  <button className="repo-remove" onClick={() => swarm.removeRule(r.id).then(load, (e) => setError(message(e)))}>Remove</button>
                </li>
              ))}
            </ul>
          ) : <p className="note">None yet. Answer “Always allow” on a permission card to add one.</p>}
        </details>
        <details className="safety-details" onToggle={(e) => { if ((e.target as HTMLDetailsElement).open) void load(); }}>
          <summary>Recent decisions</summary>
          {decisions.length ? (
            <ul className="log-rows">
              {decisions.map((d, i) => {
                const host = /^reach (\S+)$/.exec(d.what)?.[1];
                return (
                  <li key={i}>
                    <span><b>{d.character}</b> {host ? <>reach <code>{host}</code></> : d.what}</span>
                    <span className={`pill ${d.decision.startsWith('allow') ? 'ok' : 'bad'}`}>{d.decision[0].toUpperCase() + d.decision.slice(1)}</span>
                    <span className="note">{when(d.at)}</span>
                  </li>
                );
              })}
            </ul>
          ) : <p className="note">Nothing asked yet.</p>}
        </details>
      </div>
    </div>
  );
}

const TESTING: { id: Testing; label: string; hint: string }[] = [
  { id: 'web', label: 'Web only', hint: 'The web build at phone size. Fast, works everywhere.' },
  { id: 'ios', label: 'Web + iPhone', hint: 'Also in the iPhone Simulator, for tickets the lead marks as needing a phone check. There the branch runs in Expo Go like any app on your Mac, outside the crew\'s sandbox.' },
  { id: 'android', label: 'Web + Android (soon)', hint: 'Android phone checks are coming next.' },
];

/** The git repos a project is made of: what each is, where it lives, and adding or removing one. */
function ReposSetting({ project }: { project: Project }) {
  const [error, setError] = useState<string | null>(null);
  const act = (fn: () => Promise<unknown>) => fn().then(() => setError(null), (e) => setError(message(e)));
  const tidy = (d: string) => d.replace(/^\/Users\/[^/]+/, '~');
  const [open, setOpen] = useState<number | null>(null);
  // Where a repo lives, said from the project's folder when it is inside it.
  const where = (r: Repo) => (r.path.startsWith(project.path + '/') ? `${r.path.slice(project.path.length + 1)}/` : tidy(r.path));
  return (
    <section className="settings-section">
      <div className="section-head">
        <h3>Repos</h3>
        <span className="note">The git folders this project is made of. Each ticket changes one of them and gets its PR there.</span>
        <span className="grow" />
        <button onClick={() => void act(() => swarm.addRepo(project.id))}>Add a repo</button>
      </div>
      <ul className="group-card repo-list">
        {project.repos.map((r) => (
          <li key={r.id} className="repo-item">
            <div className="repo-main">
              <input className="repo-name" defaultValue={r.name} key={r.name} size={Math.max(r.name.length, 4)} aria-label={`Name of ${r.name}`} title="Rename"
                onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                onBlur={(e) => { const v = e.target.value.trim(); if (v && v !== r.name) void act(() => swarm.updateRepo(r.id, { name: v })); else e.target.value = r.name; }} />
              <select className="repo-kind" value={r.kind} aria-label={`Kind of ${r.name}`} title={KINDS.find((k) => k.id === r.kind)!.hint} onChange={(e) => void act(() => swarm.updateRepo(r.id, { kind: e.target.value as RepoKind }))}>
                {KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
              </select>
              {r.mergingDeploys && <span className="tag warn" title="A merge here goes live: you are warned before merging">Merging deploys</span>}
              <span className="grow" />
              <button aria-expanded={open === r.id} onClick={() => setOpen(open === r.id ? null : r.id)}>{open === r.id ? 'Close setup' : 'Setup and checks'}</button>
              {project.repos.length > 1 && <button className="repo-remove" title={`Remove ${r.name} from this project`} onClick={() => void act(() => swarm.removeRepo(r.id))}>Remove</button>}
            </div>
            <div className="repo-meta note">
              <span>{where(r)}</span>
              <span>{r.defaultBranch ? `branch ${r.defaultBranch}` : 'git not set up yet'}</span>
              {r.githubRepo
                ? <button className="linkish" onClick={() => swarm.openExternal(repoUrl(r))}>{hostName(r)} · {r.githubRepo}</button>
                : <span>No GitHub or GitLab remote: merges stay on this Mac</span>}
            </div>
            {open === r.id && <RepoSetup key={r.id} repo={r} others={project.repos.filter((x) => x.id !== r.id)} onSave={(patch) => act(() => swarm.updateRepo(r.id, patch))} />}
          </li>
        ))}
      </ul>
      {error && <div className="error-row" role="alert">{error}</div>}
    </section>
  );
}

/** What a fresh copy of a repo needs and how its changes are checked. Only you set these: Crewroom runs them itself. */
function RepoSetup({ repo, others, onSave }: { repo: Repo; others: Repo[]; onSave: (patch: RepoSettings) => Promise<unknown> }) {
  const from = () => ({ copyFiles: repo.copyFiles.join('\n'), setupCommand: repo.setupCommand ?? '', checks: repo.checks.join('\n'), mergingDeploys: repo.mergingDeploys, runsWith: repo.runsWith, appEnv: repo.appEnv.join('\n') });
  const [d, setD] = useState(from);
  useEffect(() => setD(from()), [repo.copyFiles.join('\n'), repo.setupCommand, repo.checks.join('\n'), repo.mergingDeploys, repo.runsWith.join(','), repo.appEnv.join('\n')]);
  const now = from();
  const changed = d.copyFiles !== now.copyFiles || d.setupCommand !== now.setupCommand || d.checks !== now.checks || d.mergingDeploys !== now.mergingDeploys
    || d.appEnv !== now.appEnv || d.runsWith.join(',') !== now.runsWith.join(',');
  const example = others[0]?.name ?? 'api';
  return (
    <form className="repo-setup" onSubmit={(e) => { e.preventDefault(); void onSave({ copyFiles: d.copyFiles.split('\n'), setupCommand: d.setupCommand, checks: d.checks.split('\n'), mergingDeploys: d.mergingDeploys, runsWith: d.runsWith, appEnv: d.appEnv.split('\n') }); }}>
      <label className="field">Files to copy into each new worktree (one per line)
        <textarea rows={2} value={d.copyFiles} onChange={(e) => setD({ ...d, copyFiles: e.target.value })} placeholder=".env.local" />
        <span className="note">Ignored files git does not carry, copied from your checkout. Agents still can't read secrets files; the app can.</span>
      </label>
      <label className="field">Setup script
        <input value={d.setupCommand} onChange={(e) => setD({ ...d, setupCommand: e.target.value })} placeholder="npm ci" />
        <span className="note">One command Crewroom runs in each new worktree, and in the reviewer's and QA's copies. If it fails, the ticket is blocked with its output.</span>
      </label>
      <label className="field">Checks at hand-in (one command per line)
        <textarea rows={2} value={d.checks} onChange={(e) => setD({ ...d, checks: e.target.value })} placeholder={'pytest -q\nhelm template . > /dev/null'} />
        <span className="note">Empty: the package.json typecheck, build and test scripts. A failing check sends the work back before review.</span>
      </label>
      {others.length > 0 && (
        <div className="field">Runs with
          <div className="chips">
            {others.map((o) => (
              <button type="button" key={o.id} className={`chip ${d.runsWith.includes(o.id) ? 'on' : ''}`} aria-pressed={d.runsWith.includes(o.id)}
                onClick={() => setD({ ...d, runsWith: d.runsWith.includes(o.id) ? d.runsWith.filter((x) => x !== o.id) : [...d.runsWith, o.id] })}>{o.name}</button>
            ))}
          </div>
          <span className="note">Repos this one's app needs running. start_app and test runs start them too, from their main branch.</span>
        </div>
      )}
      {others.length > 0 && (
        <label className="field">Env for the app (one NAME=value per line)
          <textarea rows={2} value={d.appEnv} onChange={(e) => setD({ ...d, appEnv: e.target.value })} placeholder={`API_URL={${example}.url}`} />
          <span className="note">What the app is told when it starts. {`{${example}.url}`} and {`{${example}.port}`} become where that repo runs for the ticket.</span>
        </label>
      )}
      <label className="check">
        <input type="checkbox" checked={d.mergingDeploys} onChange={(e) => setD({ ...d, mergingDeploys: e.target.checked })} />
        <span>Merging deploys <span className="note">(a merge here goes live, like ArgoCD config: you are warned before merging)</span></span>
      </label>
      <div className="row-actions"><button type="submit" className="primary" disabled={!changed}>Save</button></div>
    </form>
  );
}

/** How QA tests a phone app, and what this Mac has for it (checked by Crewroom, no tokens). Hidden for other apps. */
function TestingSetting({ project }: { project: Project }) {
  const [check, setCheck] = useState<(NativeCheck & { mobile: boolean }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => swarm.nativeCheck(project.id).then((c) => { setCheck(c); setError(null); }).catch((e) => setError(message(e)));
  useEffect(() => { void load(); }, [project.id]);
  if (!check?.mobile) return null;
  const ready = (t: Testing) => t === 'web' || (t === 'ios' && check.ios.ready);
  const fix = (f: NativeFix) => (
    <li key={f.what}>
      <b>✗ {f.what}</b> <span className="note">{f.how}</span>
      {f.command && <div className="fix-command"><code>{f.command}</code><button onClick={() => void navigator.clipboard.writeText(f.command!)}>Copy</button></div>}
      {f.link && <button className="linkish" onClick={() => swarm.openExternal(f.link!)}>Open in the App Store</button>}
    </li>
  );
  const testing = project.repos.find((r) => r.testing !== 'web')?.testing ?? 'web';
  return (
    <div className="setting-row testing">
      <div className="grow">
        <b>How QA tests the app</b>
        <div className="note">{TESTING.find((t) => t.id === testing)!.hint}</div>
        <div className="segmented" role="group" aria-label="How QA tests the app">
          {TESTING.map((t) => (
            <button key={t.id} className={testing === t.id ? 'on' : ''} aria-pressed={testing === t.id} disabled={!ready(t.id) && testing !== t.id}
              title={ready(t.id) ? t.hint : 'Install what is missing below first'}
              onClick={() => swarm.setTesting(project.id, t.id).then(() => setError(null), (e) => setError(message(e)))}>{t.label}</button>
          ))}
        </div>
        {error && <div className="callout small bad" role="alert">{error}</div>}
        <ul className="native-check" aria-label="What this Mac has">
          <li><b>{check.ios.ready ? '✓' : '·'} iPhone</b> <span className="note">{check.ios.ready ? `${check.ios.simulator!.name} simulator with Xcode, and Maestro` : 'Needs:'}</span></li>
          {check.ios.missing.map(fix)}
          <li><b>{check.android.ready ? '✓' : '·'} Android</b> <span className="note">{check.android.ready ? `device ${check.android.device}, and Maestro` : 'Needs:'}</span></li>
          {check.android.missing.filter((f) => f.what !== 'Maestro' || check.ios.ready).map(fix)}
        </ul>
        <button className="linkish" onClick={() => void load()}>Check again</button>
      </div>
    </div>
  );
}

/** Whether agents working when Crewroom closed (quit, crash, the Mac off) pick their work back up when it opens. */
function ResumeSetting() {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => { swarm.resumeOnOpen().then(setOn).catch(() => setOn(true)); }, []);
  if (on == null) return null;
  return (
    <div className="setting-row">
      <div className="grow"><b>Pick work back up when Crewroom opens</b><div className="note">Agents that were working when Crewroom closed (you quit, it crashed, the Mac was turned off) continue where they left off. The Inbox lists them, with Pause all.</div></div>
      <label className="check toggle"><input type="checkbox" checked={on} onChange={(e) => { setOn(e.target.checked); void swarm.setResumeOnOpen(e.target.checked); }} /> On</label>
    </div>
  );
}

/** Which Inbox events show a Mac notification. Everything still lands in the Inbox. */
function Notifications() {
  const [prefs, setPrefs] = useState<Record<string, boolean> | null>(null);
  const [blocked, setBlocked] = useState(false);
  useEffect(() => { swarm.notifyGet().then(setPrefs).catch(() => setPrefs({})); swarm.notifyBlocked().then(setBlocked).catch(() => undefined); }, []);
  if (!prefs) return null;
  const toggle = (id: string, on: boolean) => { const next = { ...prefs, [id]: on }; setPrefs(next); void swarm.notifySet(next); };
  return (
    <div className="group-card">
      {blocked && (
        <div className="setting-row notify-blocked" role="alert">
          <div className="grow"><b>macOS is blocking Crewroom's notifications</b><div className="note">In System Settings › Notifications, turn on Allow notifications for Crewroom (it's listed as “Electron” while it runs from npm run dev).</div></div>
          <button onClick={() => void swarm.openNotificationSettings()}>Open System Settings</button>
        </div>
      )}
      {NOTIFY_GROUPS.map((g) => {
        const on = prefs[g.id] ?? g.on;
        return (
          <label key={g.id} className="setting-row">
            <div className="grow"><b>{g.label}</b><div className="note">{g.hint}</div></div>
            <input type="checkbox" className="switch-input" role="switch" aria-checked={on} checked={on} onChange={(e) => toggle(g.id, e.target.checked)} />
          </label>
        );
      })}
      <div className="setting-row"><span className="note">Everything still shows in the Inbox; this is only about Mac notifications. What the crew learned never notifies.</span></div>
    </div>
  );
}
