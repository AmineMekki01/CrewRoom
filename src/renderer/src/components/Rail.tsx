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
  onHome: () => void; onProject: (id: number) => void; onAddProject: () => void;
  pinned: boolean; onPin: () => void; open: boolean;
}) {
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
            <button key={x.id} className={`rail-row ${on ? 'on' : ''}`} aria-current={on ? 'page' : undefined} onClick={() => p.onProject(x.id)} aria-label={`${x.name}, ${waitingText(n)}`}>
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
    </div>
  );
}
