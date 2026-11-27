import type { Ticket } from './types';

const BUSY: Ticket['status'][] = ['in_design', 'in_progress', 'changes_needed', 'in_review', 'in_design_check', 'in_qa'];
const norm = (f: string) => f.trim().replace(/^\.\//, '').replace(/\/+$/, '');

/** Files in `b` that `a` also touches: the same path, or one a folder holding the other. */
export function sameFiles(a: string[], b: string[]): string[] {
  const as = a.map(norm).filter(Boolean);
  return b.map(norm).filter((f) => f && as.some((x) => x === f || f.startsWith(`${x}/`) || x.startsWith(`${f}/`)));
}

/** The running ticket a ready one should wait for because they would change the same files, or null. */
export function waitsFor(t: Ticket, tickets: Ticket[]): { ticket: number; files: string[] } | null {
  if (!t.touches?.length) return null;
  for (const o of tickets) {
    if (o.id === t.id || !BUSY.includes(o.status) || !o.touches?.length) continue;
    const files = sameFiles(o.touches, t.touches);
    if (files.length) return { ticket: o.id, files };
  }
  return null;
}
