import { expect, test } from 'vitest';
import { openDb } from '../src/core/db';
import { Store } from '../src/core/store';
import { Memory, ftsQuery } from '../src/core/memory';

function setup() {
  const store = new Store(openDb(':memory:'));
  const p = store.addProject('/tmp/notes');
  const other = store.addProject('/tmp/other');
  const memory = new Memory(store.db, null);
  return { store, memory, p: p.id, other: other.id };
}

test('notes can be added, edited, replaced and deleted; replaced notes are kept but hidden', async () => {
  const { memory, p } = setup();
  const n1 = memory.addNote({ scope: 'project', kind: 'convention', text: 'Grey text uses C.muted', projectId: p });
  const n2 = memory.replaceNote(n1.id, { scope: 'project', kind: 'convention', text: 'Grey text uses C.subtle', projectId: p });
  expect(memory.listNotes({ projectId: p }).map((n) => n.id)).toEqual([n2.id]);
  expect(memory.listNotes({ projectId: p, includeReplaced: true }).map((n) => n.id).sort()).toEqual([n1.id, n2.id]);
  expect(memory.getNote(n1.id)!.supersededBy).toBe(n2.id);
  await new Promise((r) => setTimeout(r, 2));
  const edited = memory.updateNote(n2.id, { text: 'Grey text uses C.subtle (11px)' });
  expect(edited.text).toBe('Grey text uses C.subtle (11px)');
  expect(edited.updatedAt).toBeGreaterThan(n2.updatedAt);
  memory.deleteNote(n2.id);
  expect(memory.getNote(n2.id)).toBeUndefined();
});

test("prompt notes: all preferences, the character's lessons, the project notes closest to the ticket", () => {
  const { memory, p, other } = setup();
  memory.addNote({ scope: 'user', kind: 'preference', text: 'No new dependencies without asking' });
  memory.addNote({ scope: 'user', kind: 'preference', text: 'Keep PRs small' });
  memory.addNote({ scope: 'character', kind: 'lesson', character: 'Amine', text: 'Run the app before handing in' });
  memory.addNote({ scope: 'character', kind: 'lesson', character: 'Nora', text: 'Check empty states' });
  memory.addNote({ scope: 'project', kind: 'convention', projectId: p, text: 'tab bar uses C.muted icons' });
  memory.addNote({ scope: 'project', kind: 'decision', projectId: p, text: 'reminders sorted by date' });
  memory.addNote({ scope: 'project', kind: 'decision', projectId: other, text: 'tab bar is red here' });
  const m = memory.forPrompt({ projectId: p, character: 'Amine', text: 'Fix the tab bar colours' });
  expect(m.preferences.map((n) => n.text).sort()).toEqual(['Keep PRs small', 'No new dependencies without asking']);
  expect(m.lessons.map((n) => n.text)).toEqual(['Run the app before handing in']);
  expect(m.project[0].text).toContain('tab bar');
  expect(m.project.map((n) => n.text)).not.toContain('tab bar is red here');
});

test('keyword search survives FTS syntax and junk', () => {
  const { memory, p } = setup();
  memory.addNote({ scope: 'project', kind: 'convention', projectId: p, text: 'tab bar uses C.muted icons' });
  for (const q of ['"', '-x', 'a*', 'col:x', '🙂', '', 'NEAR(a b)']) expect(() => memory.keywordNotes(q, p, undefined, 5)).not.toThrow();
  expect(ftsQuery('')).toBeNull();
  expect(memory.keywordNotes('tab-bar "colour"', p, undefined, 5).map((n) => n.text)).toEqual(['tab bar uses C.muted icons']);
});

test('removing a project removes its notes and history, keeps user and character notes', () => {
  const { store, memory, p } = setup();
  const s = store.createSession({ projectId: p, character: 'Amine', title: 't' });
  memory.addNote({ scope: 'project', kind: 'fix', projectId: p, text: 'fixed it' });
  memory.addNote({ scope: 'user', kind: 'preference', text: 'Keep PRs small' });
  memory.addNote({ scope: 'character', kind: 'lesson', character: 'Amine', text: 'Run the app' });
  store.db.prepare('INSERT INTO chunks (session_id, project_id, first_event, last_event, text) VALUES (?, ?, 1, 2, ?)').run(s.id, p, 'hello');
  store.removeProject(p);
  expect(memory.listNotes({}).map((n) => n.text).sort()).toEqual(['Keep PRs small', 'Run the app']);
  expect(store.db.prepare('SELECT COUNT(*) AS n FROM chunks').get()).toEqual({ n: 0 });
});
