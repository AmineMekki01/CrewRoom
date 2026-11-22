import type { Db } from './db';
import type { Embedder } from './embedder';
import type { MemoryNote, NoteInput, NoteKind, NoteScope } from '../shared/types';

interface NoteRow {
  id: number; project_id: number | null; character: string | null; scope: NoteScope; kind: NoteKind; text: string;
  sources: string; ticket_id: number | null; superseded_by: number | null; created_at: number; updated_at: number;
}

const toNote = (r: NoteRow): MemoryNote => ({
  id: r.id, projectId: r.project_id, character: r.character, scope: r.scope, kind: r.kind, text: r.text,
  sources: JSON.parse(r.sources), ticketId: r.ticket_id, supersededBy: r.superseded_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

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
  constructor(readonly db: Db, protected embedder: Embedder | null = null) {}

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
