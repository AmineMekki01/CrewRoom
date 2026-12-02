import type { Db } from '../data/db';

export interface Turn { ts: number; costUsd: number; inputTokens: number; outputTokens: number; accountId?: number | null; restart?: boolean }
export interface Spend { usd: number; inputTokens: number; outputTokens: number }

/**
 * What a session spent, from its turn_done events in order, with a `restart` marker at each process start. Claude and
 * OpenCode report the process's running total (Claude starts a new process for most turns); Codex reports tokens
 * only (cost 0). Only turns from `since` that pass `only` count; each is still measured against the turn before.
 */
export function addTurns(turns: Turn[], since = 0, only: (t: Turn) => boolean = () => true): Spend {
  let last = 0;
  const out: Spend = { usd: 0, inputTokens: 0, outputTokens: 0 };
  for (const t of turns) {
    if (t.restart) { last = 0; continue; }
    const spent = t.costUsd >= last ? t.costUsd - last : t.costUsd; // a lower total: a restart we didn't see
    last = t.costUsd;
    if (t.ts < since || !only(t)) continue;
    out.usd += spent;
    out.inputTokens += t.inputTokens;
    out.outputTokens += t.outputTokens;
  }
  out.usd = Math.round(out.usd * 1e4) / 1e4;
  return out;
}

export type TurnRow = { session_id: number; account_id: number | null; ts: number; kind: string; payload: string };

/** Each session's turns and process starts, from turnRows. A turn without its account is the session's. */
export function turnsBySession(rows: TurnRow[]): Map<number, Turn[]> {
  const out = new Map<number, Turn[]>();
  for (const r of rows) {
    const list = out.get(r.session_id) ?? [];
    if (r.kind === 'session_started') list.push({ ts: r.ts, costUsd: 0, inputTokens: 0, outputTokens: 0, restart: true });
    else {
      const e = JSON.parse(r.payload);
      list.push({ ts: r.ts, costUsd: e.costUsd ?? 0, inputTokens: e.inputTokens ?? 0, outputTokens: e.outputTokens ?? 0, accountId: e.accountId ?? r.account_id });
    }
    out.set(r.session_id, list);
  }
  return out;
}

/**
 * Turns and process starts of a project's sessions, or of the sessions that ran on one account (now or before a
 * move). With `since`, only sessions with a turn from then (their earlier rows measure the first one).
 */
export function turnRows(db: Db, o: { projectId?: number; accountId?: number; since?: number }): TurnRow[] {
  const who = o.projectId != null
    ? 's.project_id = @id'
    : `(s.account_id = @id OR e.session_id IN (SELECT session_id FROM events WHERE kind = 'turn_done' AND json_extract(payload, '$.accountId') = @id))`;
  const recent = o.since ? `AND EXISTS (SELECT 1 FROM events x WHERE x.session_id = e.session_id AND x.kind = 'turn_done' AND x.ts >= @since)` : '';
  return db.prepare(`SELECT e.session_id, s.account_id, e.ts, e.kind, e.payload FROM events e JOIN sessions s ON s.id = e.session_id
    WHERE e.kind IN ('turn_done', 'session_started') AND ${who} ${recent} ORDER BY e.id`)
    .all({ id: o.projectId ?? o.accountId, since: o.since ?? 0 }) as TurnRow[];
}
