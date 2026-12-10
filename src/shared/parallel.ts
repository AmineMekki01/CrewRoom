import type { Repo, Ticket } from './types';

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

/**
 * A ticket's files, each with its repo. A ticket across repos names the repo first ("api/src/notes.py"); a file it
 * gives without one counts for each of its repos.
 */
function filesOf(t: Ticket, repos: Pick<Repo, 'id' | 'name'>[]): { repoId: number | null; path: string; raw: string }[] {
  if (t.parts.length < 2) return (t.touches ?? []).map((raw) => ({ repoId: t.repoId, path: raw, raw }));
  const mine = t.parts.map((x) => repos.find((r) => r.id === x.repoId)).filter((r) => !!r);
  return (t.touches ?? []).flatMap((raw) => {
    const [first, ...rest] = tidy(raw).split('/');
    const repo = mine.find((r) => r.name.toLowerCase() === first.toLowerCase());
    return repo ? [{ repoId: repo.id, path: rest.join('/') || '.', raw }] : mine.map((r) => ({ repoId: r.id, path: raw, raw }));
  });
}

/** The ticket a ready one should wait for because both would change the same files, or null. */
export function waitsFor(t: Ticket, tickets: Ticket[], repos: Pick<Repo, 'id' | 'name'>[] = []): { ticket: number; files: string[] } | null {
  const mine = filesOf(t, repos);
  if (!mine.length) return null;
  for (const o of tickets) {
    if (o.id === t.id || !HOLDS_FILES.includes(o.status) || !o.touches?.length) continue;
    // The same path in another repo is another file.
    const theirs = filesOf(o, repos);
    const hit = mine.filter((m) => theirs.some((x) => x.repoId === m.repoId && sameFiles([x.path], [m.path]).length));
    if (hit.length) return { ticket: o.id, files: [...new Set(hit.map((m) => tidy(m.raw)))] };
  }
  return null;
}
