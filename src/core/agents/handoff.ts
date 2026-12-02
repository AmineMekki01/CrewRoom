import type { StoredEvent, Ticket } from '../../shared/types';

const MAX = 6000;
const PER_MESSAGE = 600;

/** One line per message worth carrying over, newest last. */
function messages(events: StoredEvent[], n: number): string[] {
  return events.flatMap(({ event: e }) =>
    e.kind === 'user_text' ? [`- Asked: ${e.text}`] : e.kind === 'assistant_text' ? [`- You said: ${e.text}`] : e.kind === 'message_in' ? [`- ${e.from} wrote: ${e.text}`] : [],
  ).slice(-n).map((l) => (l.length > PER_MESSAGE ? `${l.slice(0, PER_MESSAGE)}…` : l));
}

/**
 * What an agent needs to carry on with the same work on another tool (spec §24), written in code: no tokens, a few
 * thousand characters instead of the whole conversation. The code is in the worktree; the rest is in `recall`.
 */
export function handoffBrief(o: {
  ticket?: Pick<Ticket, 'id' | 'title' | 'spec' | 'acceptance'>; events: StoredEvent[];
  worktree?: { commits: string; changed: string }; findings: string[]; fromTool: string;
}): string {
  const parts = [`You are continuing this work on a different tool (it started on ${o.fromTool}). Your files and commits are as you left them.`];
  if (o.ticket) parts.push(`## Your ticket\n#${o.ticket.id} ${o.ticket.title}\n${o.ticket.spec.slice(0, 1200)}\n${o.ticket.acceptance.map((a) => `- [ ] ${a}`).join('\n')}`);
  if (o.worktree && (o.worktree.commits || o.worktree.changed)) parts.push(`## Done so far\n${o.worktree.commits}\n${o.worktree.changed}`.trim());
  if (o.findings.length) parts.push(`## Still open\n${o.findings.map((f) => `- ${f}`).join('\n')}`);
  const tail = 'Use recall or get_history for anything else from before. Check the files before you continue.';
  const head = parts.join('\n\n');
  let recent = messages(o.events, 8);
  const fits = () => head.length + recent.join('\n').length + tail.length + 40 <= MAX;
  while (recent.length && !fits()) recent = recent.slice(1);
  return [head, recent.length ? `## Recent messages\n${recent.join('\n')}` : '', tail].filter(Boolean).join('\n\n');
}

/** Moving back to the main tool: its own conversation is resumed, so only what happened meanwhile is new. */
export function returnBrief(o: { events: StoredEvent[]; awayTool: string }): string {
  const lines = messages(o.events, 10);
  return `While you were on ${o.awayTool} (your other tool, when this one was full), this happened:\n${lines.join('\n') || '- nothing new'}\nCheck the files before you continue. Use recall or get_history for more.`;
}
