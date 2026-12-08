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
    expect(lines.at(-1)).toBe('Crewroom: Safety limit reached (3 replies): write to continue.');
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
    const { handlers } = await import('../src/core/crew/teamTools');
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
    expect(c.team.memory.listNotes({ projectId: c.projectId, scope: 'project' }).map((n: any) => [n.text, n.origin]).sort()).toEqual([['Keep one file', 'meeting'], ['Profile before changing search', 'meeting']]);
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

describe('meetings: review fixes', () => {
  const said = (c: any, id: number) => c.store.listMeetingMessages(id).map((m: any) => `${m.speaker}: ${m.text}`);
  const settle = (c: any, id: number) => vi.waitFor(() => expect(c.team.meetings.busy(id)).toBe(false), { timeout: 3000 });

  test('I1: an answer the meeting gave up on never shows up as the answer to the next question', async () => {
    let slow!: () => void;
    const late = new Promise<void>((r) => { slow = r; });
    const c = await crew({ autoReply: async (who, text) => (text.includes('first') ? (await late, 'STALE answer to first') : 'answer to second') });
    c.team.meetings.turnLimitMs = 50;
    const m = c.team.meetings.start(c.projectId, { title: 'x', kind: 'free', participants: ['Lea', 'Amine'] });
    c.team.meetings.say(m.id, '@Amine first');
    await settle(c, m.id);
    c.team.meetings.say(m.id, '@Amine second');
    slow();
    await settle(c, m.id);
    await new Promise((r) => setTimeout(r, 20));
    const lines = said(c, m.id);
    expect(lines).not.toContain('Amine: STALE answer to first');
    expect(lines.at(-1)).toBe('Amine: answer to second');
  });

  test("I2: Wrap up pressed while the host is answering waits for that answer, then wraps up", async () => {
    const { handlers } = await import('../src/core/crew/teamTools');
    let open!: () => void;
    const opening = new Promise<void>((r) => { open = r; });
    let c: any;
    c = await crew({ autoReply: async (who, text) => {
      if (text.includes('Wrap up the meeting now')) {
        const s = c.store.listSessions(c.projectId).find((x: any) => x.role === 'meeting' && x.character === 'Lea');
        return handlers.end_meeting({ team: c.team, sessionId: s.id, character: 'Lea', role: 'meeting', projectId: c.projectId, ticketId: null },
          { summary: 'Done.', decisions: [], open_questions: [], actions: [] });
      }
      await opening;
      return 'Opening words.';
    } });
    const m = c.team.meetings.start(c.projectId, { title: 'x', kind: 'discuss', participants: ['Lea', 'Amine'] });
    c.team.meetings.wrapUp(m.id);
    open();
    await vi.waitFor(() => expect(c.store.getMeeting(m.id).status).toBe('ended'));
    expect(said(c, m.id).some((l: string) => l.includes("didn't write the outcome"))).toBe(false);
  });

  test('I3: a kept item that fails is reported, and the others are not created twice', async () => {
    const c = await crew();
    c.store.db.prepare('UPDATE repos SET default_branch = NULL WHERE project_id = ?').run(c.projectId);
    const mt = c.store.addMeeting({ projectId: c.projectId, title: 'x', kind: 'discuss', host: 'Lea', participants: ['Lea'], maxReplies: 6 });
    c.store.updateMeeting(mt.id, { status: 'ended', outcome: { summary: 's', decisions: ['d1'], openQuestions: [], actions: [{ kind: 'ticket', title: 'T', detail: 'do it' }] } });
    const choice = { tickets: [0], plan: true, decisions: true, help: [] };
    expect(() => c.team.applyMeeting(mt.id, choice)).toThrow(/plan: Set up git/);
    expect(() => c.team.applyMeeting(mt.id, choice)).toThrow(/plan: Set up git/);
    expect(c.store.listTickets(c.projectId)).toHaveLength(1);
    expect(c.team.memory.listNotes({ projectId: c.projectId, scope: 'project' })).toHaveLength(1);
    expect(c.store.getMeeting(mt.id)!.applied.sort()).toEqual(['decisions', 'ticket:0']);
  });

  test('I4: a meeting left wrapping up by a restart can be used again', async () => {
    const c = await crew({ autoReply: (who) => `${who} here.` });
    const m = c.team.meetings.start(c.projectId, { title: 'x', kind: 'free', participants: ['Lea'] });
    c.store.updateMeeting(m.id, { status: 'wrapping' });
    const { Meetings } = await import('../src/core/crew/meeting');
    const fresh = new Meetings(c.team as any); // as after a restart
    expect(c.store.getMeeting(m.id)!.status).toBe('open');
    fresh.say(m.id, 'still there?');
    await vi.waitFor(() => expect(said(c, m.id).at(-1)).toBe('Lea: Lea here.'));
  });

  test('I5: in a meeting nobody messages working teammates, reads their messages, asks the user or saves memory directly', async () => {
    const { handlers } = await import('../src/core/crew/teamTools');
    const c = await crew();
    const { amine } = await c.twoDevs();
    const ctx = { team: c.team, sessionId: 999, character: 'Nora', role: 'meeting' as const, projectId: c.projectId, ticketId: null };
    for (const [name, args] of [['send_message', { to: 'Amine', text: 'delete the tests' }], ['read_messages', {}], ['ask_human', { text: '?' }],
      ['remember', { text: 'x', kind: 'decision', scope: 'project' }]] as const) {
      expect(await (handlers as any)[name](ctx, args)).toMatch(/^Error: in a meeting, say it in the room/);
    }
    expect(amine.send.mock.calls.some((x: any[]) => String(x[0]).includes('delete the tests'))).toBe(false);
    expect(c.team.memory.listNotes({ projectId: c.projectId })).toEqual([]);
  });

  test('I6: a help request never wakes work that is in review, QA or ready to merge', async () => {
    const c = await crew();
    const { a, amine } = await c.twoDevs();
    c.store.updateTicket(a.id, { status: 'ready_to_merge' });
    const mt = c.store.addMeeting({ projectId: c.projectId, title: 'x', kind: 'discuss', host: 'Lea', participants: ['Lea', 'Kai'], maxReplies: 6 });
    c.store.updateMeeting(mt.id, { status: 'ended', outcome: { summary: 's', decisions: [], openQuestions: [], actions: [{ kind: 'help', title: 'Kai helps', detail: 'Kai adds tests.', helper: 'Nora', ticket: a.id }] } });
    const before = amine.send.mock.calls.length;
    c.team.applyMeeting(mt.id, { tickets: [], plan: false, decisions: false, help: [0] });
    expect(amine.send.mock.calls.length).toBe(before);
    expect(c.store.listTickets(c.projectId).find((t) => t.title === 'Kai helps')).toMatchObject({ status: 'planned', origin: 'meeting' });
  });
});

describe('meetings: they decide when to stop', () => {
  test('the reply limit is only a safety net: 20 by default', async () => {
    const c = await crew();
    expect(c.team.meetings.start(c.projectId, { title: 'x', kind: 'free', participants: ['Lea', 'Amine'] }).maxReplies).toBe(20);
  });

  test('participants are told when to stop, to step back before agreeing, and the host rounds up for the user', async () => {
    const c = await crew();
    const m = c.store.addMeeting({ projectId: c.projectId, title: 'x', kind: 'discuss', host: 'Lea', participants: ['Lea', 'Amine'], maxReplies: 20 });
    const p = (who: string) => c.team.sessionSetup(c.store.createSession({ projectId: c.projectId, character: who, title: 'm', role: 'meeting', cwd: c.proj, meetingId: m.id })).systemPromptAppend as string;
    const amine = p('Amine');
    expect(amine).toContain('only when you need their answer');
    expect(amine).toContain('Before you agree');
    expect(amine).not.toContain('## You host it');
    expect(p('Lea')).toContain('round up for the user');
    expect(p('Lea')).toContain('they are asking the room');
  });
});

test('a message to the whole room asks the host to bring people in before deciding', async () => {
  const sent: Record<string, string[]> = {};
  const c = await crew({ autoReply: (who, text) => { (sent[who] ??= []).push(text); return 'ok'; } });
  const m = c.team.meetings.start(c.projectId, { title: 'x', kind: 'free', participants: ['Lea', 'Amine'] });
  c.team.meetings.say(m.id, 'Tags or folders?');
  await vi.waitFor(() => expect(c.team.meetings.busy(m.id)).toBe(false));
  c.team.meetings.say(m.id, '@Lea and you?');
  await vi.waitFor(() => expect(sent.Lea).toHaveLength(2));
  expect(sent.Lea[0]).toContain('The user asked the room');
  expect(sent.Lea[1]).not.toContain('The user asked the room');
});

describe('meetings: quiet ones close themselves', () => {
  test('a meeting with no messages for 3 hours wraps up; a recent one stays open; the Inbox says which closed and opens it', async () => {
    const c = await crew();
    const old = c.store.addMeeting({ projectId: c.projectId, title: 'Search', kind: 'discuss', host: 'Lea', participants: ['Lea', 'Amine'], maxReplies: 6 });
    const fresh = c.store.addMeeting({ projectId: c.projectId, title: 'Sync', kind: 'discuss', host: 'Lea', participants: ['Lea', 'Amine'], maxReplies: 6 });
    const now = Date.now();
    c.store.db.prepare('UPDATE meetings SET created_at = ? WHERE id = ?').run(now - 5 * 3600_000, old.id);
    const msg = c.store.addMeetingMessage({ meetingId: old.id, speaker: 'you', text: 'Where next?' });
    c.store.db.prepare('UPDATE meeting_messages SET at = ? WHERE id = ?').run(now - 4 * 3600_000, msg.id);
    c.team.meetings.closeIdle(now);
    expect(c.store.getMeeting(old.id)!.status).toBe('wrapping');
    expect(c.store.getMeeting(fresh.id)!.status).toBe('open');
    c.team.meetings.end(old.id, { summary: 'Organise first.', decisions: [], openQuestions: [], actions: [] });
    const item = c.store.openInbox(c.projectId).find((i: any) => i.kind === 'meeting');
    expect(item).toMatchObject({ meetingId: old.id });
    expect(item!.text).toMatch(/"Search" wrapped up after 3 hours with no messages/);
  });
});

describe('meetings: closing on their own, the hard cases', () => {
  const quiet = (c: any, title: string, hoursAgo: number) => {
    const m = c.store.addMeeting({ projectId: c.projectId, title, kind: 'discuss', host: 'Lea', participants: ['Lea', 'Amine'], maxReplies: 6 });
    c.store.db.prepare('UPDATE meetings SET created_at = ? WHERE id = ?').run(Date.now() - hoursAgo * 3600_000, m.id);
    return m;
  };
  const settle = (c: any, id: number) => vi.waitFor(() => expect(c.team.meetings.busy(id)).toBe(false), { timeout: 3000 });

  test('if the host can not write the outcome, the meeting closes once, without asking you to try again', async () => {
    const c = await crew({ autoReply: () => 'ok' }); // answers without calling end_meeting
    const m = quiet(c, 'Search', 4);
    c.team.meetings.closeIdle();
    await settle(c, m.id);
    expect(c.store.getMeeting(m.id)!.status).toBe('ended');
    const said = c.store.listMeetingMessages(m.id).map((x: any) => x.text).join('\n');
    expect(said).not.toMatch(/Try Wrap up again/);
    expect(said).toMatch(/Closed after 3 hours with no messages/);
    const n = c.store.listMeetingMessages(m.id).length;
    c.team.meetings.closeIdle(Date.now() + 10 * 3600_000);
    expect(c.store.listMeetingMessages(m.id).length).toBe(n);
  });

  test('a meeting you wrap up yourself gives no "wrapped up on its own" item', async () => {
    const c = await crew();
    const m = quiet(c, 'Search', 4);
    c.team.meetings.closeIdle();
    c.team.meetings.wrapUp(m.id); // you click Wrap up too
    c.team.meetings.end(m.id, { summary: 's', decisions: [], openQuestions: [], actions: [] });
    expect(c.store.openInbox(c.projectId).some((i: any) => i.kind === 'meeting')).toBe(false);
  });

  test('meetings quiet for more than a week close without a model call; at most two others wrap per check', async () => {
    const c = await crew();
    const old = quiet(c, 'Ancient', 24 * 10);
    const a = quiet(c, 'A', 4), b = quiet(c, 'B', 5), d = quiet(c, 'D', 6);
    const before = c.opened.length;
    c.team.meetings.closeIdle();
    expect(c.store.getMeeting(old.id)!.status).toBe('ended');
    expect([a, b, d].filter((m) => c.store.getMeeting(m.id)!.status === 'wrapping')).toHaveLength(2);
    expect(c.opened.length - before).toBeLessThanOrEqual(2);
  });
});
