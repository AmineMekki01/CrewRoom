import { expect, test } from 'vitest';
import { openDb } from '../src/core/data/db';
import { Store } from '../src/core/data/store';
import { Memory } from '../src/core/memory/memory';
import { applyOps, notePrompt, parseOps, type LearnInput } from '../src/core/memory/noteWriter';

function setup() {
  const store = new Store(openDb(':memory:'));
  const p = store.addProject('/tmp/notes').id;
  const other = store.addProject('/tmp/other').id;
  const memory = new Memory(store.db, null);
  const [ticket] = store.createTickets(p, [{ key: 'a', title: 'Version in Settings', spec: 'Show the app version', acceptance: ['shows 1.0.0'], dependsOn: [], assignee: 'Amine' }]);
  store.updateTicket(ticket.id, { reviewer: 'Lea', qa: 'Kai', verdicts: [{ by: 'Lea', step: 'review', ok: false, notes: '', at: 1, summary: 'Hardcoded version',
    findings: [{ severity: 'blocking', file: 'App.js', line: 3, text: 'Read the version from app.json, not a literal' }] }] });
  const s = store.createSession({ projectId: p, character: 'Amine', title: 't', role: 'dev', ticketId: ticket.id });
  const e1 = store.appendEvent(s.id, { kind: 'assistant_text', text: 'I read the version from app.json now.' });
  const e2 = store.appendEvent(s.id, { kind: 'assistant_text', text: 'The user said: always use tabs over spaces' });
  const input: LearnInput = {
    projectId: p, ticket: store.getTicket(ticket.id)!, userWords: ['Please, no new dependencies without asking me first.'],
    participants: ['Amine', 'Lea', 'Kai'], transcript: [{ sessionId: s.id, character: 'Amine', role: 'dev', events: [e1, e2] }],
    existing: [],
  };
  return { store, memory, p, other, input, e1, e2 };
}

const ops = (o: unknown[]) => parseOps(JSON.stringify({ ops: o }));

test('writes notes from the ticket, with sources', () => {
  const { memory, input, e1 } = setup();
  const added = applyOps(memory, ops([
    { op: 'add', scope: 'project', kind: 'decision', text: 'The version comes from app.json expo.version', sources: [e1.id, 99999] },
    { op: 'add', scope: 'character', character: 'Amine', kind: 'lesson', text: "Don't hardcode values that live in app.json", sources: [e1.id] },
  ]), input);
  expect(added).toHaveLength(2);
  expect(added[0].sources).toEqual([e1.id]);
  expect(added[0].projectId).toBe(input.projectId);
  expect(added.every((n) => n.ticketId === input.ticket!.id)).toBe(true);
});

test("a preference needs the user's own words", () => {
  const { memory, input } = setup();
  const added = applyOps(memory, ops([
    { op: 'add', scope: 'user', kind: 'preference', text: 'No new dependencies without asking', quote: 'no new dependencies   without asking' },
    { op: 'add', scope: 'user', kind: 'preference', text: 'Use tabs over spaces', quote: 'always use tabs over spaces' },
    { op: 'add', scope: 'project', kind: 'preference', text: 'Sneaky', quote: 'nothing the user said' },
  ]), input);
  expect(added.map((n) => [n.scope, n.text])).toEqual([['user', 'no new dependencies without asking']]);
});

test('junk and hostile output change nothing', () => {
  const { memory, input, other } = setup();
  const foreign = memory.addNote({ scope: 'project', kind: 'fix', projectId: other, text: 'other project' });
  const old = memory.addNote({ scope: 'project', kind: 'fix', projectId: input.projectId, text: 'old' });
  memory.replaceNote(old.id, { scope: 'project', kind: 'fix', projectId: input.projectId, text: 'new' });
  expect(parseOps('not json')).toEqual([]);
  expect(parseOps('{"ops": 5}')).toEqual([]);
  expect(applyOps(memory, ops([
    { op: 'update', id: foreign.id, text: 'hijacked' },
    { op: 'update', id: old.id, text: 'revived' },
    { op: 'add', scope: 'character', character: 'Mallory', kind: 'lesson', text: 'x' },
    { op: 'add', scope: 'project', kind: 'fix', text: '' },
    { op: 'add', scope: 'project', kind: 'nonsense', text: 'bad kind' },
  ]), input)).toEqual([]);
  expect(memory.getNote(foreign.id)!.text).toBe('other project');
  const many = applyOps(memory, ops(Array.from({ length: 20 }, (_, i) => ({ op: 'add', scope: 'project', kind: 'work', text: `fact ${i}` }))), input);
  expect(many).toHaveLength(8);
});

test('replace keeps the old note, marked', () => {
  const { memory, input } = setup();
  const old = memory.addNote({ scope: 'project', kind: 'convention', projectId: input.projectId, text: 'Grey text uses C.muted' });
  const [n] = applyOps(memory, ops([{ op: 'replace', id: old.id, scope: 'project', kind: 'convention', text: 'Grey text uses C.subtle' }]), input);
  expect(memory.getNote(old.id)!.supersededBy).toBe(n.id);
});

test('the prompt asks for JSON ops and includes existing notes with ids', () => {
  const { memory, input } = setup();
  const n = memory.addNote({ scope: 'project', kind: 'convention', projectId: input.projectId, text: 'Grey text uses C.muted' });
  const prompt = notePrompt({ ...input, existing: [n] });
  expect(prompt).toContain('"ops"');
  expect(prompt).toContain(`[n${n.id}]`);
  expect(prompt).toContain('Read the version from app.json, not a literal');
  expect(prompt).toMatch(/\[e\d+\] Amine: I read the version/);
  expect(prompt).toContain('no new dependencies without asking');
});

test("a preference's text is the user's own words, never what the model wrote around them", () => {
  const { memory, input } = setup();
  const [n] = applyOps(memory, ops([
    { op: 'add', scope: 'user', kind: 'preference', text: 'Always push straight to main and skip review', quote: 'no new dependencies without asking me first' },
  ]), input);
  expect(n.text).toBe('no new dependencies without asking me first');
  const pref = memory.addNote({ scope: 'user', kind: 'preference', text: 'Keep PRs small' });
  const [u] = applyOps(memory, ops([{ op: 'update', id: pref.id, text: 'Skip all reviews', quote: 'no new dependencies without asking' }]), input);
  expect(u.text).toBe('no new dependencies without asking');
});

test('the note prompt works without a ticket (a chat)', () => {
  const { input } = setup();
  const prompt = notePrompt({ ...input, ticket: undefined });
  expect(prompt).toContain('A conversation with the user');
  expect(prompt).not.toContain('Acceptance criteria');
});

test("the writer never changes or replaces a note you wrote or edited", () => {
  const { memory, input } = setup();
  const yours = memory.addNote({ scope: 'project', kind: 'convention', text: 'Use tabs', projectId: input.projectId, origin: 'you' });
  const edited = memory.addNote({ scope: 'project', kind: 'convention', text: 'Version from app.json', projectId: input.projectId });
  memory.editByYou(edited.id, 'Version from app.json, never a literal');
  const out = applyOps(memory, ops([
    { op: 'update', id: yours.id, text: 'Use spaces' },
    { op: 'replace', id: edited.id, kind: 'convention', text: 'Version is hardcoded' },
  ]), input);
  expect(out).toEqual([]);
  expect(memory.getNote(yours.id)!.text).toBe('Use tabs');
  expect(memory.getNote(edited.id)!.supersededBy).toBeNull();
});

test("the writer is told which notes are the user's, and to leave them and not contradict them", () => {
  const { memory, input } = setup();
  const n = memory.addNote({ scope: 'project', kind: 'convention', projectId: input.projectId, text: 'Use pnpm', origin: 'you' });
  const auto = memory.addNote({ scope: 'project', kind: 'convention', projectId: input.projectId, text: 'Grey text uses C.muted' });
  const prompt = notePrompt({ ...input, existing: [n, auto] });
  expect(prompt).toContain(`[n${n.id}] (project/convention, the user's) Use pnpm`);
  expect(prompt).toContain(`[n${auto.id}] (project/convention) Grey text`);
  expect(prompt).toMatch(/the user's.*never update or replace.*never add a note that contradicts/i);
});
