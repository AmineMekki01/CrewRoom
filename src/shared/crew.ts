import type { Provider, Role, Session, Ticket } from './types';

/** How the user is named in messages and inbox items. */
export const USER = 'you';
/** The address of a message to the whole crew. */
export const BROADCAST = 'all';

export type CrewState = 'working' | 'waiting' | 'idle';
export interface CrewStatus { state: CrewState; doing: string; sessionId: number | null }

const VERB: Partial<Record<Role, string>> = { dev: 'Building', reviewer: 'Reviewing', qa: 'Testing', designer: 'Designing', helper: 'Helping on', lead: 'Planning', ideator: 'Thinking about' };
/** The verb alone, when there's no ticket to name. */
const ALONE: Partial<Record<Role, string>> = { helper: 'Helping', ideator: 'Thinking' };
const LIVE: Role[] = ['dev', 'reviewer', 'qa', 'designer', 'helper', 'lead', 'ideator'];

/**
 * What each character is doing now, from their sessions: working, waiting, or free. Chats and meetings don't count.
 * `asking`: sessions with a question or permission open for the user; only those are "waiting for you" (a session also
 * waits when every account is full).
 */
export function crewStatus(names: string[], sessions: Session[], asking: Set<number> = new Set()): Record<string, CrewStatus> {
  const out: Record<string, CrewStatus> = {};
  for (const name of names) {
    const mine = sessions.filter((s) => s.character === name && LIVE.includes(s.role));
    // Ticket work before plans, then the newest.
    const pick = (status: Session['status']) => mine.filter((s) => s.status === status)
      .sort((a, b) => Number(b.ticketId != null) - Number(a.ticketId != null) || b.updatedAt - a.updatedAt)[0];
    const on = (s: Session) => (s.ticketId != null ? ` #${s.ticketId}` : '');
    const waiting = pick('waiting');
    const running = pick('running');
    out[name] = running ? { state: 'working', doing: running.ticketId != null ? `${VERB[running.role] ?? 'Working'}${on(running)}` : ALONE[running.role] ?? VERB[running.role] ?? 'Working', sessionId: running.id }
      : waiting ? { state: 'waiting', doing: `${asking.has(waiting.id) ? 'Waiting for you' : 'Waiting'}${waiting.ticketId != null ? ` on #${waiting.ticketId}` : ''}`, sessionId: waiting.id }
        : { state: 'idle', doing: 'Free', sessionId: null };
  }
  return out;
}

export interface ActivityGroup { ticketId: number | null; title: string; status: Ticket['status'] | null; sessions: Session[] }

/** Sessions grouped by ticket, most recent group first; plans and loose sessions last. `running` keeps only live ones. */
export function activityGroups(sessions: Session[], tickets: Ticket[], running: boolean): ActivityGroup[] {
  const work = sessions.filter((s) => s.role !== 'chat' && s.role !== 'meeting' && (!running || s.status === 'running' || s.status === 'waiting'))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const groups = new Map<number | null, ActivityGroup>();
  for (const s of work) {
    const t = s.ticketId != null ? tickets.find((x) => x.id === s.ticketId) : undefined;
    const key = t ? t.id : null;
    if (!groups.has(key)) groups.set(key, { ticketId: key, title: t ? t.title : 'Plans and other sessions', status: t?.status ?? null, sessions: [] });
    groups.get(key)!.sessions.push(s);
  }
  return [...groups.values()].sort((a, b) => Number(a.ticketId == null) - Number(b.ticketId == null));
}

export interface Template { id: string; name: string; blurb: string; roles: string[]; tool: Provider; model?: string; personality: string }

/** Starting points for a new character: everything but the name. `{name}` in the personality becomes the name. */
export const TEMPLATES: Template[] = [
  { id: 'dev', name: 'Careful developer', roles: ['dev'], tool: 'claude-code', model: 'sonnet', blurb: 'Small changes, a failing test first, runs the app before saying done.',
    personality: '{name} is a careful developer. Explains the plan in one line, keeps changes small, writes a failing test first, and runs the app and the tests before saying something is done.' },
  { id: 'reviewer', name: 'Strict reviewer', roles: ['reviewer'], tool: 'claude-code', model: 'opus', blurb: 'Reads every line, asks for tests, pushes back when something is unclear.',
    personality: '{name} reviews strictly: reads every changed line, asks for tests that prove the change, and pushes back clearly when something is wrong or unclear. Approves only what they would ship.' },
  { id: 'qa', name: 'Hands-on QA', roles: ['qa'], tool: 'claude-code', model: 'sonnet', blurb: 'Uses the app like a person: every criterion, then the edge cases.',
    personality: '{name} tests like a real person: every acceptance criterion in the browser, then empty input, long text, repeated actions and reloads. Reports exactly what passed and what failed, with steps.' },
  { id: 'designer', name: 'Product designer', roles: ['designer'], tool: 'claude-code', model: 'sonnet', blurb: 'Writes the design brief and checks what users see.',
    personality: '{name} designs for the people using the app: writes a short, concrete brief before the work and checks the result at real screen sizes, in light and dark.' },
  { id: 'lead', name: 'Tech lead', roles: ['lead', 'reviewer'], tool: 'claude-code', model: 'opus', blurb: 'Plans small tickets with clear acceptance criteria.',
    personality: '{name} plans work into small tickets with clear acceptance criteria, keeps scope tight, and reviews with the whole codebase in mind.' },
  { id: 'blank', name: 'Blank', roles: ['dev'], tool: 'claude-code', blurb: 'Start from nothing and write the personality yourself.', personality: '' },
];

/** A new character's fields from a template. */
export function fromTemplate(id: string, name: string): { name: string; roles: string[]; tool: Provider; model?: string; personality: string } {
  const t = TEMPLATES.find((x) => x.id === id) ?? TEMPLATES[TEMPLATES.length - 1];
  return { name, roles: [...t.roles], tool: t.tool, model: t.model, personality: t.personality.replaceAll('{name}', name.trim()) };
}
