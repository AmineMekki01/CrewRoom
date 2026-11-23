import { useEffect, useState } from 'react';

export type ThemeChoice = 'system' | 'light' | 'night';
export type Theme = 'light' | 'night';

const KEY = 'crewroom.theme';
const ORDER: ThemeChoice[] = ['system', 'light', 'night'];

export const parseChoice = (v: string | null): ThemeChoice => (ORDER.includes(v as ThemeChoice) ? (v as ThemeChoice) : 'system');
export const nextChoice = (c: ThemeChoice): ThemeChoice => ORDER[(ORDER.indexOf(c) + 1) % ORDER.length];
export const resolveTheme = (c: ThemeChoice, systemDark: boolean): Theme => (c === 'system' ? (systemDark ? 'night' : 'light') : c);

/** Theme choice saved in localStorage; 'system' tracks the Mac's light/dark setting live. */
export function useTheme() {
  const [choice, setChoice] = useState(() => parseChoice(localStorage.getItem(KEY)));
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const [systemDark, setSystemDark] = useState(mq.matches);
  useEffect(() => {
    const on = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  const theme = resolveTheme(choice, systemDark);
  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  const set = (c: ThemeChoice) => { localStorage.setItem(KEY, c); setChoice(c); };
  const cycle = () => set(nextChoice(choice));
  return { choice, theme, cycle, set };
}
