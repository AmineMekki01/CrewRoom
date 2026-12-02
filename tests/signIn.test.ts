import { isSignInPage, runSignIn } from '../src/core/accounts/signIn';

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

test("OpenCode's device sign-in: its opencode.ai page is passed on, and its terminal styling never reaches the message", async () => {
  const urls: string[] = [];
  const run = runSignIn({ command: process.execPath, env: {}, onUrl: (u) => urls.push(u),
    args: script(`console.log('\\x1b[?25l│\\n●  Enter code: ABCD-1234\\n│\\n●  https://opencode.ai/console/device?user_code=ABCD-1234&client_id=opencode-cli\\x1b[39m'); setTimeout(() => { console.log('\\x1b[999D\\x1b[J■  Authorization expired'); process.exit(1) }, 50)`) });
  await expect(run.done).rejects.toThrow(/^[^\x1b]*Authorization expired[^\x1b]*$/);
  expect(urls).toEqual(['https://opencode.ai/console/device?user_code=ABCD-1234&client_id=opencode-cli']);
});

test('only the tools\' own sign-in sites count as sign-in pages', () => {
  expect(isSignInPage('https://opencode.ai/console/device?user_code=A&client_id=opencode-cli')).toBe(true);
  expect(isSignInPage('https://claude.ai/oauth/authorize?x=1')).toBe(true);
  expect(isSignInPage('https://auth.openai.com/oauth')).toBe(true);
  expect(isSignInPage('https://opencode.ai.evil.com/x')).toBe(false);
  expect(isSignInPage('http://claude.ai/x')).toBe(false);
});

test('a sign-in address split across two pieces of output is passed on whole, once', async () => {
  const urls: string[] = [];
  const run = runSignIn({ command: process.execPath, env: {}, onUrl: (u) => urls.push(u),
    args: script(`process.stdout.write('●  https://opencode.ai/console/device?user_co'); setTimeout(() => { process.stdout.write('de=ABCD-1234&client_id=opencode-cli\\n'); process.exit(0) }, 100)`) });
  await run.done;
  expect(urls).toEqual(['https://opencode.ai/console/device?user_code=ABCD-1234&client_id=opencode-cli']);
});
