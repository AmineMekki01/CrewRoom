import type { TicketSpend } from './types';

const ROLE: Record<string, string> = { dev: 'built', reviewer: 'review', qa: 'QA', designer: 'design' };

export const usdText = (n: number) => (n > 0 && n < 0.01 ? '<$0.01' : `$${n.toFixed(2)}`);
export const tokensText = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

/** Short, for a Board card: "$1.57", or tokens when the tool reports no $. */
export function spendShort(s: TicketSpend): string {
  return s.usd > 0 ? usdText(s.usd) : `${tokensText(s.inputTokens + s.outputTokens)} tokens`;
}

/** The ticket's line: what it would cost at API prices, and who paid. */
export function spendLine(s: TicketSpend): string {
  const tokens = `${tokensText(s.inputTokens + s.outputTokens)} tokens`;
  if (s.usd === 0) return `${tokens} (the $ isn't reported by Codex)`;
  const worth = `${usdText(s.usd)} at API prices`;
  return `${worth}${s.billed ? ', billed to your API key' : ', covered by your subscription'} · ${tokens}${s.tokensOnly ? ' (plus Codex work, tokens only)' : ''}`;
}

/** Who spent it: "Nora built $1.57", "Kai QA 120k tokens". */
export function spendBy(s: TicketSpend): string[] {
  return s.by.map((x) => `${x.character} ${ROLE[x.role] ?? x.role} ${x.usd > 0 ? usdText(x.usd) : `${tokensText(x.inputTokens + x.outputTokens)} tokens`}`);
}
