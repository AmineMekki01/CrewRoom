import { query } from '@anthropic-ai/claude-agent-sdk';
import { AsyncQueue } from '../agents/asyncQueue';
import type { ClaudeAccount } from '../../shared/types';

/** Which account the local `claude` login uses. Starts the CLI without sending a prompt, so it costs no tokens. */
export async function claudeAccount(queryFn: typeof query = query): Promise<ClaudeAccount> {
  const input = new AsyncQueue<never>();
  const q = queryFn({ prompt: input, options: {} });
  try {
    const i = await q.accountInfo();
    return { email: i.email, subscriptionType: i.subscriptionType };
  } catch (e) {
    return { error: (e as Error).message };
  } finally {
    input.end();
    q.close();
  }
}
