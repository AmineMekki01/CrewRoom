import { useEffect, useRef, useState } from 'react';
import type { Project } from '../../../shared/types';
import { Icon } from './Icon';
import { Logo } from './Logo';

/** The bar across the top: the project you work in, and the things that come to you (team chat, inbox), and settings. */
export function TopBar(p: {
  projects: Project[]; projectId: number | null; onProject: (id: number) => void; onAddProject: () => void; onProjectSettings: () => void;
  onMenu: () => void; menuOpen: boolean; onSearch: () => void; /** Opening the project menu closes the slide-over nav. */ onProjectMenu: () => void;
  inboxCount: number; hasProject: boolean; panel: 'inbox' | 'chat' | null; onPanel: (p: 'inbox' | 'chat') => void; onSettings: () => void; settingsOn: boolean;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', esc);
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('keydown', esc); };
  }, [open]);
  const current = p.projects.find((x) => x.id === p.projectId);
  const pick = (fn: () => void) => () => { setOpen(false); fn(); };
  return (
    <header className="topbar">
      <button className="icon-button menu-button" onClick={p.onMenu} aria-label="Menu" aria-expanded={p.menuOpen} aria-controls="main-nav"><Icon name="menu" size={20} /></button>
      <div className="brand"><Logo size={22} /><span className="brand-name">Crewroom</span></div>
      <div className="project-menu" ref={box}>
        <button className="project-button" onClick={() => { setOpen((o) => !o); p.onProjectMenu(); }} aria-expanded={open}>
          <span>{current?.name ?? 'No project'}</span><Icon name="chevron" size={14} />
        </button>
        {open && (
          <div className="menu">
            {p.projects.map((x) => (
              <button key={x.id} className={`menu-item ${x.id === p.projectId ? 'on' : ''}`} onClick={pick(() => p.onProject(x.id))}>
                <span>{x.name}</span><span className="note">{x.path.replace(/^\/Users\/[^/]+/, '~')}</span>
              </button>
            ))}
            <div className="menu-sep" />
            <button className="menu-item" onClick={pick(p.onAddProject)}>Add a project…</button>
            <button className="menu-item" onClick={pick(p.onProjectSettings)}>Project settings</button>
          </div>
        )}
      </div>
      {p.hasProject && (
        <button className="search-button" onClick={p.onSearch} aria-label="Search (Command K)">
          <Icon name="search" size={16} /><span className="search-label">Search</span><kbd>⌘K</kbd>
        </button>
      )}
      <div className="topbar-actions">
        {p.hasProject && <button className={`icon-button ${p.panel === 'chat' ? 'on' : ''}`} onClick={() => p.onPanel('chat')} aria-label="Team chat" title="Team chat"><Icon name="chat" size={20} /></button>}
        {p.hasProject && <button className={`icon-button ${p.panel === 'inbox' ? 'on' : ''}`} onClick={() => p.onPanel('inbox')} aria-label={`Inbox, ${p.inboxCount} waiting`} title="Inbox">
          <Icon name="bell" size={20} />{p.inboxCount > 0 && <span className="icon-badge">{p.inboxCount}</span>}
        </button>}
        <button className={`icon-button ${p.settingsOn ? 'on' : ''}`} onClick={p.onSettings} aria-label="Settings" title="Settings"><Icon name="settings" size={20} /></button>
      </div>
    </header>
  );
}
