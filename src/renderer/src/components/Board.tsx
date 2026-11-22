import type { Character, GitState, Project, Proposal, Session, Ticket, TicketStatus } from '../../../shared/types';
import { Avatar } from './Avatar';

const COLUMNS: { title: string; statuses: TicketStatus[] }[] = [
  { title: 'Planned', statuses: ['planned'] },
  { title: 'Queued', statuses: ['approved'] },
  { title: 'In progress', statuses: ['in_progress'] },
  { title: 'Waiting on you', statuses: ['in_review', 'blocked'] },
  { title: 'Merged', statuses: ['merged'] },
];

const STATUS_LABEL: Partial<Record<TicketStatus, string>> = { in_review: 'Ready to merge', blocked: 'Blocked' };

export function Board(p: {
  project: Project;
  git: GitState | null;
  tickets: Ticket[];
  sessions: Session[];
  characters: Character[];
  selected: number | null;
  onSetupGit: () => void;
  onNewPlan: () => void;
  onApprove: () => void;
  onDiscard: () => void;
  onSelect: (id: number) => void;
  onSetMax: (n: number) => void;
  proposals: Proposal[];
  onOpenProposal: () => void;
}) {
  const planned = p.tickets.filter((t) => t.status === 'planned');
  const ready = !!p.project.defaultBranch;
  const sessionOf = (t: Ticket) => p.sessions.find((s) => s.ticketId === t.id);
  const merged = new Set(p.tickets.filter((t) => t.status === 'merged').map((t) => t.id));

  return (
    <div className="board">
      <div className="board-head">
        <h1>{p.project.name}</h1>
        {ready && (
          <span className="stepper" title="How many dev agents work at the same time">
            Agents at once
            <button onClick={() => p.onSetMax(p.project.maxConcurrent - 1)} disabled={p.project.maxConcurrent <= 1} aria-label="Fewer">−</button>
            <b>{p.project.maxConcurrent}</b>
            <button onClick={() => p.onSetMax(p.project.maxConcurrent + 1)} disabled={p.project.maxConcurrent >= 8} aria-label="More">+</button>
          </span>
        )}
        <button className="primary" onClick={p.onNewPlan} disabled={!ready}>New plan</button>
      </div>

      {!ready && (
        <div className="callout">
          <div>
            <b>Crewroom needs a git repo with a first commit</b> to give each agent its own copy of the code.
            {p.git && <div className="note">{p.git.repo ? (p.git.hasCommit ? `This repo is on ${p.git.branch}.` : 'This repo has no commits yet.') : 'This folder is not a git repo yet.'}</div>}
          </div>
          <button className="primary" onClick={p.onSetupGit}>Set up git</button>
        </div>
      )}

      {p.proposals.map((x) => (
        <div key={x.id} className="callout plan">
          <div>
            <b>{x.lead} proposed {x.features.length} feature{x.features.length === 1 ? '' : 's'}.</b> Pick the ones to build.
            <div className="note">{x.question}</div>
          </div>
          <button className="primary" onClick={p.onOpenProposal}>Review proposal</button>
        </div>
      ))}

      {planned.length > 0 && (
        <div className="callout plan">
          <div>
            <b>The lead proposed {planned.length} ticket{planned.length === 1 ? '' : 's'}.</b> Open any to edit or delete it, then approve.
            <div className="note">Nothing runs until you approve.</div>
          </div>
          <span className="row-actions">
            <button onClick={p.onDiscard}>Discard</button>
            <button className="primary" onClick={p.onApprove}>Approve plan</button>
          </span>
        </div>
      )}

      <div className="columns">
        {COLUMNS.map((col) => {
          const items = p.tickets.filter((t) => col.statuses.includes(t.status));
          return (
            <section key={col.title} className="column">
              <h2>{col.title} <span className="count">{items.length}</span></h2>
              {items.map((t) => {
                const s = sessionOf(t);
                const waitingOn = t.dependsOn.filter((d) => !merged.has(d));
                return (
                  <button key={t.id} className={`card ${p.selected === t.id ? 'selected' : ''}`} onClick={() => p.onSelect(t.id)}>
                    <span className="card-top">
                      <span className="tid">#{t.id}</span>
                      {s && t.status === 'in_progress' && <span className={`dot ${s.status}`} title={s.status} />}
                      {STATUS_LABEL[t.status] && <span className={`tag ${t.status}`}>{STATUS_LABEL[t.status]}</span>}
                    </span>
                    <span className="card-title">{t.title}</span>
                    <span className="card-foot">
                      <Avatar name={t.assignee} />
                      <span>{t.assignee}</span>
                      {t.status === 'approved' && waitingOn.length > 0 && <span className="note">needs {waitingOn.map((d) => `#${d}`).join(', ')}</span>}
                    </span>
                  </button>
                );
              })}
            </section>
          );
        })}
      </div>
    </div>
  );
}
