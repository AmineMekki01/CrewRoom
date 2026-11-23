import { useEffect, useState } from 'react';
import type { Character, PermissionRequest, Project, Role, Session, StoredEvent, TimelineItem } from '../../../shared/types';
import { Avatar } from './Avatar';
import { SessionView } from './SessionView';
import { Composer } from './Composer';
import { modelName, useModels } from './SettingsView';
import { swarm } from '../api';

const ROLE: Record<TimelineItem['role'], string> = { dev: 'built', reviewer: 'reviewed', qa: 'tested', designer: 'designed' };
const STATUS: Record<string, string> = {
  approved: 'queued', in_design: 'in design', in_progress: 'in progress', in_review: 'in review', in_design_check: 'in design check', in_qa: 'in QA', ready_to_merge: 'ready to merge',
  changes_needed: 'changes needed', blocked: 'blocked', merged: 'merged',
};
const day = (ms: number) => new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });

/** A character (spec §25): their work, built from Crewroom's records, and a chat with them. */
export function CharacterView({ project, character, chat, events, permissions, onOpenSession, onOpenTicket, onStartChat }: {
  project: Project; character: Character; chat: Session | undefined; events: StoredEvent[]; permissions: PermissionRequest[];
  onOpenSession: (id: number) => void; onOpenTicket: (id: number) => void; onStartChat: (text: string) => void;
}) {
  const models = useModels();
  const [data, setData] = useState<{ items: TimelineItem[]; running: { sessionId: number; title: string; role: Role }[] }>({ items: [], running: [] });
  useEffect(() => {
    const load = () => swarm.characterTimeline(project.id, character.name).then(setData);
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [project.id, character.name]);

  return (
    <div className="character">
      <aside className="character-work">
        <div className="character-head">
          <Avatar name={character.name} />
          <div>
            <div className="title">{character.name}</div>
            <div className="note">{character.roles.join(', ')} · {character.tool === 'codex' ? 'Codex' : 'Claude Code'}{character.model ? ` ${modelName(models[character.tool === 'codex' ? 'codex' : 'claude-code'], character.model)}` : ''}</div>
          </div>
        </div>
        {data.running.length > 0 && (
          <section>
            <h2 className="memory-h2">Working now</h2>
            {data.running.map((r) => (
              <button key={r.sessionId} className="timeline-row live" onClick={() => onOpenSession(r.sessionId)}>
                <span className="dot running" /> <span className="t">{r.title}</span>
              </button>
            ))}
          </section>
        )}
        <section>
          <h2 className="memory-h2">Work</h2>
          {data.items.length === 0 && <p className="note">No tickets yet in {project.name}.</p>}
          {data.items.map((i) => (
            <button key={`${i.ticketId}-${i.role}`} className="timeline-row" onClick={() => onOpenTicket(i.ticketId)}>
              <span className="t">#{i.ticketId} {i.title}</span>
              <span className="note">{ROLE[i.role]} · {STATUS[i.status] ?? i.status}{i.pr ? ` · PR ${i.pr}` : ''} · {day(i.updatedAt)}</span>
              {i.result && <span className={`note result ${/approved|QA (\d+)\/\1/.test(i.result) ? 'ok' : ''}`}>{i.result}</span>}
            </button>
          ))}
        </section>
      </aside>
      <div className="character-chat">
        {chat ? <SessionView session={chat} events={events} permissions={permissions} takenOver={false} onTakeOver={() => undefined} hideTakeOver />
          : (
            <div className="chat-empty">
              <div className="empty">Ask what {character.name} worked on, or talk through an idea. They only read here; agreed work becomes a ticket for you to approve.</div>
              <div className="chat-start"><Composer running={false} placeholder={`Message ${character.name} (Enter to send)`} onSend={onStartChat} /></div>
            </div>
          )}
      </div>
    </div>
  );
}
