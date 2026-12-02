import type { Db } from '../data/db';
import type { Embedder } from './embedder';
import type { ChiefHit, HistoryHit, Summary, SummaryKind, MemoryNote, NoteInput, NoteKind, NoteOrigin, NoteScope, RecallResult, StoredEvent } from '../../shared/types';

interface NoteRow {
  id: number; project_id: number | null; character: string | null; scope: NoteScope; kind: NoteKind; text: string;
  sources: string; ticket_id: number | null; superseded_by: number | null; created_at: number; updated_at: number;
  origin: NoteOrigin; author: string | null; edited_at: number | null;
}

const toNote = (r: NoteRow): MemoryNote => ({
  id: r.id, projectId: r.project_id, character: r.character, scope: r.scope, kind: r.kind, text: r.text,
  sources: JSON.parse(r.sources), ticketId: r.ticket_id, supersededBy: r.superseded_by, createdAt: r.created_at, updatedAt: r.updated_at,
  origin: r.origin, author: r.author, editedAt: r.edited_at,
});

const toBlob = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
// Copy first: a Float32Array view needs a 4-byte aligned offset, which a Buffer from SQLite may not have.
const fromBlob = (b: Buffer) => new Float32Array(new Uint8Array(b).buffer);
const dot = (a: Float32Array, b: Float32Array) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
/** Vector-only matches below this similarity are noise, not recall. */
const MIN_SIMILARITY = 0.2; // all-MiniLM: related short texts score ~0.2-0.5, unrelated ~0
const RETRY_MS = 10 * 60_000;
/** A search doesn't wait longer than this for the model (first download, slow load): it uses keywords instead. */
const QUERY_WAIT_MS = 1500;
/**
 * Small batches with a yield between them: the ONNX runtime runs on the main thread, so a big backfill must not
 * freeze the app. ponytail: move the embedder into a worker thread if long histories still stutter.
 */
const BATCH = 4; // measured: 8 history chunks block ~170 ms, 32 ~770 ms

/** Reciprocal rank fusion of ranked id lists (keyword + vector), ties broken by `tie` (higher first). */
function fuse(lists: number[][], tie: (id: number) => number): number[] {
  const score = new Map<number, number>();
  for (const l of lists) l.forEach((id, rank) => score.set(id, (score.get(id) ?? 0) + 1 / (60 + rank + 1)));
  return [...score.keys()].sort((a, b) => score.get(b)! - score.get(a)! || tie(b) - tie(a));
}

const CHUNK = 2000; // ~500 tokens (spec §10)
const MAX_LINE = 4000;
const PAGE = 8000;
const SUMMARY_COLUMNS = 'id, project_id AS projectId, kind, ref, period_start AS periodStart, period_end AS periodEnd, text';

/** One readable line per event, or null for events that aren't history (usage, permissions, turn ends). */
export function eventLine(se: StoredEvent, character: string): string | null {
  const e = se.event;
  switch (e.kind) {
    case 'user_text': return `User: ${e.text}`;
    case 'assistant_text': return `${character}: ${e.text}`;
    case 'message_in': return `From ${e.from}: ${e.text}`;
    case 'tool_call': return `${character} ran ${e.name}: ${JSON.stringify(e.input ?? {}).slice(0, 300)}`;
    case 'tool_result': return `Result: ${e.text.slice(0, 500)}`;
    default: return null;
  }
}

/** A session's events as ~2000-character chunks; a line is only split when it's over 4000 characters. */
export function chunkEvents(events: StoredEvent[], character: string): { firstEvent: number; lastEvent: number; text: string }[] {
  const out: { firstEvent: number; lastEvent: number; text: string }[] = [];
  let cur: { firstEvent: number; lastEvent: number; text: string } | null = null;
  for (const se of events) {
    const line = eventLine(se, character);
    if (line == null) continue;
    for (let i = 0; i < line.length; i += MAX_LINE) {
      const piece = line.slice(i, i + MAX_LINE);
      if (cur && cur.text.length + piece.length + 1 > CHUNK) { out.push(cur); cur = null; }
      if (cur) { cur.lastEvent = se.id; cur.text += `\n${piece}`; } else cur = { firstEvent: se.id, lastEvent: se.id, text: piece };
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Free text → a safe FTS5 query: each word quoted, any of them matching. null when there are no words. */
export function ftsQuery(text: string): string | null {
  const words = [...new Set((text.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? []))].slice(0, 32);
  return words.length ? words.map((w) => `"${w}"`).join(' OR ') : null;
}

// Notes an agent in this project (as this character) may see: the project's, the character's, the user's.
// No character (the user's own Memory screen, the note writer): every character's notes.
const VISIBLE = `superseded_by IS NULL AND ((scope = 'project' AND project_id = @projectId) OR scope = 'user'
  OR (scope = 'character' AND (@character IS NULL OR character = @character)))`;

/** Long-term memory (spec §10, §22): notes and history chunks in the app's SQLite file. */
export class Memory {
  private downUntil = 0;

  constructor(readonly db: Db, private embedder: Embedder | null = null) {}

  private queue: Promise<unknown> = Promise.resolve();
  private queued = new Set<number>();

  /** Indexes a session's new events (after its last chunk), then embeds. Returns how many chunks were added. */
  async indexSession(sessionId: number): Promise<number> {
    const s = this.db.prepare('SELECT project_id AS projectId, character FROM sessions WHERE id = ?').get(sessionId) as { projectId: number; character: string } | undefined;
    if (!s) return 0;
    const after = (this.db.prepare('SELECT MAX(last_event) AS m FROM chunks WHERE session_id = ?').get(sessionId) as { m: number | null }).m ?? 0;
    const events = (this.db.prepare('SELECT id, session_id AS sessionId, ts, payload FROM events WHERE session_id = ? AND id > ? ORDER BY id').all(sessionId, after) as
      { id: number; sessionId: number; ts: number; payload: string }[]).map((r) => ({ id: r.id, sessionId: r.sessionId, ts: r.ts, event: JSON.parse(r.payload) }));
    const chunks = chunkEvents(events, s.character);
    const add = this.db.prepare('INSERT INTO chunks (session_id, project_id, first_event, last_event, text, at) VALUES (?, ?, ?, ?, ?, ?)');
    const at = new Map(events.map((e) => [e.id, e.ts]));
    this.db.transaction(() => chunks.forEach((c) => add.run(sessionId, s.projectId, c.firstEvent, c.lastEvent, c.text, at.get(c.lastEvent))))();
    await this.embedPending();
    return chunks.length;
  }

  /** Indexes in the background, one run at a time; a session already waiting isn't queued twice. */
  queueIndex(sessionId: number): void {
    if (this.queued.has(sessionId)) return;
    this.queued.add(sessionId);
    this.queue = this.queue.then(() => { this.queued.delete(sessionId); return this.indexSession(sessionId); })
      .catch((e) => console.error(`memory: indexing session ${sessionId} failed:`, e));
  }

  /** Indexes every session's history not indexed yet (startup backfill). */
  async indexAll(): Promise<void> {
    for (const { id } of this.db.prepare('SELECT id FROM sessions ORDER BY id').all() as { id: number }[]) this.queueIndex(id);
    await this.queue;
  }

  /** A session's events fromEvent..toEvent as lines prefixed [e<id>], at most 8000 characters. */
  history(sessionId: number, fromEvent: number, toEvent: number): string {
    const s = this.db.prepare('SELECT character FROM sessions WHERE id = ?').get(sessionId) as { character: string } | undefined;
    if (!s) return '';
    const rows = this.db.prepare('SELECT id, session_id AS sessionId, ts, payload FROM events WHERE session_id = ? AND id BETWEEN ? AND ? ORDER BY id')
      .all(sessionId, fromEvent, toEvent) as { id: number; sessionId: number; ts: number; payload: string }[];
    const lines = rows.map((r) => { const l = eventLine({ id: r.id, sessionId: r.sessionId, ts: r.ts, event: JSON.parse(r.payload) }, s.character); return l && `[e${r.id}] ${l}`; });
    return lines.filter(Boolean).join('\n').slice(0, 8000);
  }

  /**
   * The chief's read_session: a session's lines from fromEvent on, at most PAGE characters, cut at a line. next is the
   * first event left out (null at the end). A line too long for a page alone is cut, so reading always moves on.
   */
  page(sessionId: number, fromEvent = 0): { text: string; next: number | null } {
    const s = this.db.prepare('SELECT character FROM sessions WHERE id = ?').get(sessionId) as { character: string } | undefined;
    if (!s) return { text: '', next: null };
    const rows = this.db.prepare('SELECT id, session_id AS sessionId, ts, payload FROM events WHERE session_id = ? AND id >= ? ORDER BY id')
      .iterate(sessionId, fromEvent) as Iterable<{ id: number; sessionId: number; ts: number; payload: string }>;
    const out: string[] = [];
    let size = 0;
    for (const r of rows) {
      const l = eventLine({ id: r.id, sessionId: r.sessionId, ts: r.ts, event: JSON.parse(r.payload) }, s.character);
      if (l == null) continue;
      const line = `[e${r.id}] ${l}`;
      if (!out.length) { out.push(line.slice(0, PAGE)); size = out[0].length; continue; }
      if (size + 1 + line.length > PAGE) return { text: out.join('\n'), next: r.id };
      out.push(line); size += 1 + line.length;
    }
    return { text: out.join('\n'), next: null };
  }

  setEmbedder(e: Embedder | null): void {
    this.embedder = e;
    this.downUntil = 0;
  }

  /** Vectors for texts, or null when there's no model right now (offline, failed download): callers use keywords. */
  private async vectors(texts: string[]): Promise<Float32Array[] | null> {
    if (!this.embedder || Date.now() < this.downUntil) return null;
    try {
      return await this.embedder.embed(texts);
    } catch (e) {
      console.error('memory: embedding model unavailable, using keyword search for now:', (e as Error).message);
      this.downUntil = Date.now() + RETRY_MS;
      return null;
    }
  }

  private embedding: Promise<number> | null = null;

  /** Embeds notes and history chunks that have no vector yet; one run at a time. Returns how many were done. */
  embedPending(): Promise<number> {
    this.embedding ??= this.embedAll().finally(() => { this.embedding = null; });
    return this.embedding;
  }

  private async embedAll(): Promise<number> {
    let done = 0;
    for (const table of ['memory_notes', 'summaries', 'chunks']) {
      for (;;) {
        const rows = this.db.prepare(`SELECT id, text FROM ${table} WHERE embedding IS NULL LIMIT ${BATCH}`).all() as { id: number; text: string }[];
        if (!rows.length) break;
        const vs = await this.vectors(rows.map((r) => r.text));
        if (!vs) return done;
        const set = this.db.prepare(`UPDATE ${table} SET embedding = ? WHERE id = ?`);
        this.db.transaction(() => rows.forEach((r, i) => set.run(toBlob(vs[i]), r.id)))();
        done += rows.length;
        await new Promise((r) => setImmediate(r));
      }
    }
    return done;
  }

  /** Hybrid search (spec §10, §22): keyword (BM25) and meaning (vectors), merged by rank; notes, then history. */
  async search(query: string, o: { projectId: number; character?: string; limit?: number }): Promise<RecallResult> {
    const limit = o.limit ?? 8;
    const params = { projectId: o.projectId, character: o.character ?? null };
    const qv = await this.queryVector(query);
    const near = (sql: string): number[] => this.nearest(qv, sql, params);
    // Notes.
    const kwNotes = this.keywordNotes(query, o.projectId, o.character, 50);
    const vecNotes = near(`SELECT id, embedding FROM memory_notes WHERE embedding IS NOT NULL AND ${VISIBLE}`);
    const noteIds = fuse([kwNotes.map((n) => n.id), vecNotes], (id) => this.getNote(id)?.updatedAt ?? 0).slice(0, limit);
    // History of this project.
    const q = ftsQuery(query);
    const kwChunks = q ? (this.db.prepare(`SELECT c.id FROM chunks_fts f JOIN chunks c ON c.id = f.rowid
      WHERE chunks_fts MATCH @q AND c.project_id = @projectId ORDER BY bm25(chunks_fts) LIMIT 50`).all({ q, projectId: o.projectId }) as { id: number }[]).map((r) => r.id) : [];
    const vecChunks = near('SELECT id, embedding FROM chunks WHERE embedding IS NOT NULL AND project_id = @projectId');
    const chunkIds = fuse([kwChunks, vecChunks], (id) => id).slice(0, limit);
    const hit = this.db.prepare(`SELECT c.id AS chunkId, c.session_id AS sessionId, s.character, c.first_event AS firstEvent,
      c.last_event AS lastEvent, c.text FROM chunks c JOIN sessions s ON s.id = c.session_id WHERE c.id = ?`);
    return { notes: noteIds.map((id) => this.getNote(id)!), history: chunkIds.map((id) => hit.get(id) as HistoryHit) };
  }

  /** The query's vector, or null when the model is missing or slow (keywords only then). */
  private async queryVector(query: string): Promise<Float32Array | null> {
    const vs = await Promise.race([this.vectors([query]), new Promise<null>((r) => setTimeout(() => r(null), QUERY_WAIT_MS))]);
    return vs?.[0] ?? null;
  }

  /** Ids of rows (id, embedding) closest to qv, best first, above the noise floor. */
  private nearest(qv: Float32Array | null, sql: string, params: object): number[] {
    if (!qv) return [];
    // ponytail: brute-force vectors over every row; ~1M chunks ≈ a few hundred ms. Switch to sqlite-vec past that.
    const rows = this.db.prepare(sql).all(params) as { id: number; embedding: Buffer }[];
    return rows.map((r) => ({ id: r.id, s: dot(qv, fromBlob(r.embedding)) })).filter((r) => r.s >= MIN_SIMILARITY)
      .sort((a, b) => b.s - a.s).slice(0, 50).map((r) => r.id);
  }

  /**
   * The chief's search (spec 2026-12-02): every project and all time, keyword + meaning, fused by rank. Live notes
   * first, then history; each hit says which project, when, which session and ticket.
   */
  async searchAll(query: string, o: { projectId?: number; from?: number; to?: number; limit?: number } = {}): Promise<ChiefHit[]> {
    const limit = o.limit ?? 10;
    const params = { projectId: o.projectId ?? null, from: o.from ?? 0, to: o.to ?? Number.MAX_SAFE_INTEGER };
    const qv = await this.queryVector(query);
    const q = ftsQuery(query);
    const names = new Map((this.db.prepare('SELECT id, name FROM projects').all() as { id: number; name: string }[]).map((r) => [r.id, r.name]));
    // Never the chief's own home: it must not cite its own earlier answers as sources.
    const visible = 'NOT IN (SELECT id FROM projects WHERE hidden = 1)';
    // Notes: user and character notes have no project; a project filter keeps only that project's.
    const noteWhere = `(n.project_id IS NULL OR n.project_id ${visible}) AND n.superseded_by IS NULL AND n.updated_at BETWEEN @from AND @to AND (@projectId IS NULL OR n.project_id = @projectId)`;
    const kwNotes = q ? (this.db.prepare(`SELECT n.id FROM memory_notes_fts f JOIN memory_notes n ON n.id = f.rowid
      WHERE memory_notes_fts MATCH @q AND ${noteWhere} ORDER BY bm25(memory_notes_fts) LIMIT 50`).all({ ...params, q }) as { id: number }[]).map((r) => r.id) : [];
    const vecNotes = this.nearest(qv, `SELECT n.id, n.embedding FROM memory_notes n WHERE n.embedding IS NOT NULL AND ${noteWhere}`, params);
    const notes = fuse([kwNotes, vecNotes], (id) => this.getNote(id)?.updatedAt ?? 0).slice(0, limit).map((id): ChiefHit => {
      const n = this.getNote(id)!;
      return { kind: 'note', id, projectId: n.projectId, projectName: n.projectId == null ? null : names.get(n.projectId) ?? null, at: n.updatedAt,
        sessionId: null, ticketId: n.ticketId, character: n.character, text: n.text };
    });
    const sumWhere = `s.project_id ${visible} AND s.period_end BETWEEN @from AND @to AND (@projectId IS NULL OR s.project_id = @projectId)`;
    const kwSums = q ? (this.db.prepare(`SELECT s.id FROM summaries_fts f JOIN summaries s ON s.id = f.rowid
      WHERE summaries_fts MATCH @q AND ${sumWhere} ORDER BY bm25(summaries_fts) LIMIT 50`).all({ ...params, q }) as { id: number }[]).map((r) => r.id) : [];
    const vecSums = this.nearest(qv, `SELECT s.id, s.embedding FROM summaries s WHERE s.embedding IS NOT NULL AND ${sumWhere}`, params);
    const sumRow = this.db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM summaries WHERE id = ?`);
    const summaries = fuse([kwSums, vecSums], (id) => id).slice(0, limit).map((id): ChiefHit => {
      const r = sumRow.get(id) as Summary;
      return { kind: 'summary', id, projectId: r.projectId, projectName: names.get(r.projectId) ?? null, at: r.periodEnd,
        sessionId: r.kind === 'chat' ? Number(r.ref) : null, ticketId: r.kind === 'ticket' ? Number(r.ref) : null, character: null,
        text: r.kind === 'month' ? `${r.ref}: ${r.text}` : r.text };
    });
    const chunkWhere = `c.project_id ${visible} AND c.at BETWEEN @from AND @to AND (@projectId IS NULL OR c.project_id = @projectId)`;
    const kwChunks = q ? (this.db.prepare(`SELECT c.id FROM chunks_fts f JOIN chunks c ON c.id = f.rowid
      WHERE chunks_fts MATCH @q AND ${chunkWhere} ORDER BY bm25(chunks_fts) LIMIT 50`).all({ ...params, q }) as { id: number }[]).map((r) => r.id) : [];
    const vecChunks = this.nearest(qv, `SELECT c.id, c.embedding FROM chunks c WHERE c.embedding IS NOT NULL AND ${chunkWhere}`, params);
    const hit = this.db.prepare(`SELECT c.id, c.project_id AS projectId, c.at, c.session_id AS sessionId, s.ticket_id AS ticketId, s.character,
      c.first_event AS firstEvent, c.text FROM chunks c JOIN sessions s ON s.id = c.session_id WHERE c.id = ?`);
    const history = fuse([kwChunks, vecChunks], (id) => id).slice(0, limit).map((id): ChiefHit => {
      const r = hit.get(id) as Omit<ChiefHit, 'kind' | 'projectName'>;
      return { kind: 'history', ...r, projectName: names.get(r.projectId!) ?? null };
    });
    return [...notes, ...summaries, ...history];
  }

  /** Writes a summary, or rewrites the one for the same (project, kind, ref) in place (its vector is redone). */
  putSummary(x: Omit<Summary, 'id'>): Summary {
    this.db.prepare(`INSERT INTO summaries (project_id, kind, ref, period_start, period_end, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (project_id, kind, ref) DO UPDATE SET period_start = excluded.period_start, period_end = excluded.period_end,
      text = excluded.text, embedding = NULL`).run(x.projectId, x.kind, x.ref, x.periodStart, x.periodEnd, x.text.trim(), Date.now());
    void this.embedPending();
    return this.getSummary(x.projectId, x.kind, x.ref)!;
  }

  getSummary(projectId: number, kind: SummaryKind, ref: string): Summary | undefined {
    return this.db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM summaries WHERE project_id = ? AND kind = ? AND ref = ?`).get(projectId, kind, ref) as Summary | undefined;
  }

  /** A project's ticket and chat summaries that ended in [from, to), oldest first. */
  summariesBetween(projectId: number, from: number, to: number): Summary[] {
    return this.db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM summaries WHERE project_id = ? AND kind != 'month' AND period_end >= ? AND period_end < ?
      ORDER BY period_end`).all(projectId, from, to) as Summary[];
  }

  addNote(n: NoteInput): MemoryNote {
    const now = Date.now();
    const r = this.db.prepare(`INSERT INTO memory_notes (project_id, character, scope, kind, text, sources, ticket_id, created_at, updated_at, origin, author)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(n.scope === 'project' ? n.projectId ?? null : null, n.scope === 'character' ? n.character ?? null : null,
      n.scope, n.kind, n.text.trim(), JSON.stringify(n.sources ?? []), n.ticketId ?? null, now, now, n.origin ?? 'auto', n.author ?? null);
    return this.getNote(Number(r.lastInsertRowid))!;
  }

  getNote(id: number): MemoryNote | undefined {
    const r = this.db.prepare('SELECT * FROM memory_notes WHERE id = ?').get(id) as NoteRow | undefined;
    return r && toNote(r);
  }

  updateNote(id: number, patch: { text?: string; kind?: NoteKind }): MemoryNote {
    const n = this.getNote(id);
    if (!n) throw new Error(`no note ${id}`);
    this.db.prepare('UPDATE memory_notes SET text = ?, kind = ?, embedding = NULL, updated_at = ? WHERE id = ?')
      .run(patch.text?.trim() ?? n.text, patch.kind ?? n.kind, Math.max(Date.now(), n.updatedAt + 1), id);
    return this.getNote(id)!;
  }

  /** You changed a note: it becomes yours, so Crewroom's writer and the agents leave it alone from then on. */
  editByYou(id: number, text: string, kind?: NoteKind): MemoryNote {
    const n = this.getNote(id);
    if (n && n.text === text.trim() && (kind ?? n.kind) === n.kind) return n; // saved unchanged: still not the user's
    this.updateNote(id, { text, kind });
    this.db.prepare('UPDATE memory_notes SET edited_at = ? WHERE id = ?').run(Date.now(), id);
    return this.getNote(id)!;
  }

  /** A note you wrote or edited: your word, which only you change. */
  yours(id: number): boolean {
    const n = this.getNote(id);
    return !!n && (n.origin === 'you' || n.editedAt != null);
  }

  /** A newer note takes over; the old one is kept, marked, and never shown to agents again. */
  replaceNote(oldId: number, n: NoteInput): MemoryNote {
    return this.db.transaction(() => {
      const added = this.addNote(n);
      this.db.prepare('UPDATE memory_notes SET superseded_by = ? WHERE id = ?').run(added.id, oldId);
      return added;
    })();
  }

  deleteNote(id: number): void {
    // Notes it replaced stay replaced: deleting a bad correction must not bring an outdated fact back.
    this.db.prepare('DELETE FROM memory_notes WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM note_uses WHERE note_id = ?').run(id);
  }

  listNotes(f: { projectId?: number; scope?: NoteScope; character?: string; ticketId?: number; includeReplaced?: boolean }): MemoryNote[] {
    const where: string[] = [];
    if (!f.includeReplaced) where.push('superseded_by IS NULL');
    if (f.projectId != null) where.push("(scope != 'project' OR project_id = @projectId)");
    if (f.scope) where.push('scope = @scope');
    if (f.character) where.push('character = @character');
    if (f.ticketId != null) where.push('ticket_id = @ticketId');
    const sql = `SELECT * FROM memory_notes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC, id DESC`;
    const notes = (this.db.prepare(sql).all({ projectId: f.projectId ?? null, scope: f.scope ?? null, character: f.character ?? null, ticketId: f.ticketId ?? null }) as NoteRow[]).map(toNote);
    return this.withUses(notes);
  }

  /** Notes reached an agent: put in its instructions (`prompt`) or found with recall. One count per session and way. */
  recordUse(noteIds: number[], o: { sessionId: number; ticketId: number | null; how: 'prompt' | 'recall' }): void {
    const ins = this.db.prepare('INSERT OR IGNORE INTO note_uses (note_id, session_id, ticket_id, how, at) VALUES (?, ?, ?, ?, ?)');
    const now = Date.now();
    this.db.transaction(() => { for (const id of new Set(noteIds)) ins.run(id, o.sessionId, o.ticketId, o.how, now); })();
  }

  /** Each note with where it was used: how many sessions, which tickets, when last. */
  private withUses(notes: MemoryNote[]): MemoryNote[] {
    if (!notes.length) return notes;
    const rows = this.db.prepare(`SELECT note_id, COUNT(DISTINCT session_id) AS sessions, GROUP_CONCAT(DISTINCT ticket_id) AS tickets, MAX(at) AS last
      FROM note_uses WHERE note_id IN (${notes.map(() => '?').join(',')}) GROUP BY note_id`).all(...notes.map((n) => n.id)) as { note_id: number; sessions: number; tickets: string | null; last: number }[];
    const by = new Map(rows.map((r) => [r.note_id, r]));
    return notes.map((n) => {
      const r = by.get(n.id);
      return { ...n, uses: r ? { sessions: r.sessions, tickets: (r.tickets ?? '').split(',').filter(Boolean).map(Number).sort((a, b) => a - b), lastAt: r.last } : { sessions: 0, tickets: [], lastAt: null } };
    });
  }

  /** Whether an agent in this project (as this character) may see and change the note. */
  visible(id: number, projectId: number, character?: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM memory_notes WHERE id = @id AND ${VISIBLE}`).get({ id, projectId, character: character ?? null });
  }

  /** Live notes ranked by keyword match (BM25), newest first on ties. */
  keywordNotes(query: string, projectId: number, character: string | undefined, limit: number, where = ''): MemoryNote[] {
    const q = ftsQuery(query);
    if (!q) return [];
    return (this.db.prepare(`SELECT n.* FROM memory_notes_fts f JOIN memory_notes n ON n.id = f.rowid
      WHERE memory_notes_fts MATCH @q AND ${VISIBLE} ${where} ORDER BY bm25(memory_notes_fts), n.updated_at DESC LIMIT @limit`)
      .all({ q, projectId, character: character ?? null, limit }) as NoteRow[]).map(toNote);
  }

  /** What goes in an agent's prompt at session start (spec §22): keyword ranking, as session setup is synchronous. */
  forPrompt(o: { projectId: number; character: string; text: string }): { preferences: MemoryNote[]; lessons: MemoryNote[]; project: MemoryNote[] } {
    const pick = (where: string, limit: number) => {
      const hits = this.keywordNotes(o.text, o.projectId, o.character, limit, `AND ${where}`);
      const rest = (this.db.prepare(`SELECT * FROM memory_notes WHERE ${VISIBLE} AND ${where} ORDER BY updated_at DESC, id DESC LIMIT @limit`)
        .all({ projectId: o.projectId, character: o.character, limit }) as NoteRow[]).map(toNote);
      return [...hits, ...rest.filter((r) => !hits.some((h) => h.id === r.id))].slice(0, limit);
    };
    const preferences = (this.db.prepare(`SELECT * FROM memory_notes WHERE scope = 'user' AND superseded_by IS NULL ORDER BY updated_at DESC LIMIT 30`)
      .all() as NoteRow[]).map(toNote);
    // The user's own notes for this character always come first: they asked for them; the rest fill up to the cap.
    const lessons = (() => {
      const yours = (this.db.prepare(`SELECT * FROM memory_notes WHERE ${VISIBLE} AND scope = 'character' AND (origin = 'you' OR edited_at IS NOT NULL)
        ORDER BY updated_at DESC, id DESC LIMIT 5`).all({ projectId: o.projectId, character: o.character }) as NoteRow[]).map(toNote);
      return [...yours, ...pick("scope = 'character'", 5).filter((n) => !yours.some((y) => y.id === n.id))].slice(0, 5);
    })();
    return { preferences, lessons, project: pick("scope = 'project'", 15) };
  }
}
