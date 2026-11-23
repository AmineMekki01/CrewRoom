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
