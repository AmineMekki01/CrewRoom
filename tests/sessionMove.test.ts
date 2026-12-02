import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { moveTranscript, transcriptPath } from '../src/core/agents/sessionMove';

test("the transcript path matches Claude Code's folder naming", () => {
  expect(transcriptPath('/cfg', '/Users/a/.crewroom/worktrees/1/1', 'abc')).toBe('/cfg/projects/-Users-a--crewroom-worktrees-1-1/abc.jsonl');
});

test('moving copies the conversation into the other account', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-'));
  const from = path.join(root, 'a'); const to = path.join(root, 'b');
  const src = transcriptPath(from, '/w/1', 'n1');
  fs.mkdirSync(path.dirname(src), { recursive: true });
  fs.writeFileSync(src, '{"type":"user"}\n');
  expect(moveTranscript(from, to, '/w/1', 'n1')).toBe(true);
  expect(fs.readFileSync(transcriptPath(to, '/w/1', 'n1'), 'utf8')).toBe('{"type":"user"}\n');
  expect(moveTranscript(from, to, '/w/2', 'missing')).toBe(false);
});

test('a transcript stored under another folder name is still found by its id', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-'));
  const from = path.join(root, 'a'); const to = path.join(root, 'b');
  fs.mkdirSync(path.join(from, 'projects', 'shortened-name'), { recursive: true });
  fs.writeFileSync(path.join(from, 'projects', 'shortened-name', 'n9.jsonl'), 'x');
  expect(moveTranscript(from, to, '/w/9', 'n9')).toBe(true);
  expect(fs.existsSync(path.join(to, 'projects', 'shortened-name', 'n9.jsonl'))).toBe(true); // same cwd, same folder name
});
