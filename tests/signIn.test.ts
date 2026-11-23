import { runSignIn } from '../src/core/signIn';

const script = (body: string) => ['-e', body];

test("the sign-in page's address is passed on, a pasted code reaches the login, and success ends it", async () => {
  const urls: string[] = [];
  const run = runSignIn({
    command: process.execPath, env: {}, onUrl: (u) => urls.push(u),
    args: script(`console.log('Opening browser to sign in...'); console.log('If it did not open, visit: https://claude.ai/oauth/authorize?code=true&state=abc');
      console.log('Paste code here if prompted >'); process.stdin.once('data', (d) => { if (String(d).trim() === 'CODE123') { console.log('Login successful.'); process.exit(0) } process.exit(2) })`),
  });
  await vi.waitFor(() => expect(urls).toEqual(['https://claude.ai/oauth/authorize?code=true&state=abc']));
  run.submitCode('CODE123');
  await expect(run.done).resolves.toBeUndefined();
});

test('a failed sign-in says why; addresses outside the sign-in sites are not passed on', async () => {
  const urls: string[] = [];
  const run = runSignIn({ command: process.execPath, env: {}, onUrl: (u) => urls.push(u),
    args: script(`console.log('see https://evil.example.com/x'); console.error('Login failed: access denied'); process.exit(1)`) });
  await expect(run.done).rejects.toThrow(/access denied/);
  expect(urls).toEqual([]);
});

test('a sign-in left waiting can be cancelled', async () => {
  const run = runSignIn({ command: process.execPath, env: {}, onUrl: () => undefined, args: script('setInterval(() => {}, 1000)') });
  run.cancel();
  await expect(run.done).rejects.toThrow(/cancelled/);
});
