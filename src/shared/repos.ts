import type { Project, Repo, Ticket } from './types';

/** The repo a ticket's work happens in. */
export const repoOf = (p: Project, t: Pick<Ticket, 'repoId'>): Repo => p.repos.find((r) => r.id === t.repoId) ?? p.repos[0];

/** A screenshot proves the change: only for something people open, that Crewroom can start. */
export const wantsProof = (r: Repo): boolean => r.kind === 'app' && !!r.startCommand;
/** QA runs it: an app or a service. A library or a config repo has nothing to run. */
export const needsQa = (r: Repo): boolean => r.kind === 'app' || r.kind === 'service';
