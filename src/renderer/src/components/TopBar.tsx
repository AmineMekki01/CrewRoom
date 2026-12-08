import { Icon } from './Icon';
import { Logo } from './Logo';

/** The bar across the top: search, the things that come to you (team chat, inbox), and settings. Projects are in the rail. */
export function TopBar(p: {
  onMenu: () => void; menuOpen: boolean; onSearch: () => void;
  /** Everything waiting on you, in all projects. */
  inboxCount: number; hasProject: boolean; panel: 'inbox' | 'chat' | null; onPanel: (p: 'inbox' | 'chat') => void; onSettings: () => void; settingsOn: boolean;
}) {
  return (
    <header className="topbar">
      <button className="icon-button menu-button" onClick={p.onMenu} aria-label="Menu" aria-expanded={p.menuOpen} aria-controls="main-nav"><Icon name="menu" size={20} /></button>
      <div className="brand"><Logo size={22} /><span className="brand-name">Crewroom</span></div>
      {p.hasProject && (
        <button className="search-button" onClick={p.onSearch} aria-label="Search (Command K)">
          <Icon name="search" size={16} /><span className="search-label">Search</span><kbd>⌘K</kbd>
        </button>
      )}
      <div className="topbar-actions">
        {p.hasProject && <button className={`icon-button ${p.panel === 'chat' ? 'on' : ''}`} onClick={() => p.onPanel('chat')} aria-label="Team chat" title="Team chat"><Icon name="chat" size={20} /></button>}
        {p.hasProject && <button className={`icon-button ${p.panel === 'inbox' ? 'on' : ''}`} onClick={() => p.onPanel('inbox')} aria-label={`Inbox, ${p.inboxCount} waiting in all projects`} title="Inbox">
          <Icon name="bell" size={20} />{p.inboxCount > 0 && <span className="icon-badge">{p.inboxCount}</span>}
        </button>}
        <button className={`icon-button ${p.settingsOn ? 'on' : ''}`} onClick={p.onSettings} aria-label="Settings" title="Settings"><Icon name="settings" size={20} /></button>
      </div>
    </header>
  );
}
