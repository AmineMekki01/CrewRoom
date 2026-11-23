import { useState } from 'react';
import type { Meeting, Session, Ticket } from '../../../shared/types';
import { activityGroups } from '../../../shared/crew';
import { Avatar } from './Avatar';

const ROLE: Record<string, string> = { dev: 'Build', reviewer: 'Review', qa: 'QA', designer: 'Design', lead: 'Plan', helper: 'Help', ideator: 'Ideas' };
const when = (ms: number) => {
  const d = new Date(ms);
  return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], { day: 'numeric', month: 'short' });
};

/** Every session the crew ran, grouped by ticket (spec §25): open one to read it or take over. */
export function ActivityView({ sessions, tickets, onOpen, onNew }: { sessions: Session[]; tickets: Ticket[]; onOpen: (id: number) => void; onNew: () => void }) {
  const [running, setRunning] = useState(false);
  const groups = activityGroups(sessions, tickets, running);
  return (
    <div className="page">
      <div className="page-head">
        <h1>Activity</h1>
        <span className="note">Every session, grouped by ticket. Open one to read it or take over.</span>
        <span className="grow" />
        <div className="segmented" role="group" aria-label="Show">
          <button className={running ? 'on' : ''} aria-pressed={running} onClick={() => setRunning(true)}>Running</button>
          <button className={!running ? 'on' : ''} aria-pressed={!running} onClick={() => setRunning(false)}>All</button>
        </div>
        <button onClick={onNew}>New session</button>
      </div>
      {groups.length === 0 && <div className="empty">{running ? 'Nobody is working right now.' : 'No sessions yet. Start a plan from the Board.'}</div>}
      {groups.map((g) => (
        <section key={g.ticketId ?? 'other'} className="group-card">
          <div className="group-head">{g.ticketId != null ? <b>#{g.ticketId} {g.title}</b> : <b>{g.title}</b>}{g.status && <span className={`tag ${g.status}`}>{g.status.replaceAll('_', ' ')}</span>}</div>
          {g.sessions.map((s) => (
            <button key={s.id} className="row-button" onClick={() => onOpen(s.id)}>
              <span className={`dot ${s.status}`} title={s.status} />
              <Avatar name={s.character} />
              <span className="grow">{s.ticketId != null ? `${ROLE[s.role] ?? s.role} · ${s.character}` : `${s.title} · ${s.character}`}</span>
              <span className="note">{s.status === 'running' ? 'now' : when(s.updatedAt)}</span>
            </button>
          ))}
        </section>
      ))}
    </div>
  );
}

/** Meetings (spec §26): the ones in progress first; open one to join it or read its outcome. */
export function MeetingsView({ meetings, onOpen, onNew }: { meetings: Meeting[]; onOpen: (id: number) => void; onNew: () => void }) {
  return (
    <div className="page">
      <div className="page-head">
        <h1>Meetings</h1>
        <span className="note">Talk an idea through with the crew; keep the decisions and tickets you want.</span>
        <span className="grow" />
        <button className="primary" onClick={onNew}>New meeting</button>
      </div>
      {meetings.length === 0 && <div className="empty">No meetings yet.</div>}
      {meetings.length > 0 && (
        <section className="group-card">
          {[...meetings].sort((a, b) => Number(a.status === 'ended') - Number(b.status === 'ended') || b.id - a.id).map((m) => (
            <button key={m.id} className="row-button" onClick={() => onOpen(m.id)}>
              <span className={`dot ${m.status === 'ended' ? 'idle' : 'running'}`} />
              <span className="grow"><b>{m.title}</b> <span className="note">{m.status === 'ended' ? `ended ${when(m.endedAt ?? m.createdAt)}` : `in progress · ${m.host} hosts`}</span></span>
              <span className="avatars">{m.participants.map((n) => <Avatar key={n} name={n} />)}</span>
            </button>
          ))}
        </section>
      )}
    </div>
  );
}
