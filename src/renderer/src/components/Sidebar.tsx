import type { Character, CharacterError } from '../../../shared/types';
import type { CrewStatus } from '../../../shared/crew';
import type { AccountRow } from './SettingsView';
import type { View } from '../App';
import { Avatar } from './Avatar';
import { Icon } from './Icon';

export type Place = 'board' | 'crew' | 'meetings' | 'memory' | 'activity';

/** Which place in the nav a view belongs to. */
const placeOf = (v: View): Place | null =>
  v === 'board' || v === 'plan' || v === 'proposal' ? 'board'
    : v === 'crew' || v === 'character' ? 'crew'
      : v === 'meetings' || v === 'meeting' || v === 'new-meeting' ? 'meetings'
        : v === 'memory' ? 'memory'
          : v === 'activity' || v === 'session' || v === 'new-session' ? 'activity' : null;

const PLACES: { id: Place; label: string }[] = [
  { id: 'board', label: 'Board' }, { id: 'crew', label: 'Crew' }, { id: 'meetings', label: 'Meetings' }, { id: 'memory', label: 'Memory' }, { id: 'activity', label: 'Activity' },
];

/** The left nav: the five places, the crew and what each is doing, the accounts' room, and the terminal. */
export function Sidebar(p: {
  view: View; onPlace: (p: Place) => void; hasProject: boolean;
  /** Where you are: the project's name and folder, or Home. */
  title: string; subtitle: string; onProjectSettings: () => void;
  openTickets: number; running: number;
  characters: Character[]; characterErrors: CharacterError[]; status: Record<string, CrewStatus>; characterName: string | null; onCharacter: (name: string) => void;
  accounts: AccountRow[]; onAccounts: () => void;
  /** The chief (spec 2026-12-02), above the projects' places; works with no project open. */
  chiefOn: boolean; onChief: () => void;
  terminalOpen: boolean; terminalLocked: boolean; onTerminal: () => void;
  /** Narrow windows: the nav slides over the page, and closes once you pick something. */
  open: boolean; onNavigate: () => void;
}) {
  const here = placeOf(p.view);
  const chief = p.characters.find((c) => c.roles.includes('chief'));
  return (
    <nav id="main-nav" className={`sidebar ${p.open ? 'open' : ''}`} aria-label="Main" onClick={(e) => { if ((e.target as HTMLElement).closest('button')) p.onNavigate(); }}>
      <div className="side-head"><b>{p.title}</b><span className="note">{p.subtitle}</span></div>
      <button className={`nav-item ${p.chiefOn ? 'on' : ''}`} aria-current={p.chiefOn ? 'page' : undefined} onClick={p.onChief}
        title={chief ? `${chief.name}: ask about any project` : 'Chief: give a character the chief role to ask about every project'}>
        <Icon name="bulb" /><span className="nav-text">{chief ? `Ask ${chief.name}` : 'Chief'}</span>
      </button>
      {p.hasProject && PLACES.map((x) => (
        <button key={x.id} className={`nav-item ${here === x.id ? 'on' : ''}`} aria-current={here === x.id ? 'page' : undefined} onClick={() => p.onPlace(x.id)} title={x.label}>
          <Icon name={x.id} /><span className="nav-text">{x.label}</span>
          {x.id === 'board' && p.openTickets > 0 && <span className="nav-count">{p.openTickets}</span>}
          {x.id === 'activity' && p.running > 0 && <span className="nav-count live">{p.running} running</span>}
        </button>
      ))}
      {p.hasProject && (
        <button className="nav-item" onClick={p.onProjectSettings} title="Project settings"><Icon name="settings" /><span className="nav-text">Project settings</span></button>
      )}

      <div className="nav-label">Crew</div>
      {p.characters.filter((c) => c.roles.some((r) => r !== 'chief')).map((c) => {
        const st = p.status[c.name];
        return (
          <button key={c.name} className={`crew-link ${p.view === 'character' && p.characterName === c.name ? 'on' : ''}`} disabled={!p.hasProject}
            title={!p.hasProject ? `${c.name}: pick a project first` : c.unsupported ? `${c.name}: ${c.tool} isn't available yet` : `${c.name}: ${st?.doing ?? 'Free'}`} onClick={() => p.onCharacter(c.name)}>
            <Avatar name={c.name} />
            <span className="crew-link-text"><span>{c.name}</span><span className="note">{c.unsupported ? c.tool : st?.doing ?? c.roles.join(', ')}</span></span>
            <span className={`dot ${st?.state ?? 'idle'}`} aria-hidden />
          </button>
        );
      })}
      {p.characterErrors.map((e) => <div key={e.file} className="char-error">{e.file.split(/[\\/]/).pop()}: {e.message}</div>)}
      {p.characterErrors.length > 0 && (
        <button className="nav-item rail-only rail-warn" title={p.characterErrors.map((e) => `${e.file.split(/[\\/]/).pop()}: ${e.message}`).join('\n')}
          aria-label={`${p.characterErrors.length} character file${p.characterErrors.length === 1 ? ' has' : 's have'} a problem`} onClick={() => p.onPlace('crew')}><Icon name="warning" /></button>
      )}

      <div className="nav-spacer" />
      <div className="nav-label">Accounts</div>
      <button className="nav-item rail-only" title="Accounts" aria-label="Accounts" onClick={p.onAccounts}>
        <Icon name="accounts" />
        {p.accounts.some((a) => a.enabled && Math.max(a.usage?.fiveHour ?? 0, a.usage?.weekly ?? 0) >= a.cap) && <span className="rail-dot" aria-label="An account is at its cap" />}
      </button>
      {p.accounts.map((a) => {
        const used = Math.max(a.usage?.fiveHour ?? 0, a.usage?.weekly ?? 0);
        return (
          <button key={a.id} className={`account-mini ${a.enabled ? '' : 'off'}`} onClick={p.onAccounts} title={a.email ?? a.label}>
            <span className="title">{a.label}</span>
            <span className="usage-track mini"><span className={`usage-fill ${used >= a.cap ? 'bad' : used >= a.cap - 15 ? 'warn' : ''}`} style={{ width: `${used}%` }} /></span>
            <span className="note">{a.usage ? `${used}%` : a.enabled ? '' : 'off'}</span>
          </button>
        );
      })}
      {p.hasProject && (
        <button className={`nav-item ${p.terminalOpen ? 'on' : ''}`} aria-pressed={p.terminalOpen} onClick={p.onTerminal} disabled={p.terminalLocked}
          title={p.terminalLocked ? 'Open while a session you took over or a sign-in is in it' : 'Terminal'}><Icon name="terminal" /><span className="nav-text">Terminal</span></button>
      )}
    </nav>
  );
}
