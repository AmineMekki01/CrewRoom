import type { Db } from './db';
import type { Embedder } from './embedder';
import type { HistoryHit, MemoryNote, NoteInput, NoteKind, NoteScope, RecallResult } from '../shared/types';

interface NoteRow {
  id: number; project_id: number | null; character: string | null; scope: NoteScope; kind: NoteKind; text: string;
  sources: string; ticket_id: number | null; superseded_by: number | null; created_at: number; updated_at: number;
}

const toNote = (r: NoteRow): MemoryNote => ({
  id: r.id, projectId: r.project_id, character: r.character, scope: r.scope, kind: r.kind, text: r.text,
  sources: JSON.parse(r.sources), ticketId: r.ticket_id, supersededBy: r.superseded_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

const toBlob = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
// Copy first: a Float32Array view needs a 4-byte aligned offset, which a Buffer from SQLite may not have.
const fromBlob = (b: Buffer) => new Float32Array(new Uint8Array(b).buffer);
const dot = (a: Float32Array, b: Float32Array) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
/** Vector-only matches below this similarity are noise, not recall. */
const MIN_SIMILARITY = 0.2; // all-MiniLM: related short texts score ~0.2-0.5, unrelated ~0
const RETRY_MS = 10 * 60_000;

/** Reciprocal rank fusion of ranked id lists (keyword + vector), ties broken by `tie` (higher first). */
function fuse(lists: number[][], tie: (id: number) => number): number[] {
  const score = new Map<number, number>();
  for (const l of lists) l.forEach((id, rank) => score.set(id, (score.get(id) ?? 0) + 1 / (60 + rank + 1)));
  return [...score.keys()].sort((a, b) => score.get(b)! - score.get(a)! || tie(b) - tie(a));
}

/** Free text → a safe FTS5 query: each word quoted, any of them matching. null when there are no words. */
export function ftsQuery(text: string): string | null {
  const words = [...new Set((text.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? []))].slice(0, 32);
  return words.length ? words.map((w) => `"${w}"`).join(' OR ') : null;
}

// Notes an agent in this project (as this character) may see: the project's, the character's, the user's.
const VISIBLE = `superseded_by IS NULL AND ((scope = 'project' AND project_id = @projectId) OR scope = 'user'
  OR (scope = 'character' AND character = @character))`;

/** Long-term memory (spec §10, §22): notes and history chunks in the app's SQLite file. */
export class Memory {
  private downUntil = 0;

  constructor(readonly db: Db, private embedder: Embedder | null = null) {}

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

  /** Embeds notes and history chunks that have no vector yet. Returns how many were done. */
  async embedPending(): Promise<number> {
    let done = 0;
    for (const table of ['memory_notes', 'chunks']) {
      for (;;) {
        const rows = this.db.prepare(`SELECT id, text FROM ${table} WHERE embedding IS NULL LIMIT 32`).all() as { id: number; text: string }[];
        if (!rows.length) break;
        const vs = await this.vectors(rows.map((r) => r.text));
        if (!vs) return done;
        const set = this.db.prepare(`UPDATE ${table} SET embedding = ? WHERE id = ?`);
        this.db.transaction(() => rows.forEach((r, i) => set.run(toBlob(vs[i]), r.id)))();
        done += rows.length;
      }
    }
    return done;
  }

  /** Hybrid search (spec §10, §22): keyword (BM25) and meaning (vectors), merged by rank; notes, then history. */
  async search(query: string, o: { projectId: number; character?: string; limit?: number }): Promise<RecallResult> {
    const limit = o.limit ?? 8;
    const params = { projectId: o.projectId, character: o.character ?? null };
    const [qv] = (await this.vectors([query])) ?? [];
    const near = (sql: string): number[] => {
      if (!qv) return [];
      const rows = this.db.prepare(sql).all(params) as { id: number; embedding: Buffer }[];
      return rows.map((r) => ({ id: r.id, s: dot(qv, fromBlob(r.embedding)) })).filter((r) => r.s >= MIN_SIMILARITY)
        .sort((a, b) => b.s - a.s).slice(0, 50).map((r) => r.id);
    };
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

  addNote(n: NoteInput): MemoryNote {
    const now = Date.now();
    const r = this.db.prepare(`INSERT INTO memory_notes (project_id, character, scope, kind, text, sources, ticket_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(n.scope === 'project' ? n.projectId ?? null : null, n.scope === 'character' ? n.character ?? null : null,
      n.scope, n.kind, n.text.trim(), JSON.stringify(n.sources ?? []), n.ticketId ?? null, now, now);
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

  /** A newer note takes over; the old one is kept, marked, and never shown to agents again. */
  replaceNote(oldId: number, n: NoteInput): MemoryNote {
    return this.db.transaction(() => {
      const added = this.addNote(n);
      this.db.prepare('UPDATE memory_notes SET superseded_by = ? WHERE id = ?').run(added.id, oldId);
      return added;
    })();
  }

  deleteNote(id: number): void {
    this.db.prepare('UPDATE memory_notes SET superseded_by = NULL WHERE superseded_by = ?').run(id);
    this.db.prepare('DELETE FROM memory_notes WHERE id = ?').run(id);
  }

  listNotes(f: { projectId?: number; scope?: NoteScope; character?: string; ticketId?: number; includeReplaced?: boolean }): MemoryNote[] {
    const where: string[] = [];
    if (!f.includeReplaced) where.push('superseded_by IS NULL');
    if (f.projectId != null) where.push("(scope != 'project' OR project_id = @projectId)");
    if (f.scope) where.push('scope = @scope');
    if (f.character) where.push('character = @character');
    if (f.ticketId != null) where.push('ticket_id = @ticketId');
    const sql = `SELECT * FROM memory_notes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC, id DESC`;
    return (this.db.prepare(sql).all({ projectId: f.projectId ?? null, scope: f.scope ?? null, character: f.character ?? null, ticketId: f.ticketId ?? null }) as NoteRow[]).map(toNote);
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
    return { preferences, lessons: pick("scope = 'character'", 5), project: pick("scope = 'project'", 15) };
  }
}
