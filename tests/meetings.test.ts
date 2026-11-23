import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { crew } from './harness';

describe('meetings: store and sessions', () => {
  test('a meeting and its messages are stored', async () => {
    const c = await crew();
    const m = c.store.addMeeting({ projectId: c.projectId, title: 'Search rework', kind: 'discuss', host: 'Lea', participants: ['Lea', 'Amine'], maxReplies: 6 });
    expect(m).toMatchObject({ title: 'Search rework', kind: 'discuss', host: 'Lea', participants: ['Lea', 'Amine'], status: 'open', outcome: null, applied: [] });
    c.store.addMeetingMessage({ meetingId: m.id, speaker: 'you', text: 'How should we speed up search?' });
    c.store.addMeetingMessage({ meetingId: m.id, speaker: 'Amine', text: 'Profile first.' });
    expect(c.store.listMeetingMessages(m.id).map((x) => [x.speaker, x.text])).toEqual([['you', 'How should we speed up search?'], ['Amine', 'Profile first.']]);
    c.store.updateMeeting(m.id, { status: 'ended', outcome: { summary: 's', decisions: ['d'], openQuestions: [], actions: [] }, applied: ['decisions'] });
    expect(c.store.getMeeting(m.id)).toMatchObject({ status: 'ended', applied: ['decisions'], outcome: { decisions: ['d'] } });
    expect(c.store.listMeetings(c.projectId).map((x) => x.id)).toEqual([m.id]);
  });

  test('a meeting session is read-only, knows the meeting and runs on the chat model', async () => {
    const c = await crew();
    const m = c.store.addMeeting({ projectId: c.projectId, title: 'Search rework', kind: 'discuss', host: 'Lea', participants: ['Lea', 'Amine'], maxReplies: 6 });
    const s = c.store.createSession({ projectId: c.projectId, character: 'Amine', title: 'Meeting: Search rework', role: 'meeting', cwd: c.proj, meetingId: m.id });
    expect(s.meetingId).toBe(m.id);
    const setup = c.team.sessionSetup(s);
    expect(setup.permissionMode).toBe('default');
    expect(setup.disallowedTools).toEqual(expect.arrayContaining(['Edit', 'Write']));
    expect(setup.codex).toMatchObject({ sandboxMode: 'read-only', writable: [] });
    expect(setup.systemPromptAppend).toContain('## This meeting\nSearch rework (discuss), hosted by Lea. People: Lea (lead, reviewer), Amine (dev), and the user.');
    expect(setup.systemPromptAppend).toContain('@Name');
    c.mgr.send(s.id, 'Your turn.');
    expect(c.opened.at(-1)!.opts.model).toBe('haiku');
  });
});

describe('meetings: the conversation', () => {
  const said = (c: any, id: number) => c.store.listMeetingMessages(id).map((m: any) => `${m.speaker}: ${m.text}`);
  const settle = (c: any, id: number) => vi.waitFor(() => expect(c.team.meetings.busy(id)).toBe(false), { timeout: 3000 });

  test('the person you mention answers, and the host answers when you mention no one', async () => {
    const c = await crew({ autoReply: (who) => `${who} here.` });
    const m = c.team.meetings.start(c.projectId, { title: 'Search', kind: 'free', participants: ['Lea', 'Amine', 'Kai'] });
    expect(m.host).toBe('Lea');
    c.team.meetings.say(m.id, '@Amine where are you on search?');
    await settle(c, m.id);
    c.team.meetings.say(m.id, 'Anyone?');
    await settle(c, m.id);
    expect(said(c, m.id)).toEqual(['you: @Amine where are you on search?', 'Amine: Amine here.', 'you: Anyone?', 'Lea: Lea here.']);
  });

  test('characters can ask each other with @mentions until the reply limit', async () => {
    const c = await crew({ autoReply: (who) => (who === 'Lea' ? '@Amine what do you think?' : '@Lea and you?') });
    const m = c.team.meetings.start(c.projectId, { title: 'Loop', kind: 'free', participants: ['Lea', 'Amine'], maxReplies: 3 });
    c.team.meetings.say(m.id, 'Thoughts?');
    await settle(c, m.id);
    const lines = said(c, m.id);
    expect(lines.filter((l: string) => !l.startsWith('you') && !l.startsWith('Crewroom'))).toHaveLength(3);
    expect(lines.at(-1)).toBe('Crewroom: Reply limit reached: write to continue.');
  });

  test('mentions of people not in the meeting are ignored', async () => {
    const c = await crew({ autoReply: (who) => `${who}: ask @Nora and @you` });
    const m = c.team.meetings.start(c.projectId, { title: 'x', kind: 'free', participants: ['Lea', 'Amine'] });
    c.team.meetings.say(m.id, '@Amine hi');
    await settle(c, m.id);
    expect(said(c, m.id)).toEqual(['you: @Amine hi', 'Amine: Amine: ask @Nora and @you']);
  });

  test("a progress meeting opens with everyone's update", async () => {
    const c = await crew({ autoReply: (who, text) => (text.includes('Your update') ? `${who}: all good.` : 'ok') });
    const m = c.team.meetings.start(c.projectId, { title: 'Weekly', kind: 'progress', participants: ['Amine', 'Nora'] });
    await settle(c, m.id);
    expect(said(c, m.id)).toEqual(['Amine: Amine: all good.', 'Nora: Nora: all good.']);
  });

  test('a failing turn is noted and the meeting moves on', async () => {
    const c = await crew({ autoReply: (who) => (who === 'Kai' ? null : `${who} ok`) });
    const m = c.team.meetings.start(c.projectId, { title: 'x', kind: 'free', participants: ['Lea', 'Kai', 'Amine'] });
    c.team.meetings.say(m.id, '@Kai @Amine status?');
    await settle(c, m.id);
    expect(said(c, m.id)).toEqual(['you: @Kai @Amine status?', "Crewroom: Kai can't answer right now: boom", 'Amine: Amine ok']);
  });

  test('your messages during a turn wait their turn', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const c = await crew({ autoReply: async (who, text) => { if (text.includes('first')) await gate; return `${who} got it`; } });
    const m = c.team.meetings.start(c.projectId, { title: 'x', kind: 'free', participants: ['Lea', 'Amine'] });
    c.team.meetings.say(m.id, '@Amine first');
    c.team.meetings.say(m.id, '@Lea second');
    release();
    await settle(c, m.id);
    // Your message shows at once; its answer waits for the one in progress.
    expect(said(c, m.id)).toEqual(['you: @Amine first', 'you: @Lea second', 'Amine: Amine got it', 'Lea: Lea got it']);
  });
});

describe('meetings: wrap up', () => {
  test('wrap up asks the host, and end_meeting stores the outcome and posts the summary', async () => {
    const { handlers } = await import('../src/core/teamTools');
    let c: any;
    const outcome = { summary: 'We profile search before changing it.', decisions: ['Profile first'], open_questions: ['Index size?'],
      actions: [{ kind: 'ticket', title: 'Profile search', detail: 'Measure one query with 500 notes.', assignee: 'Amine' }] };
    c = await crew({ autoReply: async (who, text) => {
      if (who === 'Lea' && text.includes('Wrap up the meeting now')) {
        const s = c.store.listSessions(c.projectId).find((x: any) => x.role === 'meeting' && x.character === 'Lea');
        const out = await handlers.end_meeting({ team: c.team, sessionId: s.id, character: 'Lea', role: 'meeting', projectId: c.projectId, ticketId: null }, outcome);
        return out;
      }
      return `${who} here.`;
    } });
    const m = c.team.meetings.start(c.projectId, { title: 'Search', kind: 'free', participants: ['Lea', 'Amine'] });
    c.team.meetings.say(m.id, '@Amine @Lea hi all');
    await vi.waitFor(() => expect(c.team.meetings.busy(m.id)).toBe(false));
    c.team.meetings.wrapUp(m.id);
    await vi.waitFor(() => expect(c.store.getMeeting(m.id).status).toBe('ended'));
    const after = c.store.getMeeting(m.id);
    expect(after.outcome).toEqual({ summary: 'We profile search before changing it.', decisions: ['Profile first'], openQuestions: ['Index size?'],
      actions: [{ kind: 'ticket', title: 'Profile search', detail: 'Measure one query with 500 notes.', assignee: 'Amine' }] });
    expect(c.store.listMeetingMessages(m.id).some((x: any) => x.speaker === 'Lea' && x.text.startsWith('Outcome: We profile search'))).toBe(true);
    // The host's words after end_meeting aren't posted again: the outcome says it.
    expect(c.store.listMeetingMessages(m.id).at(-1).text).toMatch(/^Outcome: /);
    expect(c.store.listMessages(c.projectId).some((x: any) => x.from === 'Lea' && x.to === 'you' && x.text.includes('Meeting "Search": We profile search'))).toBe(true);
    // Only the host can end it.
    const amineS = c.store.listSessions(c.projectId).find((x: any) => x.role === 'meeting' && x.character === 'Amine');
    expect(await handlers.end_meeting({ team: c.team, sessionId: amineS.id, character: 'Amine', role: 'meeting', projectId: c.projectId, ticketId: null }, outcome)).toMatch(/^Error: only the host/);
  });
});

describe('meetings: keep what you choose', () => {
  const ended = (c: any, actions: any[]) => {
    const m = c.store.addMeeting({ projectId: c.projectId, title: 'Search', kind: 'discuss', host: 'Lea', participants: ['Lea', 'Amine', 'Nora'], maxReplies: 6 });
    return c.store.updateMeeting(m.id, { status: 'ended', outcome: { summary: 'We profile search first.', decisions: ['Profile before changing search', 'Keep one file'], openQuestions: [], actions } });
  };

  test('tickets and decisions you tick are created once', async () => {
    const c = await crew();
    const m = ended(c, [{ kind: 'ticket', title: 'Profile search', detail: 'Measure one query with 500 notes.', assignee: 'Nora' }, { kind: 'ticket', title: 'Not kept', detail: 'x' }]);
    c.team.applyMeeting(m.id, { tickets: [0], plan: false, decisions: true, help: [] });
    c.team.applyMeeting(m.id, { tickets: [0], plan: false, decisions: true, help: [] });
    const tickets = c.store.listTickets(c.projectId);
    expect(tickets.map((t: any) => [t.title, t.status, t.origin, t.assignee])).toEqual([['Profile search', 'planned', 'meeting', 'Nora']]);
    expect(c.team.memory.listNotes({ projectId: c.projectId, scope: 'project' }).map((n: any) => n.text).sort()).toEqual(['Keep one file', 'Profile before changing search']);
    expect(c.store.getMeeting(m.id)!.applied.sort()).toEqual(['decisions', 'ticket:0']);
  });

  test('a help request reaches the right live work, labelled as from the meeting', async () => {
    const c = await crew();
    const { a, amine } = await c.twoDevs();
    const m = ended(c, [{ kind: 'help', title: 'Nora helps with tests', detail: 'Nora will pair on the failing search tests.', helper: 'Nora', ticket: a.id }]);
    c.team.applyMeeting(m.id, { tickets: [], plan: false, decisions: false, help: [0] });
    expect(amine.send).toHaveBeenLastCalledWith('Message from the meeting "Search": Nora will pair on the failing search tests.');
  });

  test('starting a plan from the meeting gives the lead its summary', async () => {
    const c = await crew();
    const m = ended(c, [{ kind: 'ticket', title: 'Profile search', detail: 'Measure one query.' }]);
    c.team.applyMeeting(m.id, { tickets: [], plan: true, decisions: false, help: [] });
    const lead = c.store.listSessions(c.projectId).find((s: any) => s.role === 'lead')!;
    expect(lead.character).toBe('Lea');
    const prompt = c.opened.at(-1)!.send.mock.calls[0][0] as string;
    expect(prompt).toContain('From the meeting "Search"');
    expect(prompt).toContain('We profile search first.');
    expect(prompt).toContain('- Profile search: Measure one query.');
  });
});
