import type { Ticket } from './types';

/** Statuses whose branch still has unmerged work on its files (blocked included: its work is not gone). */
export const BUSY: Ticket['status'][] = ['in_design', 'in_progress', 'changes_needed', 'in_review', 'in_design_check', 'in_qa'];
const HOLDS_FILES: Ticket['status'][] = [...BUSY, 'blocked'];

/** A path as a person means it: any case, either slash, no leading ./ or /, a glob as its folder ("src/**" → "src"). */
const norm = (f: string) => {
  const parts = f.trim().toLowerCase().replace(/\\/g, '/').replace(/^(\.\/|\/)+/, '').replace(/\/+$/, '').split('/');
  const glob = parts.findIndex((p) => /[*?]/.test(p));
  const p = (glob < 0 ? parts : parts.slice(0, glob)).join('/');
  return p === '.' ? '' : p;
};

/** A path tidied for showing (its case kept). */
const tidy = (f: string) => f.trim().replace(/\\/g, '/').replace(/^(\.\/|\/)+/, '').replace(/\/+$/, '');

/** Files in `b` that `a` also touches (the same path, or one a folder holding the other), tidied for showing. */
export function sameFiles(a: string[], b: string[]): string[] {
  const as = a.map(norm).filter(Boolean);
  return b.filter((raw) => {
    const f = norm(raw);
    return f && as.some((x) => x === f || f.startsWith(`${x}/`) || x.startsWith(`${f}/`));
  }).map(tidy);
}

/** The ticket a ready one should wait for because both would change the same files, or null. */
export function waitsFor(t: Ticket, tickets: Ticket[]): { ticket: number; files: string[] } | null {
  if (!t.touches?.length) return null;
  for (const o of tickets) {
    // The same path in another repo is another file.
    if (o.id === t.id || o.repoId !== t.repoId || !HOLDS_FILES.includes(o.status) || !o.touches?.length) continue;
    const files = sameFiles(o.touches, t.touches);
    if (files.length) return { ticket: o.id, files };
  }
  return null;
}
