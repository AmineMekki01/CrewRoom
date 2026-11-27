/** The playbook's sections: plain enough for any project (an app, a pipeline, notebooks, a folder of scripts). */
export const SECTIONS = [
  { id: 'about', title: 'What this is', hint: 'What the project is and does, its main parts and where they live.' },
  { id: 'setup', title: 'Setup', hint: 'Getting a fresh copy ready: installs, environments, data, keys or settings it needs.' },
  { id: 'run', title: 'Run it', hint: 'How to run or build it: the app, the pipeline, the notebooks, the site. Exact commands.' },
  { id: 'check', title: 'Check a change', hint: 'How to know a change works: tests, checks, what output to look at.' },
  { id: 'gotchas', title: 'Gotchas', hint: 'Things that went wrong and how they were fixed.' },
] as const;
export type SectionId = (typeof SECTIONS)[number]['id'];

export interface PlaybookRevision { id: number; projectId: number; section: SectionId; text: string; author: string; reason: string; at: number }
