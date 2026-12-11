import fs from 'node:fs';
import Database from 'better-sqlite3';

export type Db = Database.Database;

/** @internal Exported for migration tests. */
export const migrations: string[] = [
  `CREATE TABLE projects (id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL);
   CREATE TABLE sessions (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id),
     character TEXT NOT NULL, provider TEXT NOT NULL, native_id TEXT, model TEXT, status TEXT NOT NULL,
     title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
   CREATE TABLE events (id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sessions(id),
     ts INTEGER NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL);
   CREATE INDEX events_by_session ON events(session_id, id);`,
  `ALTER TABLE projects ADD COLUMN default_branch TEXT;
   ALTER TABLE projects ADD COLUMN max_concurrent INTEGER NOT NULL DEFAULT 3;
   ALTER TABLE sessions ADD COLUMN role TEXT NOT NULL DEFAULT 'dev';
   ALTER TABLE sessions ADD COLUMN ticket_id INTEGER;
   ALTER TABLE sessions ADD COLUMN cwd TEXT;
   CREATE TABLE tickets (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id),
     title TEXT NOT NULL, spec TEXT NOT NULL, acceptance TEXT NOT NULL, depends_on TEXT NOT NULL,
     assignee TEXT NOT NULL, status TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', branch TEXT, worktree TEXT,
     port INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
   CREATE INDEX tickets_by_project ON tickets(project_id, id);`,
  `CREATE TABLE messages (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id), ticket_id INTEGER,
     from_name TEXT NOT NULL, to_name TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, read_at INTEGER);
   CREATE INDEX messages_by_project ON messages(project_id, id);`,
  `CREATE TABLE inbox (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id), kind TEXT NOT NULL,
     session_ids TEXT NOT NULL, ticket_id INTEGER, request_id TEXT, text TEXT NOT NULL, options TEXT, answer TEXT,
     created_at INTEGER NOT NULL, resolved_at INTEGER);
   CREATE INDEX inbox_open ON inbox(project_id, resolved_at);`,
  `CREATE TABLE proposals (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id), question TEXT NOT NULL,
     lead TEXT NOT NULL, features TEXT NOT NULL, picked TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL);`,
  `ALTER TABLE tickets ADD COLUMN issue INTEGER;
   ALTER TABLE tickets ADD COLUMN pr INTEGER;
   ALTER TABLE tickets ADD COLUMN reviewer TEXT;
   ALTER TABLE tickets ADD COLUMN qa TEXT;
   ALTER TABLE tickets ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE tickets ADD COLUMN verdicts TEXT NOT NULL DEFAULT '[]';
   ALTER TABLE projects ADD COLUMN github_repo TEXT;
   ALTER TABLE projects ADD COLUMN dev_command TEXT;`,
  `ALTER TABLE tickets ADD COLUMN round INTEGER NOT NULL DEFAULT 1;
   ALTER TABLE tickets ADD COLUMN app_round INTEGER NOT NULL DEFAULT 0;`,
  `CREATE TABLE memory_notes (id INTEGER PRIMARY KEY, project_id INTEGER REFERENCES projects(id), character TEXT,
     scope TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, sources TEXT NOT NULL DEFAULT '[]', ticket_id INTEGER,
     superseded_by INTEGER, embedding BLOB, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
   CREATE VIRTUAL TABLE memory_notes_fts USING fts5(text, content='memory_notes', content_rowid='id');
   CREATE TRIGGER memory_notes_ai AFTER INSERT ON memory_notes BEGIN
     INSERT INTO memory_notes_fts(rowid, text) VALUES (new.id, new.text); END;
   CREATE TRIGGER memory_notes_ad AFTER DELETE ON memory_notes BEGIN
     INSERT INTO memory_notes_fts(memory_notes_fts, rowid, text) VALUES ('delete', old.id, old.text); END;
   CREATE TRIGGER memory_notes_au AFTER UPDATE OF text ON memory_notes BEGIN
     INSERT INTO memory_notes_fts(memory_notes_fts, rowid, text) VALUES ('delete', old.id, old.text);
     INSERT INTO memory_notes_fts(rowid, text) VALUES (new.id, new.text); END;
   CREATE TABLE chunks (id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sessions(id), project_id INTEGER NOT NULL,
     first_event INTEGER NOT NULL, last_event INTEGER NOT NULL, text TEXT NOT NULL, embedding BLOB);
   CREATE INDEX chunks_by_session ON chunks(session_id, last_event);
   CREATE VIRTUAL TABLE chunks_fts USING fts5(text, content='chunks', content_rowid='id');
   CREATE TRIGGER chunks_ai AFTER INSERT ON chunks BEGIN INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text); END;
   CREATE TRIGGER chunks_ad AFTER DELETE ON chunks BEGIN
     INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text); END;`,
  `CREATE TABLE accounts (id INTEGER PRIMARY KEY, label TEXT NOT NULL, config_dir TEXT, cap INTEGER NOT NULL DEFAULT 90,
     enabled INTEGER NOT NULL DEFAULT 1, email TEXT, plan TEXT, created_at INTEGER NOT NULL);
   ALTER TABLE sessions ADD COLUMN account_id INTEGER;`,
  `ALTER TABLE accounts ADD COLUMN provider TEXT NOT NULL DEFAULT 'claude-code';
   ALTER TABLE sessions ADD COLUMN native_ids TEXT NOT NULL DEFAULT '{}';
   UPDATE sessions SET native_ids = json_object(provider, native_id) WHERE native_id IS NOT NULL;`,
  `ALTER TABLE tickets ADD COLUMN origin TEXT NOT NULL DEFAULT 'plan';
   ALTER TABLE sessions ADD COLUMN learned_event INTEGER NOT NULL DEFAULT 0;`,
  `CREATE TABLE meetings (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id), title TEXT NOT NULL,
     kind TEXT NOT NULL, host TEXT NOT NULL, participants TEXT NOT NULL, max_replies INTEGER NOT NULL DEFAULT 6,
     status TEXT NOT NULL, outcome TEXT, applied TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, ended_at INTEGER);
   CREATE TABLE meeting_messages (id INTEGER PRIMARY KEY, meeting_id INTEGER NOT NULL REFERENCES meetings(id),
     speaker TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
   CREATE INDEX meeting_messages_by_meeting ON meeting_messages(meeting_id, id);
   ALTER TABLE sessions ADD COLUMN meeting_id INTEGER;`,
  `ALTER TABLE tickets ADD COLUMN needs_design INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE tickets ADD COLUMN designer TEXT;
   ALTER TABLE tickets ADD COLUMN design_brief TEXT;`,
  `ALTER TABLE accounts ADD COLUMN retired INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE accounts ADD COLUMN api_key TEXT;`,
  `ALTER TABLE memory_notes ADD COLUMN origin TEXT NOT NULL DEFAULT 'auto';
   ALTER TABLE memory_notes ADD COLUMN author TEXT;
   ALTER TABLE memory_notes ADD COLUMN edited_at INTEGER;`,
  `CREATE TABLE playbook_revisions (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id),
     section TEXT NOT NULL, text TEXT NOT NULL, author TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL);
   CREATE INDEX playbook_by_section ON playbook_revisions(project_id, section, id);`,
  `ALTER TABLE tickets ADD COLUMN touches TEXT NOT NULL DEFAULT '[]';`,
  // The App command setting moves into each project's playbook (its Start command).
  `INSERT INTO playbook_revisions (project_id, section, text, author, reason, at)
     SELECT id, 'start', dev_command, 'Crewroom', 'Moved here from the App command setting', CAST(strftime('%s', 'now') AS INTEGER) * 1000
     FROM projects WHERE dev_command IS NOT NULL AND TRIM(dev_command) != '' AND instr(dev_command, char(10)) = 0 AND length(dev_command) <= 300
       AND NOT EXISTS (SELECT 1 FROM playbook_revisions r WHERE r.project_id = projects.id AND r.section = 'start');`,
  `ALTER TABLE inbox ADD COLUMN meeting_id INTEGER;
   CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE note_uses (note_id INTEGER NOT NULL, session_id INTEGER NOT NULL, ticket_id INTEGER, how TEXT NOT NULL, at INTEGER NOT NULL,
     PRIMARY KEY (note_id, session_id, how));
   CREATE INDEX note_uses_by_note ON note_uses(note_id);`,
  `ALTER TABLE tickets ADD COLUMN size TEXT;
   ALTER TABLE tickets ADD COLUMN handin TEXT;`,
  // Phase 2: an optional $ limit per day for pay-per-use accounts.
  `ALTER TABLE accounts ADD COLUMN daily_usd REAL;`,
  // Costs read turns by kind and time.
  `CREATE INDEX events_by_kind_ts ON events(kind, ts);`,
  // How QA tests the project: web, or also natively (ios / android).
  `ALTER TABLE projects ADD COLUMN testing TEXT NOT NULL DEFAULT 'web';`,
  // The lead marks tickets that need a check on a real phone (simulator or device).
  `ALTER TABLE tickets ADD COLUMN needs_native INTEGER NOT NULL DEFAULT 0;`,
  // "Always for this project" answers: a website to reach or a folder to read, per project.
  `CREATE TABLE permission_rules (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     kind TEXT NOT NULL, value TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE (project_id, kind, value));`,
  // Packages a change adds, as checked on npm at hand-in.
  `ALTER TABLE tickets ADD COLUMN packages TEXT;`,
  // How much agents ask: careful | balanced | handsoff.
  `ALTER TABLE projects ADD COLUMN safety TEXT NOT NULL DEFAULT 'balanced';`,
  `ALTER TABLE projects ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE chunks ADD COLUMN at INTEGER;
   UPDATE chunks SET at = (SELECT ts FROM events WHERE events.id = chunks.last_event);
   CREATE TABLE summaries (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id), kind TEXT NOT NULL, ref TEXT NOT NULL,
     period_start INTEGER NOT NULL, period_end INTEGER NOT NULL, text TEXT NOT NULL, embedding BLOB, created_at INTEGER NOT NULL,
     UNIQUE (project_id, kind, ref));
   CREATE VIRTUAL TABLE summaries_fts USING fts5(text, content='summaries', content_rowid='id');
   CREATE TRIGGER summaries_ai AFTER INSERT ON summaries BEGIN INSERT INTO summaries_fts(rowid, text) VALUES (new.id, new.text); END;
   CREATE TRIGGER summaries_ad AFTER DELETE ON summaries BEGIN
     INSERT INTO summaries_fts(summaries_fts, rowid, text) VALUES ('delete', old.id, old.text); END;
   CREATE TRIGGER summaries_au AFTER UPDATE OF text ON summaries BEGIN
     INSERT INTO summaries_fts(summaries_fts, rowid, text) VALUES ('delete', old.id, old.text);
     INSERT INTO summaries_fts(rowid, text) VALUES (new.id, new.text); END;`,
  // A project holds repos. Each project's folder, branch, GitHub repo, start command and testing move into one repo row,
  // and each ticket is tied to that repo. The old project columns stay as they were and are no longer read.
  `CREATE TABLE repos (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id), name TEXT NOT NULL, path TEXT NOT NULL,
     kind TEXT NOT NULL DEFAULT 'app', default_branch TEXT, github_repo TEXT, start_command TEXT, testing TEXT NOT NULL DEFAULT 'web',
     position INTEGER NOT NULL DEFAULT 0);
   CREATE INDEX repos_by_project ON repos(project_id, position, id);
   CREATE TABLE ticket_repos (ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE, repo_id INTEGER NOT NULL REFERENCES repos(id),
     position INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (ticket_id, repo_id));
   INSERT INTO repos (project_id, name, path, default_branch, github_repo, start_command, testing)
     SELECT id, name, path, default_branch, github_repo, dev_command, testing FROM projects;
   INSERT INTO ticket_repos (ticket_id, repo_id) SELECT t.id, r.id FROM tickets t JOIN repos r ON r.project_id = t.project_id;`,
  // A playbook page per repo: what was the project's playbook is its repo's page. No repo = the project page (what spans repos).
  `ALTER TABLE playbook_revisions ADD COLUMN repo_id INTEGER;
   UPDATE playbook_revisions SET repo_id = (SELECT id FROM repos WHERE project_id = playbook_revisions.project_id ORDER BY position, id LIMIT 1);`,
  // What a fresh worktree of a repo needs, and how its changes are checked (all set by the user).
  `ALTER TABLE repos ADD COLUMN copy_files TEXT NOT NULL DEFAULT '[]';
   ALTER TABLE repos ADD COLUMN setup_command TEXT;
   ALTER TABLE repos ADD COLUMN checks TEXT NOT NULL DEFAULT '[]';
   ALTER TABLE repos ADD COLUMN merging_deploys INTEGER NOT NULL DEFAULT 0;`,
  // Running the whole stack: the repos an app needs running, and what it is told about them.
  `ALTER TABLE repos ADD COLUMN runs_with TEXT NOT NULL DEFAULT '[]';
   ALTER TABLE repos ADD COLUMN app_env TEXT NOT NULL DEFAULT '[]';`,
  // A ticket across several repos has one PR per repo, merged one after the other.
  `ALTER TABLE ticket_repos ADD COLUMN pr INTEGER;
   ALTER TABLE ticket_repos ADD COLUMN merged_at INTEGER;
   UPDATE ticket_repos SET pr = (SELECT pr FROM tickets WHERE id = ticket_repos.ticket_id);`,
  // The CI checks of each PR's last commit, as last read from GitHub.
  'ALTER TABLE ticket_repos ADD COLUMN checks TEXT;',
  // What teammates wrote on each PR that its dev was sent to answer.
  'ALTER TABLE ticket_repos ADD COLUMN comments TEXT;',
  // Whether the teammates GitHub asks to approve each PR did.
  'ALTER TABLE ticket_repos ADD COLUMN approval TEXT;',
  // A repo on GitLab: its host.
  'ALTER TABLE repos ADD COLUMN host TEXT;',
];

export function openDb(file: string): Db {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  const version = db.pragma('user_version', { simple: true }) as number;
  // Before an existing database is updated, keep one copy of it as it was (the newest update replaces the last copy).
  if (version > 0 && version < migrations.length && file !== ':memory:') {
    const copy = `${file}.before-update`;
    fs.rmSync(copy, { force: true });
    db.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
  }
  for (let v = version; v < migrations.length; v++) {
    db.transaction(() => {
      db.exec(migrations[v]);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
  return db;
}
