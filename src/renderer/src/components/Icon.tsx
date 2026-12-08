/** The app's few icons, as stroke SVGs that take the text colour. */
const PATHS: Record<string, string> = {
  board: 'M4 4h5v16H4zM10.5 4h5v11h-5zM17 4h3.5v7H17z',
  home: 'M4 11l8-7 8 7v9h-5v-6H9v6H4z',
  crew: 'M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM3 19c.9-3.2 3.2-5 6-5s5.1 1.8 6 5M16 5a3 3 0 0 1 0 6M18 14c1.6.7 2.6 2.4 3 5',
  meetings: 'M3 6h12v8H8l-5 4zM15 9h6v8l-3-2.5h-6',
  memory: 'M5 4h11l3 3v13H5zM9 10h7M9 14h7M9 18h4',
  activity: 'M3 12h4l3-7 4 14 3-7h4',
  chat: 'M4 5h16v11H9l-5 4z',
  bell: 'M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20a2 2 0 0 0 4 0',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19 12a7 7 0 0 0-.1-1.2l2-1.5-2-3.4-2.3.9a7 7 0 0 0-2-1.2L14.2 3h-4.4l-.4 2.6a7 7 0 0 0-2 1.2l-2.3-.9-2 3.4 2 1.5a7 7 0 0 0 0 2.4l-2 1.5 2 3.4 2.3-.9a7 7 0 0 0 2 1.2l.4 2.6h4.4l.4-2.6a7 7 0 0 0 2-1.2l2.3.9 2-3.4-2-1.5c.1-.4.1-.8.1-1.2z',
  terminal: 'M3 4h18v16H3zM7 9l3 3-3 3M12 15h5',
  plus: 'M12 5v14M5 12h14',
  chevron: 'm6 9 6 6 6-6',
  back: 'm15 6-6 6 6 6',
  close: 'M6 6l12 12M18 6 6 18',
  question: 'M4 5h16v11H9l-5 4zM9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.4M12 14.5v.2',
  shield: 'M12 3 5 6v6c0 4 3 7 7 9 4-2 7-5 7-9V6zM9 12l2 2 4-4',
  check: 'M5 12.5 10 17 19 7',
  list: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  bulb: 'M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.4 1 1.1 1 1.8V16h5v-.3c0-.7.4-1.4 1-1.8A6 6 0 0 0 12 3z',
  alert: 'M12 4 2.5 20h19zM12 10v4M12 17v.5',
  menu: 'M4 7h16M4 12h16M4 17h16',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-3.5-3.5',
  accounts: 'M3 8h15v8H3zM18 10.5h2.5v3H18M6 11v2',
  warning: 'M12 4 2.5 20h19zM12 10v4M12 17v.5',
};

export function Icon({ name, size = 18 }: { name: keyof typeof PATHS | string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={PATHS[name]} />
    </svg>
  );
}
