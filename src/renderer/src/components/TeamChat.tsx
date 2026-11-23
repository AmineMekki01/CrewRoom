import { useEffect, useRef, useState } from 'react';
import type { Character, Message } from '../../../shared/types';
import { chatRows } from '../../../shared/chatView';
import { ChatMessage, DaySeparator } from './ChatMessage';
import { Composer } from './Composer';

/** Every message in the project, agent to agent and with you. You can message any agent from here. */
export function TeamChat({ messages, characters, work, onSend, onOpenTicket }: {
  messages: Message[];
  characters: Character[];
  /** Open work sessions the user can write to on purpose (spec §25). */
  work: { sessionId: number; character: string; ticketId: number }[];
  onSend: (to: string, text: string, mode: 'nudge' | 'redirect', target?: { sessionId: number }) => void;
  onOpenTicket: (id: number) => void;
}) {
  const names = characters.filter((c) => !c.unsupported).map((c) => c.name);
  // A character's name = their chat; "Name · #7 work" = their live work on that ticket.
  const options = names.flatMap((n) => [{ key: n, label: n, to: n, sessionId: undefined as number | undefined },
    ...work.filter((w) => w.character === n).map((w) => ({ key: `${n}:${w.sessionId}`, label: `${n} · #${w.ticketId} work`, to: n, sessionId: w.sessionId }))]);
  const [key, setKey] = useState(names[0] ?? '');
  const [show, setShow] = useState<'all' | 'you'>('all');
  const choice = options.find((o) => o.key === key) ?? options[0];
  const to = choice?.to ?? '';
  const box = useRef<HTMLDivElement>(null);
  const rows = chatRows(messages, show);
  useEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight; }, [messages.length, show]);
  useEffect(() => { if (!options.some((o) => o.key === key) && options[0]) setKey(options[0].key); }, [options.map((o) => o.key).join(), key]);

  return (
    <div className="team-chat">
      <div className="chat-filter segmented" role="group" aria-label="Show">
        <button className={show === 'all' ? 'on' : ''} aria-pressed={show === 'all'} onClick={() => setShow('all')}>All</button>
        <button className={show === 'you' ? 'on' : ''} aria-pressed={show === 'you'} onClick={() => setShow('you')}>With you</button>
      </div>
      <div className="chat-list" ref={box}>
        {rows.length === 0 && <div className="chat-empty-note">{show === 'you' ? 'No messages with you yet. Write to anyone below.' : 'Messages between the crew, and with you, show up here.'}</div>}
        {rows.map((r) => (r.kind === 'day'
          ? <DaySeparator key={r.key} label={r.label} />
          : <ChatMessage key={r.message.id} from={r.message.from} to={r.message.to} at={r.message.at} text={r.message.text} first={r.first}
              tag={r.message.ticketId ? `#${r.message.ticketId}` : undefined} onTag={r.message.ticketId ? () => onOpenTicket(r.message.ticketId!) : undefined} />))}
      </div>
      <Composer running={false} placeholder={choice?.sessionId ? `Message ${to}'s work (Enter to send)` : `Message ${to} (Enter to send)`}
        prefix={<label className="to-pick">To <select value={choice?.key ?? ''} onChange={(e) => setKey(e.target.value)} aria-label="Recipient">{options.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}</select></label>}
        onSend={(t) => onSend(to, t, 'nudge', choice?.sessionId ? { sessionId: choice.sessionId } : undefined)} />
    </div>
  );
}
