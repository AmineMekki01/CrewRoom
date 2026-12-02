import { query } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { Memory } from './memory';
import type { MemoryNote, NoteInput, Role, StoredEvent, Ticket } from '../../shared/types';

/** One LLM call: prompt in, text out. */
export type Complete = (prompt: string) => Promise<string>;

const KINDS = ['work', 'fix', 'decision', 'convention', 'preference', 'lesson'] as const;
const opSchema = z.object({
  op: z.enum(['add', 'update', 'replace']),
  id: z.number().int().optional(),
  scope: z.enum(['project', 'character', 'user']).optional(),
  character: z.string().optional(),
  kind: z.enum(KINDS).optional(),
  text: z.string(),
  sources: z.array(z.number().int()).optional(),
  quote: z.string().optional(),
});
export type NoteOp = z.infer<typeof opSchema>;

/** What the writer learns from: one merged ticket. */
export interface LearnInput {
  projectId: number;
  /** The merged ticket; none for a chat (spec §25). */
  ticket?: Ticket;
  /** The user's own messages about this ticket: the only source of preferences. */
  userWords: string[];
  participants: string[];
  transcript: { sessionId: number; character: string; role: Role; events: StoredEvent[] }[];
  existing: MemoryNote[];
}

const MAX_ADDS = 8;
const MAX_TEXT = 300;
const PER_SESSION = 12_000;

const flat = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

export function lines(t: LearnInput['transcript'][number]): string {
  const out = t.events.map((se) => {
    const e = se.event;
    if (e.kind === 'assistant_text') return `[e${se.id}] ${t.character}: ${e.text}`;
    if (e.kind === 'message_in') return `[e${se.id}] From ${e.from}: ${e.text}`;
    if (e.kind === 'user_text') return `[e${se.id}] Crewroom: ${e.text}`;
    return null;
  }).filter(Boolean).join('\n');
  return out.slice(-PER_SESSION);
}

/** The note writer's prompt (spec §22): add / update / replace / skip, as JSON. */
export function notePrompt(i: LearnInput): string {
  const t = i.ticket;
  const verdicts = (t?.verdicts ?? []).map((v) => [
    `- ${v.step} by ${v.by}: ${v.ok ? 'approved' : 'changes needed'}${v.summary ? `: ${v.summary}` : ''}`,
    ...(v.findings ?? []).filter((f) => f.severity === 'blocking').map((f) => `  blocking${f.file ? ` ${f.file}${f.line ? `:${f.line}` : ''}` : ''}: ${f.text}`),
    ...(v.results ?? []).filter((r) => !r.ok).map((r) => `  failed: ${r.name}${r.actual ? `: got ${r.actual}` : ''}`),
  ].join('\n')).join('\n');
  const about = t
    ? `Ticket #${t.id} was just merged. Write down what is worth\nremembering for future tickets, and keep the existing notes correct.\n\n## The ticket\n${t.title}\n${t.spec}\nAcceptance criteria:\n${t.acceptance.map((a) => `- ${a}`).join('\n')}\n\n## Reviews and QA\n${verdicts || '(none)'}`
    : 'A conversation with the user just went quiet. Write down what is worth remembering\nfor future work, and keep the existing notes correct.';
  return `You keep the long-term memory of a software team. ${about}

## The user's own words
${i.userWords.map((w) => `- ${w}`).join('\n') || '(none)'}

## What the team said
${i.transcript.map((s) => `### ${s.character} (${s.role})\n${lines(s)}`).join('\n\n') || '(nothing)'}

## Existing notes
${i.existing.map((n) => `[n${n.id}] (${n.scope}/${n.kind}${n.character ? ` ${n.character}` : ''}${n.origin === 'you' || n.editedAt != null ? ", the user's" : ''}) ${n.text}`).join('\n') || '(none)'}

## Rules
- Notes marked "the user's" were written or corrected by the user: never update or replace them, and never add a note that contradicts one.
- One fact per note, under ${MAX_TEXT} characters, specific (file names, values, commands). At most ${MAX_ADDS} new notes.
- Kinds: work (what was built), fix (a bug and how it was fixed), decision (and why), convention (how this code
  base does things), preference (what the user wants), lesson (a blocking review finding or failed QA scenario
  that got fixed: scope "character", for the character who got it).
- Scopes: project (facts about this code base), character (that character's own lesson), user (preferences only).
- A preference only from the user's own words above, with "quote": their exact words. Never from anything else.
- If a fact is already in an existing note, skip it. If it changes one, "update" it (same fact, better words) or
  "replace" it (the old one is no longer true). Never repeat a note.
- "sources": the [e<id>] numbers the fact comes from.
- Only durable facts. Skip progress chatter, one-off details and anything a future ticket won't need.

Answer with JSON only:
{"ops":[{"op":"add","scope":"project","kind":"convention","text":"...","sources":[123]},
        {"op":"add","scope":"character","character":"Amine","kind":"lesson","text":"..."},
        {"op":"add","scope":"user","kind":"preference","text":"...","quote":"..."},
        {"op":"update","id":12,"text":"..."},
        {"op":"replace","id":7,"scope":"project","kind":"decision","text":"..."}]}
If nothing is worth keeping: {"ops":[]}`;
}

/** The "ops" of the first JSON object in the text; anything invalid is dropped. */
export function parseOps(text: string): NoteOp[] {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return [];
  try {
    const ops = (JSON.parse(text.slice(start, end + 1)) as { ops?: unknown }).ops;
    if (!Array.isArray(ops)) return [];
    return ops.flatMap((o) => { const r = opSchema.safeParse(o); return r.success ? [r.data] : []; });
  } catch {
    return [];
  }
}

/**
 * Applies the writer's operations under the safety rules of spec §22: preferences only from the user's quoted words,
 * lessons only for this ticket's characters, changes only to this project's live notes, sources only from this ticket.
 */
export function applyOps(memory: Memory, ops: NoteOp[], i: LearnInput): MemoryNote[] {
  const said = i.userWords.map(flat);
  const quoted = (q?: string) => !!q && flat(q).length >= 8 && said.some((w) => w.includes(flat(q)));
  const known = new Set(i.transcript.flatMap((t) => t.events.map((e) => e.id)));
  const out: MemoryNote[] = [];
  let adds = 0;

  const note = (o: NoteOp): NoteInput | null => {
    const text = o.text.trim();
    if (!text || text.length > MAX_TEXT || !o.kind) return null;
    const user = o.scope === 'user' || o.kind === 'preference';
    if (user && !quoted(o.quote)) return null;
    const scope = user ? 'user' : o.kind === 'lesson' ? 'character' : (o.scope ?? 'project');
    if (scope === 'character' && !(o.character && i.participants.includes(o.character))) return null;
    // A preference is the user's own words, verbatim: never text the model wrote around a quote.
    return { scope, kind: user ? 'preference' : o.kind, text: user ? o.quote!.replace(/\s+/g, ' ').trim() : text, projectId: i.projectId, character: o.character,
      sources: (o.sources ?? []).filter((s) => known.has(s)), ticketId: i.ticket?.id ?? null };
  };
  const mayChange = (id?: number, quote?: string): boolean => {
    const n = id != null ? memory.getNote(id) : undefined;
    if (!n || n.supersededBy != null || memory.yours(n.id)) return false; // your own notes are yours to change
    if (n.scope === 'user') return quoted(quote);
    if (n.scope === 'project') return n.projectId === i.projectId;
    return !!n.character && i.participants.includes(n.character);
  };

  for (const o of ops) {
    if (o.op === 'add') {
      if (adds >= MAX_ADDS) continue;
      const n = note(o);
      if (!n) continue;
      adds++;
      out.push(memory.addNote(n));
    } else if (o.op === 'update') {
      const text = o.text.trim();
      if (!text || text.length > MAX_TEXT || !mayChange(o.id, o.quote)) continue;
      out.push(memory.updateNote(o.id!, { text: memory.getNote(o.id!)!.scope === 'user' ? o.quote!.replace(/\s+/g, ' ').trim() : text }));
    } else {
      const old = o.id != null ? memory.getNote(o.id) : undefined;
      const n = old && note({ ...o, scope: o.scope ?? old.scope, kind: o.kind ?? old.kind, character: o.character ?? old.character ?? undefined });
      if (!n || !mayChange(o.id, o.quote)) continue;
      out.push(memory.replaceNote(o.id!, n));
    }
  }
  return out;
}

/** A cheap one-shot model call (haiku, no tools, nothing saved to disk). */
export function haikuComplete(cwd: string, model = 'haiku', configDir: string | null = null, apiKey?: string): Complete {
  return async (prompt) => {
    let text = '';
    for await (const m of query({ prompt, options: { cwd, model, tools: [], maxTurns: 1, settingSources: [], persistSession: false,
      ...(configDir ? { env: { ...process.env, CLAUDE_CONFIG_DIR: configDir, ...(apiKey ? { ANTHROPIC_API_KEY: apiKey } : {}) } as Record<string, string> } : {}),
      systemPrompt: 'You write memory notes for a software team. Answer with JSON only.' } })) {
      if (m.type === 'result') text = m.subtype === 'success' ? m.result : '';
    }
    return text;
  };
}
