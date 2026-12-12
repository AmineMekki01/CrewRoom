import { useCallback, useEffect, useRef, useState } from 'react';
import type { HomeSummary, Project } from '../../../shared/types';
import { hueOf } from './Avatar';
import { Icon } from './Icon';

const waitingText = (n: number) => (n ? `${n} waiting on you` : 'Nothing waiting');

/**
 * The rail of projects down the left edge: Home, then one square per project with what waits on you there.
 * Slim at rest; it opens over the sidebar on hover or keyboard focus to show the full names, and can be kept open.
 */
export function Rail(p: {
  projects: Project[]; home: HomeSummary | null; projectId: number | null; homeOn: boolean;
  onHome: () => void; onProject: (id: number) => void; onAddProject: () => void; onProjectSettings: (id: number) => void;
  pinned: boolean; onPin: () => void; open: boolean;
}) {
  // Right-click (or the menu key) on a project's square: what can be done with it.
  const [menu, setMenu] = useState<{ id: number; x: number; y: number } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []); // stable: the menu keeps its focus while the rail re-renders
  const waiting = (id: number) => p.home?.projects.find((x) => x.projectId === id)?.waiting.length ?? 0;
  const all = p.home?.waiting ?? 0;
  const inProjects = p.home?.projects.filter((x) => x.waiting.length).length ?? 0;
  return (
    <div className={`rail-slot ${p.open ? 'open' : ''}`}>
      <nav className={`rail ${p.pinned ? 'pinned' : ''}`} aria-label="Projects">
        <button className={`rail-row ${p.homeOn ? 'on' : ''}`} aria-current={p.homeOn ? 'page' : undefined} onClick={p.onHome} aria-label={`Home, ${waitingText(all)}`}>
          <span className="rail-sq"><Icon name="home" />{all > 0 && <span className="icon-badge">{all}</span>}</span>
          <span className="rail-text"><b>Home</b><span className="note">{all ? `${all} waiting in ${inProjects} project${inProjects === 1 ? '' : 's'}` : 'Nothing waiting'}</span></span>
          <kbd>⌘0</kbd>
        </button>
        <div className="rail-sep" />
        {p.projects.map((x, i) => {
          const n = waiting(x.id);
          const on = !p.homeOn && x.id === p.projectId;
          return (
            <button key={x.id} className={`rail-row ${on ? 'on' : ''}`} aria-current={on ? 'page' : undefined} onClick={() => p.onProject(x.id)} aria-label={`${x.name}, ${waitingText(n)}`}
              aria-haspopup="menu" onContextMenu={(e) => {
                e.preventDefault();
                // The menu key gives no pointer position: the menu opens beside the square.
                const r = e.currentTarget.getBoundingClientRect();
                setMenu({ id: x.id, x: e.clientX || r.left + 40, y: e.clientY || r.top + 8 });
              }}>
              <span className="rail-sq" style={on ? undefined : { background: `color-mix(in srgb, ${hueOf(x.name)} 24%, var(--surface))` }}>
                {x.name.slice(0, 2)}{n > 0 && <span className="icon-badge">{n}</span>}
              </span>
              <span className="rail-text"><b>{x.name}</b><span className="note">{waitingText(n)}</span></span>
              {i < 9 && <kbd>⌘{i + 1}</kbd>}
            </button>
          );
        })}
        <div className="rail-foot">
          <button className="rail-pin" onClick={p.onPin} aria-pressed={p.pinned}>{p.pinned ? 'Unpin' : 'Keep open'}</button>
          <button className="rail-row" onClick={p.onAddProject} aria-label="Add a project">
            <span className="rail-sq add"><Icon name="plus" /></span>
            <span className="rail-text"><b>Add a project</b><span className="note">Pick its folder</span></span>
          </button>
        </div>
      </nav>
      {menu && (
        <ProjectMenu at={menu} name={p.projects.find((x) => x.id === menu.id)?.name ?? ''} onClose={closeMenu} items={[
          { label: 'Open', run: () => p.onProject(menu.id) },
          { label: 'Project settings', run: () => p.onProjectSettings(menu.id) },
        ]} />
      )}
    </div>
  );
}

/** A small menu at a point. Arrows move, Enter picks, Escape or a click elsewhere closes it. */
function ProjectMenu({ at, name, items, onClose }: { at: { x: number; y: number }; name: string; items: { label: string; run: () => void }[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    ref.current?.querySelector('button')?.focus();
    const away = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    window.addEventListener('mousedown', away);
    window.addEventListener('blur', onClose);
    return () => { window.removeEventListener('mousedown', away); window.removeEventListener('blur', onClose); back?.focus?.(); };
  }, [onClose]);
  const move = (by: number) => {
    const all = [...(ref.current?.querySelectorAll('button') ?? [])];
    all[(all.indexOf(document.activeElement as HTMLButtonElement) + by + all.length) % all.length]?.focus();
  };
  return (
    <div ref={ref} className="context-menu" role="menu" aria-label={name} style={{ left: Math.min(at.x, window.innerWidth - 200), top: Math.min(at.y, window.innerHeight - 100) }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') { e.preventDefault(); onClose(); }
        if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
        if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
      }}>
      {items.map((x) => <button key={x.label} role="menuitem" onClick={() => { onClose(); x.run(); }}>{x.label}</button>)}
    </div>
  );
}
