import { useEffect, useRef, useState } from 'react';
import type { Character, Message } from '../../../shared/types';
import { Markdown } from './Markdown';
import { Composer } from './Composer';

const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** Every message in the project, agent to agent and with you. You can message any agent from here. */
export function TeamChat({ messages, characters, work, onSend }: {
  messages: Message[];
  characters: Character[];
  /** Open work sessions the user can write to on purpose (spec §25). */
  work: { sessionId: number; character: string; ticketId: number }[];
  onSend: (to: string, text: string, mode: 'nudge' | 'redirect', target?: { sessionId: number }) => void;
}) {
  const names = characters.filter((c) => !c.unsupported).map((c) => c.name);
  // A character's name = their chat; "Name · #7 work" = their live work on that ticket.
  const options = names.flatMap((n) => [{ key: n, label: n, to: n, sessionId: undefined as number | undefined },
    ...work.filter((w) => w.character === n).map((w) => ({ key: `${n}:${w.sessionId}`, label: `${n} · #${w.ticketId} work`, to: n, sessionId: w.sessionId }))]);
  const [key, setKey] = useState(names[0] ?? '');
  const choice = options.find((o) => o.key === key) ?? options[0];
  const to = choice?.to ?? '';
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight; }, [messages.length]);
  useEffect(() => { if (!options.some((o) => o.key === key) && options[0]) setKey(options[0].key); }, [options.map((o) => o.key).join(), key]);

  return (
    <div className="team-chat">
      <div className="chat-list" ref={box}>
        {messages.length === 0 && <div className="note pad">Messages between agents, and with you, show up here.</div>}
        {messages.map((m) => (
          <div key={m.id} className={`chat-msg ${m.from === 'you' ? 'mine' : ''}`}>
            <div className="chat-meta">
              <b>{m.from === 'you' ? 'You' : m.from}</b> → {m.to === 'you' ? 'you' : m.to === 'all' ? 'everyone' : m.to}
              {m.ticketId ? <span className="tid">#{m.ticketId}</span> : null}
              <span className="note">{time(m.at)}</span>
            </div>
            <Markdown text={m.text} />
          </div>
        ))}
      </div>
      <div className="chat-to">
        To <select value={choice?.key ?? ''} onChange={(e) => setKey(e.target.value)} aria-label="Recipient">{options.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}</select>
      </div>
      <Composer running={false} placeholder={choice?.sessionId ? `Message ${to}'s work (Enter to send)` : `Message ${to} (Enter to send)`}
        onSend={(t) => onSend(to, t, 'nudge', choice?.sessionId ? { sessionId: choice.sessionId } : undefined)} />
    </div>
  );
}
