import { execFile } from 'node:child_process';
import { app, Notification, type BrowserWindow } from 'electron';
import { shouldNotify } from '../shared/notify';
import type { Store } from '../core/data/store';
import type { InboxItem } from '../shared/types';

/** Banners and the Dock badge for inbox items (spec §11): only things that need the user. */
export function notifications(store: Store, o: { win: () => BrowserWindow | null; toWindow: (channel: string, payload: unknown) => void }) {
  const { toWindow } = o;
  // The Dock icon shows how many things wait for you, and bounces once for a new one while you're elsewhere.
  // This works even when macOS blocks notifications (the dev build can't get permission).
  function dockBadge(item: InboxItem): void {
    const { n } = store.db.prepare("SELECT COUNT(*) AS n FROM inbox WHERE resolved_at IS NULL AND kind NOT IN ('memory', 'playbook', 'meeting')").get() as { n: number };
    app.setBadgeCount(n);
    if (!item.resolvedAt && !o.win()?.isFocused() && shouldNotify(item.kind, notifyPrefs())) app.dock?.bounce('informational');
  }
  
  // Only things that need the user notify (spec §11); agent chat never does.
  let notifyBlocked = false;
  const notifyPrefs = (): Record<string, boolean> => { try { return JSON.parse(store.getSetting('notifications') ?? '{}'); } catch { return {}; } };
  const shown = new Set<Notification>();
  const TITLES: Record<InboxItem['kind'], string> = {
    question: 'Question for you', alert: 'Needs your attention', plan: 'Plan ready to review', proposal: 'Ideas ready to pick', review: 'Ready to merge', permission: 'Permission needed', memory: 'The crew learned something', playbook: 'The playbook changed', meeting: 'A meeting wrapped up', stuck: 'An agent looks stuck', resumed: 'The crew picked their work back up',
  };
  function notify(item: InboxItem): void {
    if (!shouldNotify(item.kind, notifyPrefs())) return; // your choice in Settings › General
    if (!Notification.isSupported() || process.env.CREWROOM_SMOKE) return;
    const n = new Notification({ title: TITLES[item.kind], body: item.text });
    shown.add(n);
    // macOS refuses when notifications are off for the app: Settings says so (no error otherwise).
    n.on('failed', () => {
      notifyBlocked = true;
      shown.delete(n);
      // The dev build can't get notification permission: show the banner through macOS's own notification command.
      // Text goes in as arguments, never into the script. Clicking it doesn't open Crewroom; the Dock badge leads there.
      if (process.platform === 'darwin') {
        execFile('osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run',
          `Crewroom: ${TITLES[item.kind]}`, item.text.slice(0, 300)], (e) => { if (e) console.error('notification fallback failed:', e.message); });
      }
    });
    n.on('show', () => { notifyBlocked = false; });
    n.on('click', () => {
      const win = o.win();
      if (win) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
      toWindow('swarm:open', { projectId: item.projectId, ticketId: item.ticketId, sessionId: item.sessionIds[0] ?? null });
      shown.delete(n);
    });
    n.on('close', () => shown.delete(n));
    n.show();
  }

  dockBadge({ resolvedAt: Date.now() } as InboxItem); // the count at start, no bounce
  return {
    /** An inbox item was added or resolved: tell the window, notify if new, update the badge. */
    onInbox(item: InboxItem): void {
      toWindow('swarm:inbox', item);
      if (!item.resolvedAt) notify(item);
      dockBadge(item);
    },
    prefs: notifyPrefs,
    blocked: () => notifyBlocked,
  };
}
