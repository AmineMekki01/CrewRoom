import path from 'node:path';
import type { Db } from './db';
import type { Project, Session, StoredEvent, SwarmEvent } from '../shared/types';

type Row = Record<string, any>;

const toProject = (r: Row): Project => ({ id: r.id, path: r.path, name: r.name, createdAt: r.created_at });
const toSession = (r: Row): Session => ({
  id: r.id,
  projectId: r.project_id,
  character: r.character,
  provider: r.provider,
  nativeId: r.native_id,
  model: r.model,
  status: r.status,
  title: r.title,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const sessionColumns = { nativeId: 'native_id', model: 'model', status: 'status', title: 'title' } as const;

export class Store {
  constructor(private db: Db) {}

  addProject(dir: string): Project {
    this.db
      .prepare('INSERT OR IGNORE INTO projects (path, name, created_at) VALUES (?, ?, ?)')
      .run(dir, path.basename(dir), Date.now());
    return toProject(this.db.prepare('SELECT * FROM projects WHERE path = ?').get(dir) as Row);
  }

  getProject(id: number): Project | undefined {
    const r = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Row | undefined;
    return r && toProject(r);
  }

  /** Deletes the project and all its sessions and history from the app (never touches the folder). */
  removeProject(id: number): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM events WHERE session_id IN (SELECT id FROM sessions WHERE project_id = ?)').run(id);
      this.db.prepare('DELETE FROM sessions WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    })();
  }

  listProjects(): Project[] {
    return (this.db.prepare('SELECT * FROM projects ORDER BY name').all() as Row[]).map(toProject);
  }

  createSession(i: { projectId: number; character: string; title: string }): Session {
    const now = Date.now();
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO sessions (project_id, character, provider, status, title, created_at, updated_at)
         VALUES (?, ?, 'claude-code', 'idle', ?, ?, ?)`,
      )
      .run(i.projectId, i.character, i.title, now, now);
    return this.getSession(Number(lastInsertRowid))!;
  }

  getSession(id: number): Session | undefined {
    const r = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Row | undefined;
    return r && toSession(r);
  }

  updateSession(id: number, patch: Partial<Pick<Session, 'nativeId' | 'model' | 'status' | 'title'>>): Session {
    const keys = Object.keys(patch) as (keyof typeof sessionColumns)[];
    if (keys.length) {
      const sets = keys.map((k) => `${sessionColumns[k]} = @${k}`).join(', ');
      this.db.prepare(`UPDATE sessions SET ${sets} WHERE id = @id`).run({ ...patch, id });
      this.touch(id);
    }
    return this.getSession(id)!;
  }

  listSessions(projectId: number): Session[] {
    return (
      this.db.prepare('SELECT * FROM sessions WHERE project_id = ? ORDER BY updated_at DESC, id DESC').all(projectId) as Row[]
    ).map(toSession);
  }

  appendEvent(sessionId: number, event: SwarmEvent): StoredEvent {
    const ts = Date.now();
    const { lastInsertRowid } = this.db
      .prepare('INSERT INTO events (session_id, ts, kind, payload) VALUES (?, ?, ?, ?)')
      .run(sessionId, ts, event.kind, JSON.stringify(event));
    this.touch(sessionId);
    return { id: Number(lastInsertRowid), sessionId, ts, event };
  }

  listEvents(sessionId: number): StoredEvent[] {
    return (this.db.prepare('SELECT * FROM events WHERE session_id = ? ORDER BY id').all(sessionId) as Row[]).map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      ts: r.ts,
      event: JSON.parse(r.payload),
    }));
  }

  markRunningAsIdle(): number {
    return this.db.prepare("UPDATE sessions SET status = 'idle' WHERE status = 'running'").run().changes;
  }

  // Strictly increasing per session, so ordering is stable even within one millisecond.
  private touch(id: number): void {
    this.db.prepare('UPDATE sessions SET updated_at = MAX(?, updated_at + 1) WHERE id = ?').run(Date.now(), id);
  }
}
