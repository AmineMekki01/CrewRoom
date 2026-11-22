import { useEffect, useRef, useState } from 'react';
import type { Character, Message } from '../../../shared/types';
import { Markdown } from './Markdown';
import { Composer } from './Composer';

const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** Every message in the project, agent to agent and with you. You can message any agent from here. */
export function TeamChat({ messages, characters, onSend }: {
  messages: Message[];
  characters: Character[];
  onSend: (to: string, text: string, mode: 'nudge' | 'redirect') => void;
}) {
  const names = characters.filter((c) => !c.unsupported).map((c) => c.name);
  const [to, setTo] = useState(names[0] ?? '');
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight; }, [messages.length]);
  useEffect(() => { if (!names.includes(to) && names[0]) setTo(names[0]); }, [names.join(), to]);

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
        To <select value={to} onChange={(e) => setTo(e.target.value)} aria-label="Recipient">{names.map((n) => <option key={n}>{n}</option>)}</select>
      </div>
      <Composer running={false} placeholder={`Message ${to} (Enter to send)`} onSend={(t) => onSend(to, t, 'nudge')} />
    </div>
  );
}
