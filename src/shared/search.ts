/** What ⌘K finds in what the app already has loaded: tickets, the crew, sessions and meetings. */
export type SearchKind = 'ticket' | 'character' | 'session' | 'meeting';
export interface SearchResult { kind: SearchKind; id: number | string; title: string; detail: string; score: number; /** Set for a ticket in another project. */ projectId?: number }

interface Data {
  /** `project` (its name) is set for tickets of other projects. */
  tickets: { id: number; title: string; spec: string; status: string; projectId?: number; project?: string }[];
  characters: { name: string; roles: string[] }[];
  sessions: { id: number; title: string; character: string; role: string }[];
  meetings: { id: number; title: string; status: string }[];
}

const words = (q: string) => q.toLowerCase().split(/\s+/).filter(Boolean);

/** A score when every word is found (title words count more, a title that starts with the query most), else 0. */
function score(q: string, title: string, body = ''): number {
  const ws = words(q);
  const t = title.toLowerCase();
  const b = body.toLowerCase();
  if (!ws.length || !ws.every((w) => t.includes(w) || b.includes(w))) return 0;
  const inTitle = ws.filter((w) => t.includes(w)).length;
  return (t.startsWith(q.trim().toLowerCase()) ? 50 : 0) + inTitle * 10 + (ws.length - inTitle);
}

/**
 * Results across tickets, people, sessions and meetings, best first (a ticket number goes straight to it, in any
 * project). everywhere: other projects' tickets are found by their words too.
 */
export function searchLocal(query: string, d: Data, o: { everywhere?: boolean } = {}): SearchResult[] {
  const q = query.trim();
  if (!q) return [];
  const out: SearchResult[] = [];
  const num = /^#?(\d+)$/.exec(q)?.[1];
  for (const t of d.tickets) {
    const s = num && String(t.id) === num ? 100 : t.project && !o.everywhere ? 0 : score(q.replace(/^#/, ''), t.title, t.spec);
    if (s) out.push({ kind: 'ticket', id: t.id, title: `#${t.id} ${t.title}`, detail: t.status.replaceAll('_', ' ') + (t.project ? ` · ${t.project}` : ''), score: s + 2 - (t.project ? 1 : 0), ...(t.project ? { projectId: t.projectId } : {}) });
  }
  for (const c of d.characters) {
    const s = score(q, c.name);
    if (s) out.push({ kind: 'character', id: c.name, title: c.name, detail: c.roles.join(', '), score: s + 3 });
  }
  for (const s of d.sessions) {
    const v = score(q, s.title, s.character);
    if (v) out.push({ kind: 'session', id: s.id, title: s.title, detail: `${s.character} · ${s.role}`, score: v });
  }
  for (const m of d.meetings) {
    const v = score(q, m.title);
    if (v) out.push({ kind: 'meeting', id: m.id, title: m.title, detail: `meeting · ${m.status}`, score: v + 1 });
  }
  return out.sort((a, b) => b.score - a.score);
}

/** The first `limit` items taken in turn from each list: one long list doesn't push the others out. */
export function interleave<T>(lists: T[][], limit: number): T[] {
  const out: T[] = [];
  for (let i = 0; out.length < limit && lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length && out.length < limit) out.push(l[i]);
  return out;
}
