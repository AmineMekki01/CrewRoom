import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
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
