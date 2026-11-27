import { expect, test } from 'vitest';
import { searchLocal } from '../src/shared/search';

const data = {
  tickets: [
    { id: 12, title: 'Search across note bodies', spec: 'Find words inside notes', status: 'in_progress' },
    { id: 9, title: 'Archived view', spec: 'Archived notes have their own view; search stays', status: 'merged' },
    { id: 3, title: 'Tag colours', spec: 'Each tag gets a colour', status: 'planned' },
  ],
  characters: [{ name: 'Nora', roles: ['dev'] }, { name: 'Kai', roles: ['qa'] }],
  sessions: [{ id: 40, title: 'Review #12 Search across note bodies', character: 'Lea', role: 'reviewer' }],
  meetings: [{ id: 2, title: 'Future of smart notes', status: 'ended' }],
} as never;

test('a ticket number finds that ticket first', () => {
  expect(searchLocal('#12', data)[0]).toMatchObject({ kind: 'ticket', id: 12 });
  expect(searchLocal('9', data)[0]).toMatchObject({ kind: 'ticket', id: 9 });
});

test('words in a title rank above words only in the description; every word has to match', () => {
  const r = searchLocal('search', data).filter((x) => x.kind === 'ticket').map((x) => x.id);
  expect(r).toEqual([12, 9]);
  expect(searchLocal('tag colour', data).map((x) => x.id)).toEqual([3]);
  expect(searchLocal('tag search', data)).toEqual([]);
});

test('people, sessions and meetings are found by name and title', () => {
  expect(searchLocal('nor', data)[0]).toMatchObject({ kind: 'character', id: 'Nora' });
  expect(searchLocal('review', data).some((x) => x.kind === 'session' && x.id === 40)).toBe(true);
  expect(searchLocal('future', data)[0]).toMatchObject({ kind: 'meeting', id: 2 });
  expect(searchLocal('   ', data)).toEqual([]);
});

test('a number also finds sessions and meetings that mention it', () => {
  const r = searchLocal('#12', data);
  expect(r[0]).toMatchObject({ kind: 'ticket', id: 12 });
  expect(r.some((x) => x.kind === 'session' && x.id === 40)).toBe(true);
});

test('tickets from other projects are found too, and say which project they are in', () => {
  const r = searchLocal('#10', { ...(data as any), tickets: [...(data as any).tickets, { id: 10, title: 'Collision-free note ids', spec: '', status: 'merged', projectId: 2, project: 'smart-note-taking-app' }] } as never);
  expect(r[0]).toMatchObject({ kind: 'ticket', id: 10, projectId: 2, detail: 'merged · smart-note-taking-app' });
});
