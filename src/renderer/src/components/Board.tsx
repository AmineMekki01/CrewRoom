import { useState } from 'react';
import { commentsOf, hostName, prsOf, prWord, repoOf, reposOf, ticketChecks, waitsForTeammate } from '../../../shared/repos';
import type { InboxItem, Character, GitState, Project, Proposal, Session, Ticket, TicketStatus } from '../../../shared/types';
import { planInProgress } from '../planning';
import { Answer } from './Inbox';
import { Markdown } from './Markdown';
import { Avatar } from './Avatar';
import { Icon } from './Icon';
import type { CrewStatus } from '../../../shared/crew';
import { waitsFor } from '../../../shared/parallel';
import { isLarge, sizeText } from '../../../shared/review';
import { spendLine, spendShort } from '../../../shared/spend';
import type { TicketSpend } from '../../../shared/types';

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
  /** Tickets with an agent at work in all projects, and the cap on them: a queued ticket says when it waits for that. */
  agents?: { busy: number; max: number };
  /** What each ticket cost so far, by id. */
  costs?: Record<number, TicketSpend>;
  /** Open tickets changing the same files (spec §25). */
  overlaps?: { ticketId: number; with: number; files: string[] }[];
  onSetupGit: () => void;
  onNewPlan: () => void;
  onApprove: () => void;
  onDiscard: () => void;
  onSelect: (id: number) => void;
  /** The crew strip: who is doing what right now. */
  crew: { name: string; status: CrewStatus }[];
  onCharacter: (name: string) => void;
  proposals: Proposal[];
  onOpenProposal: () => void;
  inbox: InboxItem[];
  onAnswer: (id: number, answer: string) => void;
  onOpenSession: (id: number) => void;
}) {
  const planned = p.tickets.filter((t) => t.status === 'planned');
  const repos = p.project.repos;
  const several = repos.length > 1;
  // Which repo's tickets show (a project with several repos); null = all.
  const [only, setOnly] = useState<number | null>(null);
  const shown = several && only != null ? p.tickets.filter((t) => reposOf(p.project, t).some((r) => r.id === only)) : p.tickets;
  const github = repos.some((r) => r.githubRepo);
  const COLUMNS = github ? GITHUB_COLUMNS : LOCAL_COLUMNS;
  const ready = repos.every((r) => r.defaultBranch);
  const sessionOf = (t: Ticket) => p.sessions.find((s) => s.ticketId === t.id);
  const merged = new Set(p.tickets.filter((t) => t.status === 'merged').map((t) => t.id));

  return (
    <div className="board">
      <div className="page-head">
        <h1>Board</h1>
        <span className="note">{p.project.name}{several ? ` · ${repos.length} repos` : github ? ` · ${hostName(repos[0])}: ${repos[0].githubRepo}` : ''}</span>
        <span className="grow" />
        <button className="primary" onClick={p.onNewPlan} disabled={!ready}><Icon name="plus" size={16} /> New plan</button>
      </div>

      {p.crew.length > 0 && (
        <section className="crew-strip" aria-label="What the crew is doing">
          {p.crew.map((c) => (
            <button key={c.name} className="crew-chip" onClick={() => p.onCharacter(c.name)}>
              <span className="crew-chip-avatar"><Avatar name={c.name} /><span className={`dot ${c.status.state}`} aria-hidden /></span>
              <span className="crew-chip-text"><b>{c.name}</b><span className="note">{c.status.doing}</span></span>
            </button>
          ))}
        </section>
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

      {(() => {
        const plan = planInProgress(p.sessions, p.tickets, p.inbox);
        if (!plan) return null;
        const what = plan.session.title.replace(/^Plan: /, '');
        return (
          <div className="callout plan">
            <div className="grow">
              <b>{plan.question ? `${plan.session.character} asks you something before planning “${what}”` : `${plan.session.character} is planning “${what}”…`}</b>
              {plan.question && <><Markdown text={plan.question.text.replace(/^\S+ asks: /, '')} /><Answer item={plan.question} onAnswer={(a) => p.onAnswer(plan.question!.id, a)} /></>}
            </div>
            <button onClick={() => p.onOpenSession(plan.session.id)}>Open session</button>
          </div>
        );
      })()}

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

      {several && (
        <div className="segmented repo-filter" role="group" aria-label="Show tickets of">
          <button className={only == null ? 'on' : ''} aria-pressed={only == null} onClick={() => setOnly(null)}>All repos</button>
          {repos.map((r) => <button key={r.id} className={only === r.id ? 'on' : ''} aria-pressed={only === r.id} onClick={() => setOnly(r.id)}>{r.name}</button>)}
        </div>
      )}
      <div className="columns">
        {COLUMNS.map((col) => {
          // A ticket waiting for a teammate's approval on GitHub is still in review, not waiting on the user.
          const items = shown.filter((t) => col.statuses.includes(waitsForTeammate(t) ? 'in_review' : t.status));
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
                      {several && reposOf(p.project, t).map((r, i, all) => <span key={r.id} className="chip-num repo" title={all.length > 1 ? `Changes ${all.map((x) => x.name).join(', then ')}: one PR per repo, merged in that order` : `In the ${r.name} repo`}>{r.name}</span>)}
                      {s && t.status === 'in_progress' && <span className={`dot ${s.status}`} title={s.status} />}
                      {t.issue ? <span className="chip-num">#{t.issue}</span> : null}
                      {t.pr ? <span className="chip-num">{prsOf(p.project, t).length > 1 ? (prsOf(p.project, t).some((x) => x.mergedAt) && t.status !== 'merged' ? `${prsOf(p.project, t).filter((x) => x.mergedAt).length} of ${prsOf(p.project, t).length} merged` : `${prsOf(p.project, t).length} PRs`) : `${prWord(repoOf(p.project, t)).slice(0, 2)} ${t.pr}`}</span> : null}
                      {t.status !== 'merged' && ticketChecks(t) && <span className={`chip-num check ${ticketChecks(t)!.state}`} title={ticketChecks(t)!.title}>{ticketChecks(t)!.text}</span>}
                      {t.status !== 'merged' && commentsOf(t).length > 0 && <span className="chip-num check pending" title={`Comments on the PR to answer, from ${[...new Set(commentsOf(t).map((c) => c.by))].join(', ')}`}>💬 {commentsOf(t).length}</span>}
                      {waitsForTeammate(t) ? <span className="tag in_review" title={`Reviewed and tested here. ${hostName(repoOf(p.project, t))} asks for a teammate's approval before it can merge`}>Waiting for a teammate</span>
                        : labelFor(t.status, github) && <span className={`tag ${t.status}`}>{labelFor(t.status, github)}</span>}
                      {t.needsDesign && (t.status === 'planned' || t.status === 'approved') && <span className="tag in_design" title="Needs design: the designer writes a brief first and checks the result">Design</span>}
                      {t.needsNative && repoOf(p.project, t).testing !== 'web' && t.status !== 'merged' && <span className="tag" title="QA also checks it on a phone">Phone</span>}
                    </span>
                    <span className="card-title">{t.title}</span>
                    <span className="card-foot">
                      <Avatar name={t.assignee} />
                      <span>{t.assignee}</span>
                      <Verdicts t={t} />
                      {t.size && t.status !== 'merged' && <span className={`note ${isLarge(t.size) ? 'warn' : ''}`} title={`${sizeText(t.size)}${isLarge(t.size) ? ': large, harder to review well' : ''}`}>+{t.size.added} −{t.size.removed}{isLarge(t.size) ? ' · large' : ''}</span>}
                      {p.costs?.[t.id] && (p.costs[t.id].usd > 0 || p.costs[t.id].outputTokens > 0) && <span className="note" title={spendLine(p.costs[t.id])}>{spendShort(p.costs[t.id])}</span>}
                      {t.status === 'approved' && waitingOn.length > 0 && <span className="note">needs {waitingOn.map((d) => `#${d}`).join(', ')}</span>}
                      {t.status === 'approved' && !waitingOn.length && (() => {
                        const w = waitsFor(t, p.tickets, p.project.repos);
                        if (w) return <span className="note" title={`Both change ${w.files.join(', ')}`}>waits for #{w.ticket}: same files ({w.files.slice(0, 2).join(', ')}{w.files.length > 2 ? '…' : ''})</span>;
                        return p.agents && p.agents.busy >= p.agents.max
                          ? <span className="note" title="Settings › General: Agents at once, all projects">waits for a free agent: {p.agents.busy} of {p.agents.max} busy in all projects</span> : null;
                      })()}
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
