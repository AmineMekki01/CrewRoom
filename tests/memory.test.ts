import { describe, expect, test } from 'vitest';
import { migrations, openDb } from '../src/core/data/db';
import { Store } from '../src/core/data/store';
import { Memory, ftsQuery } from '../src/core/memory/memory';
import { fakeEmbedder } from './harness';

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
  memory.putSummary({ projectId: p, kind: 'ticket', ref: '1', periodStart: 1, periodEnd: 2, text: 'built it' });
  store.removeProject(p);
  expect(memory.listNotes({}).map((n) => n.text).sort()).toEqual(['Keep PRs small', 'Run the app']);
  expect(store.db.prepare('SELECT COUNT(*) AS n FROM chunks').get()).toEqual({ n: 0 });
  expect(store.db.prepare('SELECT COUNT(*) AS n FROM summaries').get()).toEqual({ n: 0 });
});

test('search finds a note by meaning when no word matches', async () => {
  const { memory, p } = setup();
  memory.setEmbedder(fakeEmbedder({ navigation: 'tabbar', tab: 'tabbar', bar: 'tabbar', bottom: 'tabbar', colour: 'muted', icons: 'muted' }));
  memory.addNote({ scope: 'project', kind: 'convention', projectId: p, text: 'reminders sorted by date' });
  const nav = memory.addNote({ scope: 'project', kind: 'convention', projectId: p, text: 'bottom navigation icons' });
  expect(await memory.embedPending()).toBe(2);
  const r = await memory.search('tab bar colour', { projectId: p });
  expect(r.notes[0].id).toBe(nav.id);
});

test('notes come back separately from history, and newest wins a tie', async () => {
  const { memory, p } = setup();
  memory.setEmbedder(fakeEmbedder());
  memory.addNote({ scope: 'project', kind: 'convention', projectId: p, text: 'tab bar uses C.muted' });
  await new Promise((r) => setTimeout(r, 2));
  const newer = memory.addNote({ scope: 'project', kind: 'convention', projectId: p, text: 'tab bar uses C.muted' });
  await memory.embedPending();
  const r = await memory.search('tab bar', { projectId: p });
  expect(r.notes[0].id).toBe(newer.id);
  expect(r.history).toEqual([]);
});

test('without the embedding model, search falls back to keywords and fills vectors in later', async () => {
  const { memory, p } = setup();
  memory.setEmbedder({ embed: () => Promise.reject(new Error('offline')) });
  memory.addNote({ scope: 'project', kind: 'convention', projectId: p, text: 'tab bar uses C.muted' });
  expect((await memory.search('tab bar', { projectId: p })).notes).toHaveLength(1);
  memory.setEmbedder(fakeEmbedder());
  expect(await memory.embedPending()).toBeGreaterThan(0);
});

test('history is chunked by message, tool output is trimmed, and a second run only adds new events', async () => {
  const { store, memory, p } = setup();
  const s = store.createSession({ projectId: p, character: 'Amine', title: 't' });
  for (let i = 0; i < 30; i++) store.appendEvent(s.id, { kind: 'assistant_text', text: `step ${i}: ${'looking at the tab bar '.repeat(8)}` });
  store.appendEvent(s.id, { kind: 'tool_call', toolUseId: 'x', name: 'Bash', input: { command: 'cat big.log' } });
  store.appendEvent(s.id, { kind: 'tool_result', toolUseId: 'x', isError: false, text: 'Z'.repeat(10_000) });
  store.appendEvent(s.id, { kind: 'rate_limit', status: 'allowed' });
  expect(await memory.indexSession(s.id)).toBeGreaterThan(1);
  const chunks = store.db.prepare('SELECT text FROM chunks WHERE session_id = ?').all(s.id) as { text: string }[];
  for (const c of chunks) expect(c.text.length).toBeLessThan(4100);
  const all = chunks.map((c) => c.text).join('\n');
  expect(all).toContain('Amine: step 0');
  expect(all).toContain('Amine ran Bash');
  expect(all).toContain(`Result: ${'Z'.repeat(500)}`);
  expect(all).not.toContain('Z'.repeat(501));
  expect(await memory.indexSession(s.id)).toBe(0);
  store.appendEvent(s.id, { kind: 'message_in', from: 'Lea', text: 'use C.muted' });
  store.appendEvent(s.id, { kind: 'user_text', text: 'thanks' });
  expect(await memory.indexSession(s.id)).toBeGreaterThanOrEqual(1);
  expect(memory.history(s.id, 0, 1e9)).toMatch(/\[e\d+\] From Lea: use C\.muted/);
});

test('search finds history of this project only', async () => {
  const { store, memory, p, other } = setup();
  const a = store.createSession({ projectId: p, character: 'Amine', title: 't' });
  const b = store.createSession({ projectId: other, character: 'Nora', title: 't' });
  store.appendEvent(a.id, { kind: 'assistant_text', text: 'fixed the tab bar overlap' });
  store.appendEvent(b.id, { kind: 'assistant_text', text: 'fixed the tab bar in the other app' });
  await memory.indexSession(a.id);
  await memory.indexSession(b.id);
  const r = await memory.search('tab bar', { projectId: p });
  expect(r.history.map((h) => h.sessionId)).toEqual([a.id]);
  expect(r.history[0].character).toBe('Amine');
});

test('search falls back to keywords when the model is slow to load', async () => {
  const { memory, p } = setup();
  memory.setEmbedder({ embed: () => new Promise(() => {}) });
  memory.addNote({ scope: 'project', kind: 'convention', projectId: p, text: 'tab bar colour is C.muted' });
  const t0 = Date.now();
  const r = await memory.search('tab bar', { projectId: p });
  expect(r.notes).toHaveLength(1);
  expect(Date.now() - t0).toBeLessThan(2500);
});

test('embedding runs once at a time, in small batches, and lets other work run between them', async () => {
  const { memory, p } = setup();
  const order: string[] = [];
  const sizes: number[] = [];
  const e = fakeEmbedder();
  memory.setEmbedder({ embed: (t) => { sizes.push(t.length); order.push('batch'); return e.embed(t); } });
  for (let i = 0; i < 20; i++) memory.addNote({ scope: 'project', kind: 'work', projectId: p, text: `fact ${i}` });
  setImmediate(() => order.push('other'));
  const a = memory.embedPending();
  const b = memory.embedPending();
  expect(a).toBe(b);
  expect(await a).toBe(20);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(8);
  expect(order.indexOf('other')).toBeLessThan(order.lastIndexOf('batch'));
});

test('deleting a replacing note keeps the old one replaced', () => {
  const { memory, p } = setup();
  const n1 = memory.addNote({ scope: 'project', kind: 'convention', projectId: p, text: 'old fact' });
  const n2 = memory.replaceNote(n1.id, { scope: 'project', kind: 'convention', projectId: p, text: 'bad new fact' });
  memory.deleteNote(n2.id);
  expect(memory.listNotes({ projectId: p }).map((n) => n.id)).not.toContain(n1.id);
});

test('a note says how it was made and who saved it; your edits are marked', () => {
  const { memory } = setup();
  const auto = memory.addNote({ scope: 'character', kind: 'lesson', text: 'Run the app before saying done', character: 'Amine' });
  expect(auto).toMatchObject({ origin: 'auto', author: null, editedAt: null });
  const saved = memory.addNote({ scope: 'character', kind: 'lesson', text: 'Check the board', character: 'Amine', origin: 'agent', author: 'Amine' });
  expect(saved).toMatchObject({ origin: 'agent', author: 'Amine' });
  const edited = memory.editByYou(auto.id, 'Run the app and the tests before saying done');
  expect(edited.text).toBe('Run the app and the tests before saying done');
  expect(edited.editedAt).toEqual(expect.any(Number));
  expect(memory.updateNote(saved.id, { text: 'Check the board first' }).editedAt).toBeNull();
});

test("a character's notes are theirs in every project; a note you add is yours", () => {
  const { memory, p } = setup();
  memory.addNote({ scope: 'character', kind: 'lesson', text: 'Lea lesson', character: 'Lea' });
  memory.addNote({ scope: 'project', kind: 'decision', text: 'project fact', projectId: p });
  const mine = memory.addNote({ scope: 'character', kind: 'convention', text: 'Amine writes tests first', character: 'Amine', origin: 'you' });
  expect(memory.listNotes({ scope: 'character', character: 'Amine' }).map((n) => [n.text, n.origin])).toEqual([['Amine writes tests first', 'you']]);
  expect(memory.yours(mine.id)).toBe(true);
});

test("a character's notes from the user always reach their prompt, before newer automatic ones", () => {
  const { memory, p } = setup();
  const yours = memory.addNote({ scope: 'character', kind: 'lesson', character: 'Amine', text: 'Run the app before saying done', origin: 'you' });
  for (let i = 0; i < 8; i++) memory.addNote({ scope: 'character', kind: 'lesson', character: 'Amine', text: `automatic lesson ${i}` });
  const m = memory.forPrompt({ projectId: p, character: 'Amine', text: 'Recolour icons' });
  expect(m.lessons[0].id).toBe(yours.id);
  expect(m.lessons).toHaveLength(5);
});

test('saving a note unchanged does not make it yours', () => {
  const { memory } = setup();
  const n = memory.addNote({ scope: 'character', kind: 'lesson', text: 'Check the board', character: 'Amine' });
  expect(memory.editByYou(n.id, '  Check the board ').editedAt).toBeNull();
  expect(memory.yours(n.id)).toBe(false);
});

test('each note knows where it was used: which tickets, how many sessions, when last', () => {
  const { memory } = setup();
  const a = memory.addNote({ scope: 'character', kind: 'lesson', text: 'Run the app first', character: 'Amine' });
  const b = memory.addNote({ scope: 'character', kind: 'lesson', text: 'Never used', character: 'Amine' });
  memory.recordUse([a.id], { sessionId: 1, ticketId: 11, how: 'prompt' });
  memory.recordUse([a.id], { sessionId: 1, ticketId: 11, how: 'prompt' }); // the same session again: counted once
  memory.recordUse([a.id], { sessionId: 2, ticketId: 12, how: 'recall' });
  const [na, nb] = [a, b].map((n) => memory.listNotes({ scope: 'character', character: 'Amine' }).find((x) => x.id === n.id)!);
  expect(na.uses).toMatchObject({ sessions: 2, tickets: [11, 12] });
  expect(na.uses!.lastAt).toEqual(expect.any(Number));
  expect(nb.uses).toEqual({ sessions: 0, tickets: [], lastAt: null });
});

test('removing a project forgets where notes were used in it', () => {
  const { memory, store } = setup() as any;
  const p = store.addProject('/tmp/gone');
  const s = store.createSession({ projectId: p.id, character: 'Amine', title: 'x', role: 'dev', cwd: '/tmp/gone' });
  const n = memory.addNote({ scope: 'user', kind: 'preference', text: 'Small PRs' });
  memory.recordUse([n.id], { sessionId: s.id, ticketId: 11, how: 'prompt' });
  store.removeProject(p.id);
  expect(memory.listNotes({}).find((x: any) => x.id === n.id)!.uses).toEqual({ sessions: 0, tickets: [], lastAt: null });
});

describe('searching every project (the chief)', () => {
  const talk = (store: Store, projectId: number, character: string, lines: string[]) => {
    const s = store.createSession({ projectId, character, title: 'work' });
    for (const text of lines) store.appendEvent(s.id, { kind: 'assistant_text', text });
    return s;
  };

  test('chunks get the time of their last event, also for chunks indexed before (migration)', async () => {
    const { store, memory, p } = setup();
    const s = talk(store, p, 'Kai', ['the login screen crashed']);
    await memory.indexSession(s.id);
    const ts = (store.db.prepare('SELECT ts FROM events WHERE session_id = ?').get(s.id) as { ts: number }).ts;
    expect((store.db.prepare('SELECT at FROM chunks').get() as { at: number }).at).toBe(ts);
    store.db.prepare('UPDATE chunks SET at = NULL').run();
    store.db.exec(migrations.find((m) => m.includes('UPDATE chunks'))!.split(';').filter((x) => x.includes('UPDATE chunks')).join(';'));
    expect((store.db.prepare('SELECT at FROM chunks').get() as { at: number }).at).toBe(ts);
  });

  test('finds history in two projects and labels each hit with its project, date, session and ticket', async () => {
    const { store, memory, p, other } = setup();
    const a = talk(store, p, 'Kai', ['the login screen crashed on start']);
    const b = talk(store, other, 'Lea', ['fixed the login redirect loop']);
    await memory.indexSession(a.id); await memory.indexSession(b.id);
    const hits = await memory.searchAll('login');
    expect(hits.map((h) => [h.kind, h.projectName, h.sessionId, h.character]).sort()).toEqual([['history', 'notes', a.id, 'Kai'], ['history', 'other', b.id, 'Lea']]);
    expect(hits.every((h) => h.at > 0 && h.ticketId === null && h.firstEvent! > 0)).toBe(true);
  });

  test('from/to and projectId narrow the search', async () => {
    const { store, memory, p, other } = setup();
    const a = talk(store, p, 'Kai', ['login crash in march']);
    const b = talk(store, other, 'Lea', ['login crash in june']);
    await memory.indexSession(a.id); await memory.indexSession(b.id);
    store.db.prepare('UPDATE chunks SET at = ? WHERE session_id = ?').run(Date.UTC(2026, 2, 5), a.id);
    store.db.prepare('UPDATE chunks SET at = ? WHERE session_id = ?').run(Date.UTC(2026, 5, 5), b.id);
    expect((await memory.searchAll('login', { from: Date.UTC(2026, 4, 1) })).map((h) => h.sessionId)).toEqual([b.id]);
    expect((await memory.searchAll('login', { to: Date.UTC(2026, 4, 1) })).map((h) => h.sessionId)).toEqual([a.id]);
    expect((await memory.searchAll('login', { projectId: p })).map((h) => h.sessionId)).toEqual([a.id]);
  });

  test('live notes from every project come before history; replaced notes never appear', async () => {
    const { store, memory, p, other } = setup();
    const s = talk(store, p, 'Kai', ['login flow notes']);
    await memory.indexSession(s.id);
    const old = memory.addNote({ scope: 'project', kind: 'decision', projectId: other, text: 'login uses magic links' });
    memory.replaceNote(old.id, { scope: 'project', kind: 'decision', projectId: other, text: 'login uses passwords now' });
    memory.addNote({ scope: 'character', kind: 'lesson', character: 'Kai', text: 'test the login on a phone' });
    const hits = await memory.searchAll('login');
    expect(hits.map((h) => h.kind)).toEqual(['note', 'note', 'history']);
    expect(hits.map((h) => h.text)).not.toContain('login uses magic links');
    expect(hits.find((h) => h.text === 'login uses passwords now')?.projectName).toBe('other');
  });

  test('with no embedding model, keyword hits still come back', async () => {
    const { store, p } = setup();
    const memory = new Memory(store.db, { embed: async () => { throw new Error('offline'); } });
    const s = talk(store, p, 'Kai', ['the payment webhook failed']);
    await memory.indexSession(s.id);
    expect((await memory.searchAll('webhook')).map((h) => h.sessionId)).toEqual([s.id]);
  });
});

describe('reading a session page by page', () => {
  const session = (store: Store, p: number, lines: string[]) => {
    const s = store.createSession({ projectId: p, character: 'Kai', title: 'work' });
    const ids = lines.map((text) => store.appendEvent(s.id, { kind: 'assistant_text', text }).id);
    return { s, ids };
  };

  test('a page is at most 8000 characters and next is the first event left out', () => {
    const { store, memory, p } = setup();
    const { s, ids } = session(store, p, Array.from({ length: 60 }, (_, i) => `line ${i} ${'x'.repeat(300)}`));
    const pg = memory.page(s.id);
    expect(pg.text.length).toBeLessThanOrEqual(8000);
    expect(pg.text.startsWith(`[e${ids[0]}] Kai: line 0`)).toBe(true);
    expect(pg.next).toBe(ids[pg.text.split('\n').length]);
  });

  test('following next covers the whole session with no event twice', () => {
    const { store, memory, p } = setup();
    const { s, ids } = session(store, p, Array.from({ length: 100 }, (_, i) => `line ${i} ${'x'.repeat(300)}`));
    const seen: string[] = [];
    let from: number | undefined;
    for (;;) { const pg = memory.page(s.id, from); seen.push(...pg.text.split('\n')); if (pg.next == null) break; from = pg.next; }
    expect(seen.map((l) => Number(/^\[e(\d+)\]/.exec(l)![1]))).toEqual(ids);
  });

  test('from_event past the end gives empty text and no next', () => {
    const { store, memory, p } = setup();
    const { s, ids } = session(store, p, ['only line']);
    expect(memory.page(s.id, ids[0] + 100)).toEqual({ text: '', next: null });
  });

  test('a single 20000-character line is cut to fit the page and reading moves on', () => {
    const { store, memory, p } = setup();
    const { s, ids } = session(store, p, ['y'.repeat(20_000), 'after']);
    const pg = memory.page(s.id);
    expect(pg.text.length).toBeLessThanOrEqual(8000);
    expect(pg.next).toBe(ids[1]);
    expect(memory.page(s.id, pg.next!).text).toBe(`[e${ids[1]}] Kai: after`);
  });
});
