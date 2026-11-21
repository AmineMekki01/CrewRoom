/** Stable hue per character name, so each character keeps one color everywhere. */
export function hueOf(name: string): string {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h} var(--hue-s) var(--hue-l))`;
}

export function Avatar({ name }: { name: string }) {
  return (
    <span className="avatar" style={{ background: hueOf(name) }} aria-hidden>
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}
