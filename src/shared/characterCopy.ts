/** A duplicate's personality: the old name, as a whole word (any case), becomes the new one. */
export function personalityFor(text: string, from: string, to: string): string {
  const name = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`(?<![\\w-])${name}(?![\\w-])`, 'gi'), to);
}
