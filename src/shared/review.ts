import type { Character, ChangeSize } from './types';

/** Over this many changed lines (generated files aside), a change is flagged as large: reviews of big changes miss more. */
/** The Ready to merge line for new packages with something odd about them, or null. */
export function packagesNote(packages: { name: string; flags: string[] }[] | null): string | null {
  const odd = (packages ?? []).filter((x) => x.flags.length);
  return odd.length ? `⚠ new packages to check: ${odd.map((x) => `${x.name} (${x.flags.join(', ')})`).join('; ')}` : null;
}

export const LARGE_CHANGE = 400;
export const sizeText = (s: ChangeSize) => `${s.files} file${s.files === 1 ? '' : 's'}, +${s.added} −${s.removed}`;
export const isLarge = (s: ChangeSize) => s.added + s.removed > LARGE_CHANGE;

/** Reviewers set up on the same tool and model as some devs, with those devs (the same model tends to miss the same things). */
export function sameModelReviewers(characters: Character[]): { reviewer: string; devs: string[] }[] {
  const key = (c: Character) => `${c.tool}|${c.model ?? ''}`;
  const live = characters.filter((c) => !c.unsupported);
  return live.filter((c) => c.roles.includes('reviewer')).flatMap((r) => {
    const devs = live.filter((d) => d.name !== r.name && d.roles.includes('dev') && key(d) === key(r)).map((d) => d.name);
    return devs.length ? [{ reviewer: r.name, devs }] : [];
  });
}
