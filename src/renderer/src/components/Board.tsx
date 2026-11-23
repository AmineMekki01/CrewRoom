import type { Character, GitState, Project, Proposal, Session, Ticket, TicketStatus } from '../../../shared/types';
import { Avatar } from './Avatar';

// Without GitHub, "in review" means waiting for the user's local merge.
const LOCAL_COLUMNS: { title: string; statuses: TicketStatus[] }[] = [
  { title: 'Planned', statuses: ['planned'] },
  { title: 'Queued', statuses: ['approved'] },
  { title: 'In progress', statuses: ['in_design', 'in_progress', 'changes_needed'] },
  { title: 'Waiting on you', statuses: ['in_review', 'blocked'] },
  { title: 'Merged', statuses: ['merged'] },
];
const GITHUB_COLUMNS: { title: string; statuses: TicketStatus[] }[] = [
  { title: 'Planned', statuses: ['planned'] },
  { title: 'Queued', statuses: ['approved'] },
  { title: 'In progress', statuses: ['in_design', 'in_progress', 'changes_needed'] },
  { title: 'Review & QA', statuses: ['in_review', 'in_design_check', 'in_qa'] },
  { title: 'Waiting on you', statuses: ['ready_to_merge', 'blocked'] },
  { title: 'Merged', statuses: ['merged'] },
];

const labelFor = (s: TicketStatus, github: boolean): string | undefined =>
  ({ in_design: 'Design', in_review: github ? 'Review' : 'Ready to merge', in_design_check: 'Design check', in_qa: 'QA', ready_to_merge: 'Ready to merge', blocked: 'Blocked', changes_needed: 'Changes needed' } as Partial<Record<TicketStatus, string>>)[s];

/** The latest verdict per step, as small ✅/❌ marks. */
function Verdicts({ t }: { t: Ticket }) {
  const last = (step: 'review' | 'qa' | 'design') => [...t.verdicts].reverse().find((v) => v.step === step);
  const NAME = { review: ['Review', 'R'], design: ['Design check', 'D'], qa: ['QA', 'QA'] } as const;
  return (
    <>
      {(['review', 'design', 'qa'] as const).map((step) => {
        const v = last(step);
        return v ? <span key={step} className={`mark ${v.ok ? 'ok' : 'bad'}`} title={`${NAME[step][0]} by ${v.by}`}>{NAME[step][1]} {v.ok ? '✓' : '✗'}</span> : null;
      })}
    </>
  );
}

export function Board(p: {
  project: Project;
  git: GitState | null;
  tickets: Ticket[];
  sessions: Session[];
  characters: Character[];
  selected: number | null;
  /** Open tickets changing the same files (spec §25). */
  overlaps?: { ticketId: number; with: number; files: string[] }[];
  onSetupGit: () => void;
  onNewPlan: () => void;
  onApprove: () => void;
  onDiscard: () => void;
  onSelect: (id: number) => void;
  onSetMax: (n: number) => void;
  onSetDevCommand: (command: string) => void;
  proposals: Proposal[];
  onOpenProposal: () => void;
}) {
  const planned = p.tickets.filter((t) => t.status === 'planned');
  const github = !!p.project.githubRepo;
  const COLUMNS = github ? GITHUB_COLUMNS : LOCAL_COLUMNS;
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

      {ready && (
        <label className="app-command" title="How agents start your app; $PORT is replaced by each agent's own port">
          App command
          <input defaultValue={p.project.devCommand ?? ''} key={`${p.project.id}-${p.project.devCommand}`} placeholder="e.g. npm run dev -- --port $PORT"
            onBlur={(e) => e.target.value.trim() !== (p.project.devCommand ?? '') && p.onSetDevCommand(e.target.value)} />
          {github ? <span className="note">GitHub: {p.project.githubRepo}</span> : <span className="note">No GitHub remote: merges stay on this Mac</span>}
        </label>
      )}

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
                      {t.issue ? <span className="chip-num">#{t.issue}</span> : null}
                      {t.pr ? <span className="chip-num">PR {t.pr}</span> : null}
                      {labelFor(t.status, github) && <span className={`tag ${t.status}`}>{labelFor(t.status, github)}</span>}
                      {t.needsDesign && (t.status === 'planned' || t.status === 'approved') && <span className="tag in_design" title="Needs design: the designer writes a brief first and checks the result">Design</span>}
                    </span>
                    <span className="card-title">{t.title}</span>
                    <span className="card-foot">
                      <Avatar name={t.assignee} />
                      <span>{t.assignee}</span>
                      <Verdicts t={t} />
                      {t.status === 'approved' && waitingOn.length > 0 && <span className="note">needs {waitingOn.map((d) => `#${d}`).join(', ')}</span>}
                      {(p.overlaps ?? []).filter((o) => o.ticketId === t.id || o.with === t.id).map((o) => (
                        <span key={`${o.ticketId}-${o.with}`} className="overlap" title={`Both change: ${o.files.join(', ')}`}>
                          Overlaps #{o.ticketId === t.id ? o.with : o.ticketId} ({o.files.slice(0, 2).join(', ')}{o.files.length > 2 ? '…' : ''})
                        </span>
                      ))}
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
