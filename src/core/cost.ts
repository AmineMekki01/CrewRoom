import type { Db } from './db';

export interface Turn { ts: number; costUsd: number; inputTokens: number; outputTokens: number }
export interface Spend { usd: number; inputTokens: number; outputTokens: number }

/**
 * What a session spent, from its turn_done events in order. Claude and OpenCode report the session's running total,
 * which starts again from 0 when the tool's process restarts; Codex reports tokens only (cost 0). Only turns from
 * `since` count (their cost is still measured against the turn before).
 */
export function addTurns(turns: Turn[], since = 0): Spend {
  let last = 0;
  const out: Spend = { usd: 0, inputTokens: 0, outputTokens: 0 };
  for (const t of turns) {
    const spent = t.costUsd >= last ? t.costUsd - last : t.costUsd;
    last = t.costUsd;
    if (t.ts < since) continue;
    out.usd += spent;
    out.inputTokens += t.inputTokens;
    out.outputTokens += t.outputTokens;
  }
  out.usd = Math.round(out.usd * 1e4) / 1e4;
  return out;
}

/** Each session's turns, from rows of (session_id, ts, payload) for turn_done events in id order. */
export function turnsBySession(rows: TurnRow[]): Map<number, Turn[]> {
  const out = new Map<number, Turn[]>();
  for (const r of rows) {
    const e = JSON.parse(r.payload);
    const list = out.get(r.session_id) ?? [];
    list.push({ ts: r.ts, costUsd: e.costUsd ?? 0, inputTokens: e.inputTokens ?? 0, outputTokens: e.outputTokens ?? 0 });
    out.set(r.session_id, list);
  }
  return out;
}

export type TurnRow = { session_id: number; ts: number; payload: string };

/** turn_done rows of a project's sessions (or of one account's), in order. */
export function turnRows(db: Db, o: { projectId?: number; accountId?: number; since?: number }): TurnRow[] {
  const where = o.projectId != null ? 's.project_id = ?' : 's.account_id = ?';
  // A session counts for `since` when it did anything after it; its earlier turns are needed to measure the first one.
  return db.prepare(`SELECT e.session_id, e.ts, e.payload FROM events e JOIN sessions s ON s.id = e.session_id
    WHERE ${where} AND e.kind = 'turn_done' AND e.session_id IN (SELECT session_id FROM events WHERE kind = 'turn_done' AND ts >= ?)
    ORDER BY e.id`).all(o.projectId ?? o.accountId, o.since ?? 0) as TurnRow[];
}
