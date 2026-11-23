import { useEffect, useMemo, useRef } from 'react';
import type { PermissionRequest, Session, StoredEvent, SwarmEvent } from '../../../shared/types';
import { Avatar } from './Avatar';
import { EventItem } from './EventItem';
import { PermissionCard } from './PermissionCard';
import { Composer } from './Composer';
import { swarm } from '../api';

type RateLimit = Extract<SwarmEvent, { kind: 'rate_limit' }>;

const LIMIT_NAMES: Record<string, string> = { five_hour: '5-hour limit', seven_day: 'Weekly limit', seven_day_opus: 'Weekly Opus limit', seven_day_sonnet: 'Weekly Sonnet limit' };

function UsageBadge({ r }: { r?: RateLimit }) {
  if (!r) return null;
  const name = LIMIT_NAMES[r.limitType ?? ''] ?? 'Usage';
  const pct = r.utilization != null ? `${Math.round(r.utilization * 100)}% used` : r.status === 'rejected' ? 'limit reached' : 'OK';
  const reset = r.resetsAt ? ` · resets ${new Date(r.resetsAt * 1000).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` : '';
  const cls = r.status === 'rejected' ? 'bad' : r.status === 'allowed_warning' ? 'warn' : '';
  return <span className={`badge ${cls}`}>{name}: {pct}{reset}</span>;
}

export function SessionView({ session, events, permissions, takenOver, onTakeOver, focusEventId, hideTakeOver }: {
  session: Session; events: StoredEvent[]; permissions: PermissionRequest[]; takenOver: boolean; onTakeOver: () => void;
  /** An event to scroll to and highlight (a memory note's source). */
  focusEventId?: number | null;
  /** Chats have no work to take over. */
  hideTakeOver?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const results = useMemo(() => {
    const m = new Map();
    for (const { event: e } of events) if (e.kind === 'tool_result') m.set(e.toolUseId, e);
    return m;
  }, [events]);
  const rate = useMemo(() => [...events].reverse().find((x) => x.event.kind === 'rate_limit')?.event as RateLimit | undefined, [events]);

  useEffect(() => {
    if (focusEventId != null && focused.current) {
      stick.current = false;
      focused.current.scrollIntoView({ block: 'center' });
    } else if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [events, permissions, focusEventId]);

  return (
    <div className="session">
      <div className="session-head">
        <Avatar name={session.character} />
        <span className="name">{session.character}</span>
        <span className="title">{session.title}</span>
        <UsageBadge r={rate} />
        {session.nativeId && !takenOver && !hideTakeOver && <button onClick={onTakeOver} title="Stop the agent and open its Claude session in the terminal">Take over</button>}
        {takenOver && <span className="badge warn">You're in the terminal</span>}
        <span className={`badge ${session.status === 'error' ? 'bad' : session.status === 'waiting' ? 'warn' : ''}`}>{session.status === 'running' ? 'working…' : session.status === 'waiting' ? 'waiting on you' : session.status}</span>
      </div>
      <div className="events" ref={box} onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}>
        {events.map((se) => {
          const item = <EventItem key={se.id} se={se} character={session.character} results={results} active={session.status === 'running' || session.status === 'waiting'} />;
          return se.id === focusEventId ? <div key={se.id} ref={focused} className="event focused">{item}</div> : item;
        })}
        {permissions.map((r) => <PermissionCard key={r.requestId} r={r} />)}
      </div>
      <Composer
        running={session.status === 'running'}
        onSend={(t) => swarm.send(session.id, t)}
        onRedirect={(t) => swarm.redirect(session.id, t)}
        onStop={() => swarm.stop(session.id)}
      />
    </div>
  );
}
