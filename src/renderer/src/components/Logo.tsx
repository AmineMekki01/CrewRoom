/** The Crewroom mark: six people in a C; the highlighted one is you, leading. People take the text colour. */
export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 100 100" aria-hidden className="logo">
      <g transform="translate(1.9 0)">
        <circle cx="46.7" cy="18.2" r="9.5" fill="currentColor" />
        <circle cx="21.7" cy="35" r="9.5" fill="currentColor" />
        <circle cx="21.7" cy="65" r="9.5" fill="currentColor" />
        <circle cx="46.7" cy="81.8" r="9.5" fill="currentColor" />
        <circle cx="74.5" cy="70.6" r="9.5" fill="currentColor" />
        <circle cx="74.5" cy="29.4" r="9.5" fill="var(--accent)" />
      </g>
    </svg>
  );
}
