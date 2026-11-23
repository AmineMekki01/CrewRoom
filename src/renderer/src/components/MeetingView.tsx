import { useEffect, useRef, useState } from 'react';
import type { Character, Meeting, MeetingKind, MeetingMessage } from '../../../shared/types';
import { Avatar } from './Avatar';
import { ChatMessage, DaySeparator } from './ChatMessage';
import { chatRows } from '../../../shared/chatView';
import { Composer } from './Composer';
import { swarm } from '../api';

const KINDS: { v: MeetingKind; label: string; hint: string }[] = [
  { v: 'discuss', label: 'Discuss an idea', hint: 'A feature, a plan, a direction, a new project: the host opens it and asks the right people.' },
  { v: 'progress', label: 'Progress', hint: 'Everyone starts with a short update from their work.' },
  { v: 'audit', label: 'Audit the repo', hint: 'Each looks at the code from their role and reports what matters.' },
  { v: 'free', label: 'Free', hint: 'Nothing until you write.' },
];

/** Start a meeting (spec §26): topic, template, who joins, who hosts, how many replies per message. */
export function MeetingDialog({ characters, onStart, onCancel }: {
  characters: Character[];
  onStart: (o: { title: string; kind: MeetingKind; participants: string[]; host?: string; maxReplies: number }) => void;
  onCancel: () => void;
}) {
  const usable = characters.filter((c) => !c.unsupported);
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<MeetingKind>('discuss');
  const [people, setPeople] = useState<string[]>(usable.map((c) => c.name));
  const lead = people.find((n) => usable.find((c) => c.name === n)?.roles.includes('lead')) ?? people[0] ?? '';
  const [host, setHost] = useState('');
  const [maxReplies, setMaxReplies] = useState(20);
  const opening = kind === 'progress' || kind === 'audit' ? people.length : kind === 'discuss' ? 1 : 0;
  return (
    <form className="settings meeting-dialog" onSubmit={(e) => { e.preventDefault(); if (people.length) onStart({ title, kind, participants: people, host: host || undefined, maxReplies }); }}>
      <div className="board-head"><h1>New meeting</h1></div>
      <div className="settings-detail settings-form">
        <label>What's it about
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Faster search, or: should we add sync?" autoFocus />
        </label>
        <fieldset>
          <legend>How it starts</legend>
          {KINDS.map((k) => (
            <label key={k.v} className="check">
              <input type="radio" name="kind" checked={kind === k.v} onChange={() => setKind(k.v)} />
              <span>{k.label}</span><span className="note">{k.hint}</span>
            </label>
          ))}
        </fieldset>
        <fieldset>
          <legend>Who joins</legend>
          {usable.map((c) => (
            <label key={c.name} className="check">
              <input type="checkbox" checked={people.includes(c.name)}
                onChange={(e) => setPeople((p) => (e.target.checked ? [...p, c.name] : p.filter((x) => x !== c.name)))} />
              <span>{c.name}</span><span className="note">{c.roles.join(', ')}</span>
            </label>
          ))}
        </fieldset>
        <div className="settings-row">
          <label>Host
            <select value={host} onChange={(e) => setHost(e.target.value)}>
              <option value="">{lead ? `${lead} (default)` : 'Default'}</option>
              {people.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <label>Safety limit: replies per message
            <input type="number" min={1} max={40} value={maxReplies} onChange={(e) => setMaxReplies(Math.max(1, Math.min(40, Number(e.target.value) || 20)))} />
          </label>
        </div>
        <p className="note">Everyone reads the code and the project's history; nobody edits during a meeting. About {opening ? `${opening} replies to open, then ` : ''}they talk until the point is settled and hand back to you (never more than {maxReplies} replies per message), on each character's chat model.</p>
        <div className="settings-actions">
          <button type="submit" className="primary" disabled={!people.length}>Start meeting</button>
          <button type="button" onClick={onCancel}>Cancel</button>
        </div>
      </div>
    </form>
  );
}

/** A meeting room (spec §26): the conversation, your messages, and at the end the outcome to keep. */
export function MeetingView({ meetingId, characters }: { meetingId: number; characters: Character[] }) {
  const [meeting, setMeeting] = useState<Meeting | null>(null);
  const [messages, setMessages] = useState<MeetingMessage[]>([]);
  const [typing, setTyping] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let alive = true;
    swarm.getMeeting(meetingId).then((r) => { if (alive) { setMeeting(r.meeting); setMessages(r.messages); } });
    const offs = [
      swarm.onMeeting((m) => { if (m.id === meetingId) setMeeting(m); }),
      swarm.onMeetingMessage((m) => { if (m.meetingId === meetingId) setMessages((l) => (l.some((x) => x.id === m.id) ? l : [...l, m])); }),
      swarm.onMeetingTyping((t) => { if (t.meetingId === meetingId) setTyping(t.speaker); }),
    ];
    return () => { alive = false; offs.forEach((f) => f()); };
  }, [meetingId]);
  useEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight; }, [messages.length, typing]);
  if (!meeting) return <div className="empty">Opening the meeting…</div>;
  const ended = meeting.status === 'ended';
  const run = async (fn: () => Promise<unknown>) => { try { await fn(); setError(null); } catch (e) { setError(String((e as Error).message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); } };

  return (
    <div className="meeting">
      <div className="meeting-head">
        <div className="grow">
          <h1>{meeting.title}</h1>
          <div className="meeting-people">
            {meeting.participants.map((n) => <span key={n} className="person"><Avatar name={n} />{n}{n === meeting.host ? <span className="note"> · host</span> : null}</span>)}
          </div>
        </div>
        <span className={`status-pill ${ended ? '' : 'live'}`}><span className={`dot ${ended ? 'idle' : 'working'}`} aria-hidden />{ended ? 'Ended' : meeting.status === 'wrapping' ? 'Wrapping up…' : 'In progress'}</span>
        {!ended && <button onClick={() => run(() => swarm.meetingWrapUp(meeting.id))} disabled={meeting.status === 'wrapping'}>Wrap up</button>}
      </div>
      <div className="meeting-log" ref={box}>
        <div className="meeting-thread">
          {messages.length === 0 && <div className="chat-empty-note">Write to the room. Use @{meeting.participants[0]} to ask someone; otherwise {meeting.host} (the host) answers.</div>}
          {chatRows(messages.map((m) => ({ ...m, from: m.speaker, to: 'room' })), 'all').map((r) => (r.kind === 'day'
            ? <DaySeparator key={r.key} label={r.label} />
            : r.message.from === 'Crewroom'
              ? <div key={r.message.id} className="cm-event">{r.message.text}</div>
              : <ChatMessage key={r.message.id} from={r.message.from} to="room" at={r.message.at} text={r.message.text} first={r.first}
                  tag={r.message.from === meeting.host ? 'host' : undefined} />))}
          {typing && <div className="cm-typing"><Avatar name={typing} /> {typing} is answering<span className="dots" aria-hidden>…</span></div>}
          {ended && meeting.outcome && <Outcome meeting={meeting} characters={characters} onApply={(c) => run(() => swarm.meetingApply(meeting.id, c))} />}
        </div>
      </div>
      {error && <div className="error-row" role="alert">{error}</div>}
      {!ended && <Composer running={false} placeholder={`Message the room, or @${meeting.participants.join(' / @')} (Enter to send)`} onSend={(t) => run(() => swarm.meetingSay(meeting.id, t))} />}
    </div>
  );
}

/** The host's outcome, with what the user keeps ticked. Items already kept stay marked. */
function Outcome({ meeting, onApply }: { meeting: Meeting; characters: Character[]; onApply: (c: { tickets: number[]; plan: boolean; decisions: boolean; help: number[] }) => void }) {
  const o = meeting.outcome!;
  const kept = new Set(meeting.applied);
  const [picked, setPicked] = useState<Set<string>>(new Set(['decisions', ...o.actions.map((a, i) => `${a.kind}:${i}`)].filter((k) => !kept.has(k))));
  const toggle = (k: string) => setPicked((p) => { const n = new Set(p); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const box = (k: string) => <input type="checkbox" checked={kept.has(k) || picked.has(k)} disabled={kept.has(k)} onChange={() => toggle(k)} />;
  const left = [...picked].filter((k) => !kept.has(k));
  return (
    <section className="meeting-outcome">
      <h2 className="memory-h2">Outcome</h2>
      <p>{o.summary}</p>
      {o.decisions.length > 0 && (
        <label className="check">{box('decisions')}<span><b>Save the decisions to memory</b>{kept.has('decisions') ? ' · kept' : ''}</span></label>
      )}
      {o.decisions.length > 0 && <ul>{o.decisions.map((d) => <li key={d}>{d}</li>)}</ul>}
      {o.openQuestions.length > 0 && (<><h3>Open questions</h3><ul>{o.openQuestions.map((q) => <li key={q}>{q}</li>)}</ul></>)}
      {o.actions.length > 0 && <h3>Action items</h3>}
      {o.actions.map((a, i) => {
        const k = `${a.kind}:${i}`;
        return (
          <label key={k} className="check action">
            {box(k)}
            <span>
              <b>{a.kind === 'ticket' ? 'New ticket' : 'Help'}: {a.title}</b>
              {a.kind === 'ticket' && a.assignee ? ` · ${a.assignee}` : ''}{a.kind === 'help' ? ` · ${a.helper ?? ''}${a.ticket ? ` on #${a.ticket}` : ''}` : ''}
              {kept.has(k) ? ' · kept' : ''}
              <span className="note"> {a.detail}</span>
            </span>
          </label>
        );
      })}
      <label className="check">{box('plan')}<span><b>Start a plan from this meeting</b> (the lead plans the tickets for your approval){kept.has('plan') ? ' · started' : ''}</span></label>
      <div className="settings-actions">
        <button className="primary" disabled={!left.length} onClick={() => onApply({
          tickets: left.filter((k) => k.startsWith('ticket:')).map((k) => Number(k.split(':')[1])),
          help: left.filter((k) => k.startsWith('help:')).map((k) => Number(k.split(':')[1])),
          decisions: left.includes('decisions'), plan: left.includes('plan'),
        })}>Keep selected</button>
        <span className="note">Tickets go on the Board as planned, for your approval.</span>
      </div>
    </section>
  );
}
