import { execFile } from 'node:child_process';

/** Files a branch changes compared with its base (`git diff --name-only base...branch`); empty when git fails. */
export function changedFiles(projectPath: string, base: string, branch: string): Promise<string[]> {
  return new Promise((resolve) => {
    execFile('git', ['diff', '--name-only', `${base}...${branch}`], { cwd: projectPath, timeout: 10_000 }, (err, out) =>
      resolve(err ? [] : out.split('\n').map((l) => l.trim()).filter(Boolean)));
  });
}

/** Pairs of tickets whose branches change the same files (spec §25): likely merge conflicts. */
export function findOverlaps(changes: { ticketId: number; files: string[] }[]): { ticketId: number; with: number; files: string[] }[] {
  const out: { ticketId: number; with: number; files: string[] }[] = [];
  for (let i = 0; i < changes.length; i++) {
    for (let j = i + 1; j < changes.length; j++) {
      const shared = changes[i].files.filter((f) => changes[j].files.includes(f));
      if (shared.length) out.push({ ticketId: changes[i].ticketId, with: changes[j].ticketId, files: shared });
    }
  }
  return out;
}
