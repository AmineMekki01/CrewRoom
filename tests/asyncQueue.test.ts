import { AsyncQueue } from '../src/core/agents/asyncQueue';

async function drain<T>(q: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const v of q) out.push(v);
  return out;
}

test('yields pushed values in order then ends', async () => {
  const q = new AsyncQueue<number>();
  const done = drain(q);
  q.push(1);
  await Promise.resolve();
  q.push(2);
  q.end();
  expect(await done).toEqual([1, 2]);
});

test('buffers before iteration', async () => {
  const q = new AsyncQueue<string>();
  q.push('a');
  q.push('b');
  q.end();
  expect(await drain(q)).toEqual(['a', 'b']);
});

test('push after end is ignored', async () => {
  const q = new AsyncQueue<number>();
  q.end();
  q.push(1);
  expect(await drain(q)).toEqual([]);
});
