import { useEffect, useState } from 'react';
import type { HomeSummary } from '../../shared/types';
import { swarm } from './api';

/** Home's summary of every project, read again (a moment later) whenever an inbox item, a ticket or a session changes. */
export function useHome(): HomeSummary | null {
  const [home, setHome] = useState<HomeSummary | null>(null);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => swarm.home().then((h) => { if (live) setHome(h); }).catch((e) => console.error('home:', e));
    const soon = () => { clearTimeout(timer); timer = setTimeout(load, 300); };
    load();
    const offs = [swarm.onInbox(soon), swarm.onTicket(soon), swarm.onTicketDeleted(soon), swarm.onSession(soon), swarm.onProject(soon)];
    return () => { live = false; clearTimeout(timer); offs.forEach((f) => f()); };
  }, []);
  return home;
}
