import type { Project, Repo, Ticket } from './types';

/** The repo a ticket's work happens in. */
export const repoOf = (p: Project, t: Pick<Ticket, 'repoId'>): Repo => p.repos.find((r) => r.id === t.repoId) ?? p.repos[0];
