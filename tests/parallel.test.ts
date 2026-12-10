import { expect, test } from 'vitest';
import { sameFiles, waitsFor } from '../src/shared/parallel';
import type { Ticket } from '../src/shared/types';

const t = (id: number, status: Ticket['status'], touches: string[]) => ({ id, status, touches, repoId: null, parts: [] }) as unknown as Ticket;

test('files count as the same when equal, or one is a folder holding the other', () => {
  expect(sameFiles(['App.js', 'src/list/'], ['./App.js'])).toEqual(['App.js']);
  expect(sameFiles(['src/list'], ['src/list/Item.tsx'])).toEqual(['src/list/Item.tsx']);
  expect(sameFiles(['src/listing.ts'], ['src/list'])).toEqual([]);
  expect(sameFiles([], ['App.js'])).toEqual([]);
});

test('a ready ticket waits for a running one that changes the same files', () => {
  const tickets = [t(1, 'in_progress', ['App.js']), t(2, 'in_review', ['docs/']), t(3, 'merged', ['src/']), t(4, 'approved', ['App.js', 'src/a.ts'])];
  expect(waitsFor(tickets[3], tickets)).toEqual({ ticket: 1, files: ['App.js'] });
  expect(waitsFor(t(5, 'approved', ['src/b.ts']), tickets)).toBeNull();
  expect(waitsFor(t(6, 'approved', []), tickets)).toBeNull();
});

test('paths are compared as a person means them: any case, either slash, globs as their folder', () => {
  expect(sameFiles(['App.tsx'], ['app.tsx'])).toEqual(['app.tsx']);
  expect(sameFiles(['src/**'], ['src/a.ts'])).toEqual(['src/a.ts']);
  expect(sameFiles(['src/*.ts'], ['src/a.ts'])).toEqual(['src/a.ts']);
  expect(sameFiles(['src\\a.ts'], ['/src/a.ts'])).toEqual(['src/a.ts']);
  expect(sameFiles(['.', '/', ''], ['App.js'])).toEqual([]);
});

test('a blocked ticket still holds its files', () => {
  const tickets = [t(1, 'blocked', ['App.js'])];
  expect(waitsFor(t(2, 'approved', ['App.js']), tickets)).toEqual({ ticket: 1, files: ['App.js'] });
});

test('a reviewer on the same tool and model as devs is found, with those devs', async () => {
  const { sameModelReviewers } = await import('../src/shared/review');
  const c = (name: string, roles: string[], tool = 'claude-code', model?: string) => ({ name, roles, tool, model, personality: '', file: '', unsupported: false }) as never;
  expect(sameModelReviewers([c('Lea', ['reviewer']), c('Amine', ['dev']), c('Nora', ['dev'], 'codex')])).toEqual([{ reviewer: 'Lea', devs: ['Amine'] }]);
  expect(sameModelReviewers([c('Lea', ['reviewer'], 'codex'), c('Amine', ['dev'])])).toEqual([]);
  expect(sameModelReviewers([c('Lea', ['reviewer'], 'claude-code', 'opus'), c('Amine', ['dev'], 'claude-code', 'sonnet')])).toEqual([]);
});
