import { vi } from 'vitest';
import { claudeAccount } from '../src/core/accounts/terminalLogin';

test('claudeAccount reads account info without sending a prompt, then closes', async () => {
  let prompted = false;
  const close = vi.fn();
  const queryFn = ((params: any) => {
    (async () => { for await (const _ of params.prompt) prompted = true; })();
    return { accountInfo: async () => ({ email: 'me@x.com', subscriptionType: 'max' }), close };
  }) as any;
  expect(await claudeAccount(queryFn)).toEqual({ email: 'me@x.com', subscriptionType: 'max' });
  expect(prompted).toBe(false);
  expect(close).toHaveBeenCalled();
});

test('claudeAccount returns an error message when the CLI fails', async () => {
  const queryFn = (() => ({ accountInfo: async () => { throw new Error('not logged in'); }, close: () => {} })) as any;
  expect(await claudeAccount(queryFn)).toEqual({ error: 'not logged in' });
});
