import type { Character, PermissionRequest, Session, StoredEvent } from '../../../shared/types';
import { Avatar } from './Avatar';
import { SessionView } from './SessionView';
import { Composer } from './Composer';

/** The chief (spec 2026-12-02): one chat with the character who knows every project. */
export function ChiefView({ chief, session, events, permissions, onStart, onCrew }: {
  chief: Character | undefined; session: Session | null; events: StoredEvent[]; permissions: PermissionRequest[];
  onStart: (text: string) => void; onCrew: () => void;
}) {
  if (!chief) {
    return (
      <div className="empty">
        <div>Give one character the chief role and you can ask them anything about every project: what happened, why, and who did it.</div>
        <button className="primary" onClick={onCrew}>Open the crew</button>
      </div>
    );
  }
  return (
    <div className="character">
      <div className="character-top">
        <div className="character-head">
          <span className="avatar-lg"><Avatar name={chief.name} /></span>
          <div className="grow">
            <h1>{chief.name}</h1>
            <div className="note">Knows every project. Reads only; asks the crew when needed.</div>
          </div>
        </div>
      </div>
      <div className="character-body">
        <div className="character-chat">
          {session ? <SessionView session={session} events={events} permissions={permissions} takenOver={false} onTakeOver={() => undefined} hideTakeOver />
            : (
              <div className="chat-empty">
                <div className="empty">Ask about any project, now or long ago: why something was built a certain way, what went wrong on a ticket, what someone is stuck on. {chief.name} cites where each answer comes from.</div>
                <div className="chat-start"><Composer running={false} placeholder={`Ask ${chief.name} (Enter to send)`} onSend={onStart} /></div>
              </div>
            )}
        </div>
      </div>
    </div>
  );
}
