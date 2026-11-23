/** A message as the chat views need it (team chat messages and meeting messages both fit). */
export interface ChatItem { id: number; from: string; to: string; at: number }

export type ChatRow<T extends ChatItem> = { kind: 'day'; label: string; key: string } | { kind: 'message'; message: T; first: boolean };

const GROUP_MS = 5 * 60_000;

/** "Today", "Yesterday", or "Nov 18". */
export function dayLabel(ms: number, now = Date.now()): string {
  const d = new Date(ms).toDateString();
  if (d === new Date(now).toDateString()) return 'Today';
  if (d === new Date(now - 86_400_000).toDateString()) return 'Yesterday';
  return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/**
 * The rows of a chat: a separator at each new day, and each message marked `first` when it starts a group (another
 * sender or recipients, or more than 5 minutes since the last). `you`: only messages to or from the user.
 */
export function chatRows<T extends ChatItem>(items: T[], show: 'all' | 'you', now = Date.now()): ChatRow<T>[] {
  const rows: ChatRow<T>[] = [];
  let prev: T | null = null;
  for (const m of items) {
    if (show === 'you' && m.from !== 'you' && m.to !== 'you') continue;
    const day = new Date(m.at).toDateString();
    const newDay = !prev || new Date(prev.at).toDateString() !== day;
    if (newDay) rows.push({ kind: 'day', label: dayLabel(m.at, now), key: day });
    const first = newDay || !prev || prev.from !== m.from || prev.to !== m.to || m.at - prev.at > GROUP_MS;
    rows.push({ kind: 'message', message: m, first });
    prev = m;
  }
  return rows;
}
