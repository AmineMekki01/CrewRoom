import fs from 'node:fs';
import path from 'node:path';
import type { Db } from './db';
import { turnRows, type TurnRow } from '../crew/cost';
import type { Approval, Feature, InboxItem, PrCheck, PrComment, PermissionRule, InboxKind, Message, Project, Proposal, Repo, RepoDraft, Role, Session, StoredEvent, SwarmEvent, Ticket, TicketDraft, TicketPart, Provider, Meeting, MeetingKind, MeetingMessage } from '../../shared/types';

type Row = Record<string, any>;

const toRepo = (r: Row): Repo => ({
  id: r.id, projectId: r.project_id, name: r.name, path: r.path, kind: r.kind, defaultBranch: r.default_branch,
  githubRepo: r.github_repo, host: r.host ?? null, startCommand: r.start_command, testing: r.testing, position: r.position,
  copyFiles: JSON.parse(r.copy_files ?? '[]'), setupCommand: r.setup_command ?? null, checks: JSON.parse(r.checks ?? '[]'), mergingDeploys: !!r.merging_deploys,
  runsWith: JSON.parse(r.runs_with ?? '[]'), appEnv: JSON.parse(r.app_env ?? '[]'),
});
const repoColumns = { name: 'name', kind: 'kind', defaultBranch: 'default_branch', githubRepo: 'github_repo', host: 'host', startCommand: 'start_command', testing: 'testing',
  copyFiles: 'copy_files', setupCommand: 'setup_command', checks: 'checks', mergingDeploys: 'merging_deploys', runsWith: 'runs_with', appEnv: 'app_env' } as const;
/** Tickets with the repo each belongs to. */
const TICKETS = `SELECT *, (SELECT json_group_array(json_object('repoId', repo_id, 'pr', pr, 'mergedAt', merged_at, 'checks', json(checks), 'comments', json(comments), 'approval', approval))
  FROM (SELECT repo_id, pr, merged_at, checks, comments, approval FROM ticket_repos WHERE ticket_id = tickets.id ORDER BY position, rowid)) AS parts FROM tickets`;
const toTicket = (r: Row, parts: TicketPart[] = JSON.parse(r.parts)): Ticket => ({
  id: r.id, projectId: r.project_id, repoId: parts[0]?.repoId ?? null, parts, title: r.title, spec: r.spec, acceptance: JSON.parse(r.acceptance),
  dependsOn: JSON.parse(r.depends_on), assignee: r.assignee, status: r.status, notes: r.notes, branch: r.branch,
  worktree: r.worktree, port: r.port, issue: r.issue, pr: r.pr, reviewer: r.reviewer, qa: r.qa, failures: r.failures,
  verdicts: JSON.parse(r.verdicts), round: r.round, appRound: r.app_round, origin: r.origin ?? 'plan', needsDesign: !!r.needs_design, needsNative: !!r.needs_native, packages: r.packages ? JSON.parse(r.packages) : null, designer: r.designer ?? null, designBrief: r.design_brief ?? null, touches: JSON.parse(r.touches ?? '[]'), size: r.size ? JSON.parse(r.size) : null, handin: r.handin ? JSON.parse(r.handin) : null, createdAt: r.created_at, updatedAt: r.updated_at,
});
const ticketColumns = {
  title: 'title', spec: 'spec', acceptance: 'acceptance', assignee: 'assignee', status: 'status', notes: 'notes',
  branch: 'branch', worktree: 'worktree', port: 'port', dependsOn: 'depends_on',
  issue: 'issue', pr: 'pr', reviewer: 'reviewer', qa: 'qa', failures: 'failures', verdicts: 'verdicts', round: 'round', appRound: 'app_round',
  needsDesign: 'needs_design', needsNative: 'needs_native', packages: 'packages', designer: 'designer', designBrief: 'design_brief', touches: 'touches', size: 'size', handin: 'handin',
} as const;
type TicketPatch = Partial<Pick<Ticket, keyof typeof ticketColumns>>;
const toMeeting = (r: Row): Meeting => ({
  id: r.id, projectId: r.project_id, title: r.title, kind: r.kind, host: r.host, participants: JSON.parse(r.participants),
  maxReplies: r.max_replies, status: r.status, outcome: r.outcome ? JSON.parse(r.outcome) : null, applied: JSON.parse(r.applied),
  createdAt: r.created_at, endedAt: r.ended_at ?? null,
});
const toMessage = (r: Row): Message => ({
  id: r.id, projectId: r.project_id, ticketId: r.ticket_id, from: r.from_name, to: r.to_name, text: r.text, at: r.at, readAt: r.read_at,
});
const toInbox = (r: Row): InboxItem => ({
  id: r.id, projectId: r.project_id, kind: r.kind, sessionIds: JSON.parse(r.session_ids), ticketId: r.ticket_id,
  requestId: r.request_id, text: r.text, options: r.options ? JSON.parse(r.options) : null, answer: r.answer,
  createdAt: r.created_at, resolvedAt: r.resolved_at, meetingId: r.meeting_id ?? null,
});
const toProposal = (r: Row): Proposal => ({
  id: r.id, projectId: r.project_id, question: r.question, lead: r.lead, features: JSON.parse(r.features),
  picked: r.picked ? JSON.parse(r.picked) : null, status: r.status, createdAt: r.created_at,
});
const projectColumns = { maxConcurrent: 'max_concurrent', safety: 'safety' } as const;
const toSession = (r: Row): Session => ({
  id: r.id,
  projectId: r.project_id,
  character: r.character,
  provider: r.provider,
  nativeId: r.native_id,
  nativeIds: JSON.parse(r.native_ids ?? '{}'),
  model: r.model,
  status: r.status,
  title: r.title,
  role: r.role,
  ticketId: r.ticket_id,
  cwd: r.cwd,
  accountId: r.account_id ?? null,
  learnedEvent: r.learned_event ?? 0,
  meetingId: r.meeting_id ?? null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const sessionColumns = { nativeId: 'native_id', model: 'model', status: 'status', title: 'title', accountId: 'account_id', provider: 'provider', learnedEvent: 'learned_event' } as const;

export class Store {
  constructor(readonly db: Db) {}

  private toProject = (r: Row): Project => ({
    id: r.id, path: r.path, name: r.name, createdAt: r.created_at, maxConcurrent: r.max_concurrent, safety: r.safety ?? 'balanced',
    repos: (this.db.prepare('SELECT * FROM repos WHERE project_id = ? ORDER BY position, id').all(r.id) as Row[]).map(toRepo),
  });

  /** The project at this folder, made with its repos (the folder itself when none are given) if it's new. */
  private projectAt(dir: string, name: string, hidden: 0 | 1, repos?: RepoDraft[]): Project {
    return this.db.transaction(() => {
      const made = this.db.prepare('INSERT OR IGNORE INTO projects (path, name, created_at, hidden) VALUES (?, ?, ?, ?)').run(dir, name, Date.now(), hidden);
      const row = this.db.prepare('SELECT * FROM projects WHERE path = ?').get(dir) as Row;
      if (made.changes) for (const r of repos?.length ? repos : [{ path: dir, name, kind: 'app' as const }]) this.addRepo(row.id, r);
      return this.toProject(row);
    })();
  }

  /** `repos`: the git folders inside `dir` to work on; without them the folder itself is the one repo. */
  addProject(dir: string, repos?: RepoDraft[]): Project {
    return this.projectAt(dir, path.basename(dir), 0, repos);
  }

  getProject(id: number): Project | undefined {
    const r = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Row | undefined;
    return r && this.toProject(r);
  }

  /** Deletes the project and all its sessions and history from the app (never touches the folder). */
  removeProject(id: number): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM chunks WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM summaries WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM permission_rules WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM meeting_messages WHERE meeting_id IN (SELECT id FROM meetings WHERE project_id = ?)').run(id);
      this.db.prepare('DELETE FROM meetings WHERE project_id = ?').run(id);
      this.db.prepare("DELETE FROM memory_notes WHERE project_id = ? AND scope = 'project'").run(id);
      this.db.prepare('DELETE FROM playbook_revisions WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM events WHERE session_id IN (SELECT id FROM sessions WHERE project_id = ?)').run(id);
      this.db.prepare('DELETE FROM note_uses WHERE session_id IN (SELECT id FROM sessions WHERE project_id = ?)').run(id);
      this.db.prepare('DELETE FROM sessions WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM tickets WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM repos WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM messages WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM inbox WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM proposals WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    })();
  }

  /** The chief's home (spec 2026-12-02): a hidden project row for its sessions, never listed with the others. */
  homeProject(dir: string): Project {
    fs.mkdirSync(dir, { recursive: true });
    return this.projectAt(dir, 'Chief', 1);
  }

  listProjects(): Project[] {
    return (this.db.prepare('SELECT * FROM projects WHERE hidden = 0 ORDER BY name').all() as Row[]).map(this.toProject);
  }

  updateProject(id: number, patch: Partial<Pick<Project, 'maxConcurrent' | 'safety'>>): Project {
    for (const [k, v] of Object.entries(patch)) {
      this.db.prepare(`UPDATE projects SET ${projectColumns[k as keyof typeof projectColumns]} = ? WHERE id = ?`).run(v, id);
    }
    return this.getProject(id)!;
  }

  private repoRow(id: number): Row {
    const r = this.db.prepare('SELECT * FROM repos WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw new Error(`No repo #${id}.`);
    return r;
  }

  /** A repo's name goes into folders, chips and PR titles: short, and one of a kind in its project. */
  private checkRepoName(projectId: number, name: string, exceptId?: number): void {
    if (!/^[\w.-]{1,40}$/.test(name)) throw new Error('A repo name is letters, digits, dots, dashes or underscores (up to 40).');
    const taken = this.db.prepare('SELECT id FROM repos WHERE project_id = ? AND LOWER(name) = LOWER(?)').get(projectId, name) as Row | undefined;
    if (taken && taken.id !== exceptId) throw new Error(`This project already has a repo named ${name}.`);
  }

  addRepo(projectId: number, r: RepoDraft): Project {
    // The first repo of a project takes the project's own name as it is (a folder name can hold spaces).
    const first = !this.db.prepare('SELECT 1 FROM repos WHERE project_id = ?').get(projectId);
    if (!first) this.checkRepoName(projectId, r.name);
    if (this.db.prepare('SELECT 1 FROM repos WHERE project_id = ? AND path = ?').get(projectId, r.path)) throw new Error(`${r.path} is already in this project.`);
    const { n } = this.db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS n FROM repos WHERE project_id = ?').get(projectId) as { n: number };
    this.db.prepare('INSERT INTO repos (project_id, name, path, kind, position) VALUES (?, ?, ?, ?, ?)').run(projectId, r.name, r.path, r.kind, n);
    return this.getProject(projectId)!;
  }

  /** Changes one repo and returns its project. */
  updateRepo(id: number, patch: Partial<Omit<Repo, 'id' | 'projectId' | 'path' | 'position'>>): Project {
    const row = this.repoRow(id);
    if (patch.name != null) this.checkRepoName(row.project_id, patch.name, id);
    for (const [k, v] of Object.entries(patch)) {
      this.db.prepare(`UPDATE repos SET ${repoColumns[k as keyof typeof repoColumns]} = ? WHERE id = ?`).run(Array.isArray(v) ? JSON.stringify(v) : typeof v === 'boolean' ? Number(v) : v, id);
    }
    return this.getProject(row.project_id)!;
  }

  /** Takes a repo out of its project (never touches the folder). One with tickets stays: their history points at it. */
  removeRepo(id: number): Project {
    const row = this.repoRow(id);
    if (this.db.prepare('SELECT 1 FROM ticket_repos WHERE repo_id = ?').get(id)) throw new Error(`${row.name} has tickets, so it stays in the project.`);
    if ((this.db.prepare('SELECT COUNT(*) AS n FROM repos WHERE project_id = ?').get(row.project_id) as { n: number }).n === 1) throw new Error(`${row.name} is the project's only repo.`);
    this.db.prepare('DELETE FROM playbook_revisions WHERE repo_id = ?').run(id);
    // No other repo runs with it any more.
    for (const o of this.getProject(row.project_id)!.repos) {
      if (o.runsWith.includes(id)) this.db.prepare('UPDATE repos SET runs_with = ? WHERE id = ?').run(JSON.stringify(o.runsWith.filter((x) => x !== id)), o.id);
    }
    this.db.prepare('DELETE FROM repos WHERE id = ?').run(id);
    return this.getProject(row.project_id)!;
  }

  /** Sets the repos a ticket changes, in merge order (nearly always one). */
  setTicketRepos(ticketId: number, repoIds: number[]): Ticket {
    const t = this.getTicket(ticketId)!;
    const all = this.getProject(t.projectId)!.repos;
    const mine = [...new Set(repoIds)].map((id) => {
      const repo = all.find((r) => r.id === id);
      if (!repo) throw new Error('That repo is not in this project.');
      return repo;
    });
    if (!mine.length) throw new Error('A ticket changes at least one repo.');
    const local = mine.length > 1 && mine.find((r) => !r.githubRepo);
    if (local) throw new Error(`a ticket across several repos opens one PR per repo, and ${local.name} has no GitHub remote. Make it one ticket per repo instead.`);
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM ticket_repos WHERE ticket_id = ?').run(ticketId);
      mine.forEach((repo, i) => this.db.prepare('INSERT INTO ticket_repos (ticket_id, repo_id, position) VALUES (?, ?, ?)').run(ticketId, repo.id, i));
      this.db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(Date.now(), ticketId);
    })();
    return this.getTicket(ticketId)!;
  }

  /** A ticket's PR in one of its repos, and when that PR merged. */
  setPart(ticketId: number, repoId: number, patch: { pr?: number | null; mergedAt?: number | null; checks?: PrCheck[] | null; comments?: PrComment[] | null; approval?: Approval | null }): Ticket {
    if (patch.approval !== undefined) this.db.prepare('UPDATE ticket_repos SET approval = ? WHERE ticket_id = ? AND repo_id = ?').run(patch.approval, ticketId, repoId);
    if (patch.comments !== undefined) this.db.prepare('UPDATE ticket_repos SET comments = ? WHERE ticket_id = ? AND repo_id = ?').run(patch.comments && JSON.stringify(patch.comments), ticketId, repoId);
    if (patch.checks !== undefined) this.db.prepare('UPDATE ticket_repos SET checks = ? WHERE ticket_id = ? AND repo_id = ?').run(patch.checks && JSON.stringify(patch.checks), ticketId, repoId);
    if (patch.pr !== undefined) this.db.prepare('UPDATE ticket_repos SET pr = ? WHERE ticket_id = ? AND repo_id = ?').run(patch.pr, ticketId, repoId);
    if (patch.mergedAt !== undefined) this.db.prepare('UPDATE ticket_repos SET merged_at = ? WHERE ticket_id = ? AND repo_id = ?').run(patch.mergedAt, ticketId, repoId);
    return this.getTicket(ticketId)!;
  }

  /** Adds a lead's ticket plan in one transaction, resolving dependency keys to ticket ids. */
  createTickets(projectId: number, drafts: TicketDraft[], origin: Ticket['origin'] = 'plan'): Ticket[] {
    return this.db.transaction(() => {
      const now = Date.now();
      const ids = new Map<string, number>();
      const repos = this.getProject(projectId)!.repos;
      const names = repos.map((r) => r.name).join(' or ');
      for (const d of drafts) {
        if (!d.repo?.trim() && repos.length > 1) throw new Error(`ticket "${d.key}": name its repo (repo): ${names}`);
        // Several names ("api, web") make a ticket across repos, merged in that order.
        const wanted = d.repo?.trim() ? [...new Set(d.repo.split(',').map((n) => n.trim().toLowerCase()).filter(Boolean))] : [repos[0].name.toLowerCase()];
        const mine = wanted.map((n) => {
          const repo = repos.find((r) => r.name.toLowerCase() === n);
          if (!repo) throw new Error(`ticket "${d.key}": no repo "${n}" in this project: ${names}`);
          return repo;
        });
        const local = mine.length > 1 && mine.find((r) => !r.githubRepo);
        if (local) throw new Error(`ticket "${d.key}": a ticket across several repos opens one PR per repo, and ${local.name} has no GitHub remote. Make it one ticket per repo instead.`);
        const { lastInsertRowid } = this.db
          .prepare(
            `INSERT INTO tickets (project_id, title, spec, acceptance, depends_on, assignee, status, origin, needs_design, needs_native, touches, created_at, updated_at)
             VALUES (?, ?, ?, ?, '[]', ?, 'planned', ?, ?, ?, ?, ?, ?)`,
          )
          .run(projectId, d.title, d.spec, JSON.stringify(d.acceptance), d.assignee, origin, d.needsDesign ? 1 : 0, d.needsNative ? 1 : 0, JSON.stringify(d.touches ?? []), now, now);
        ids.set(d.key, Number(lastInsertRowid));
        mine.forEach((repo, i) => this.db.prepare('INSERT INTO ticket_repos (ticket_id, repo_id, position) VALUES (?, ?, ?)').run(lastInsertRowid, repo.id, i));
      }
      for (const d of drafts) {
        const deps = d.dependsOn.map((k) => {
          const id = ids.get(k);
          if (id === undefined) throw new Error(`unknown dependency "${k}" in ticket "${d.key}"`);
          return id;
        });
        this.db.prepare('UPDATE tickets SET depends_on = ? WHERE id = ?').run(JSON.stringify(deps), ids.get(d.key));
      }
      return [...ids.values()].map((id) => this.getTicket(id)!);
    })();
  }

  getTicket(id: number): Ticket | undefined {
    const r = this.db.prepare(`${TICKETS} WHERE id = ?`).get(id) as Row | undefined;
    return r && toTicket(r);
  }

  listTickets(projectId: number): Ticket[] {
    return (this.db.prepare(`${TICKETS} WHERE project_id = ? ORDER BY id`).all(projectId) as Row[]).map((r) => toTicket(r));
  }

  updateTicket(id: number, patch: TicketPatch): Ticket {
    for (const [k, v] of Object.entries(patch)) {
      const col = ticketColumns[k as keyof typeof ticketColumns];
      this.db.prepare(`UPDATE tickets SET ${col} = ?, updated_at = ? WHERE id = ?`).run(Array.isArray(v) || (v !== null && typeof v === 'object') ? JSON.stringify(v) : typeof v === 'boolean' ? Number(v) : v, Date.now(), id);
    }
    return this.getTicket(id)!;
  }

  /** Deletes a ticket and drops it from the dependencies of the project's other tickets. */
  deleteTicket(id: number): void {
    const t = this.getTicket(id);
    if (!t) return;
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM tickets WHERE id = ?').run(id);
      for (const o of this.listTickets(t.projectId)) {
        if (o.dependsOn.includes(id)) this.updateTicket(o.id, { dependsOn: o.dependsOn.filter((d) => d !== id) });
      }
    })();
  }

  createSession(i: { projectId: number; character: string; title: string; role?: Role; ticketId?: number; cwd?: string; provider?: Provider; meetingId?: number }): Session {
    const now = Date.now();
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO sessions (project_id, character, provider, status, title, role, ticket_id, cwd, meeting_id, created_at, updated_at)
         VALUES (?, ?, ?, 'idle', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(i.projectId, i.character, i.provider ?? 'claude-code', i.title, i.role ?? 'dev', i.ticketId ?? null, i.cwd ?? null, i.meetingId ?? null, now, now);
    return this.getSession(Number(lastInsertRowid))!;
  }

  getSession(id: number): Session | undefined {
    const r = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Row | undefined;
    return r && toSession(r);
  }

  updateSession(id: number, patch: Partial<Pick<Session, 'nativeId' | 'model' | 'status' | 'title' | 'accountId' | 'provider' | 'learnedEvent'>>): Session {
    const keys = Object.keys(patch) as (keyof typeof sessionColumns)[];
    if (keys.length) {
      const sets = keys.map((k) => `${sessionColumns[k]} = @${k}`).join(', ');
      this.db.prepare(`UPDATE sessions SET ${sets} WHERE id = @id`).run({ ...patch, id });
      if (patch.nativeId) {
        // Remember the id per tool, so a session can go back to its conversation on another tool.
        const s = this.getSession(id)!;
        this.db.prepare('UPDATE sessions SET native_ids = ? WHERE id = ?').run(JSON.stringify({ ...s.nativeIds, [s.provider]: patch.nativeId }), id);
      }
      this.touch(id);
    }
    return this.getSession(id)!;
  }

  /** The newest session of a ticket in a role (the dev by default; reviewer and QA sessions share the ticket). */
  sessionForTicket(ticketId: number, role: Role = 'dev'): Session | undefined {
    const r = this.db.prepare('SELECT * FROM sessions WHERE ticket_id = ? AND role = ? ORDER BY id DESC LIMIT 1').get(ticketId, role) as Row | undefined;
    return r && toSession(r);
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

  addRule(projectId: number, kind: PermissionRule['kind'], value: string): void {
    this.db.prepare('INSERT OR IGNORE INTO permission_rules (project_id, kind, value, created_at) VALUES (?, ?, ?, ?)').run(projectId, kind, value, Date.now());
  }

  listRules(projectId: number): PermissionRule[] {
    return (this.db.prepare('SELECT * FROM permission_rules WHERE project_id = ? ORDER BY id').all(projectId) as Row[])
      .map((r) => ({ id: r.id, projectId: r.project_id, kind: r.kind, value: r.value, createdAt: r.created_at }));
  }

  removeRule(id: number): void {
    this.db.prepare('DELETE FROM permission_rules WHERE id = ?').run(id);
  }

  /** Answered permission requests of a project's sessions, newest first. */
  permissionAnswers(projectId: number, limit: number): { at: number; character: string; payload: string }[] {
    return this.db.prepare(`SELECT e.ts AS at, s.character, e.payload FROM events e JOIN sessions s ON s.id = e.session_id
      WHERE s.project_id = ? AND e.kind = 'permission' AND json_extract(e.payload, '$.decision') IS NOT NULL ORDER BY e.id DESC LIMIT ?`).all(projectId, limit) as { at: number; character: string; payload: string }[];
  }

  /** turn_done rows of a project's sessions (or of one account's), in order: what was spent (see cost.ts). */
  turnRows(o: { projectId?: number; accountId?: number; since?: number }): TurnRow[] {
    return turnRows(this.db, o);
  }

  listEvents(sessionId: number): StoredEvent[] {
    return (this.db.prepare('SELECT * FROM events WHERE session_id = ? ORDER BY id').all(sessionId) as Row[]).map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      ts: r.ts,
      event: JSON.parse(r.payload),
    }));
  }

  addMessage(m: { projectId: number; ticketId?: number | null; from: string; to: string; text: string }): Message {
    const { lastInsertRowid } = this.db
      .prepare('INSERT INTO messages (project_id, ticket_id, from_name, to_name, text, at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(m.projectId, m.ticketId ?? null, m.from, m.to, m.text, Date.now());
    return toMessage(this.db.prepare('SELECT * FROM messages WHERE id = ?').get(lastInsertRowid) as Row);
  }

  listMessages(projectId: number): Message[] {
    return (this.db.prepare('SELECT * FROM messages WHERE project_id = ? ORDER BY id').all(projectId) as Row[]).map(toMessage);
  }

  unreadFor(projectId: number, name: string): Message[] {
    return (
      this.db.prepare('SELECT * FROM messages WHERE project_id = ? AND to_name = ? AND read_at IS NULL ORDER BY id').all(projectId, name) as Row[]
    ).map(toMessage);
  }

  markRead(ids: number[]): void {
    const st = this.db.prepare('UPDATE messages SET read_at = ? WHERE id = ? AND read_at IS NULL');
    const now = Date.now();
    for (const id of ids) st.run(now, id);
  }

  getMessage(id: number): Message | undefined {
    const r = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Row | undefined;
    return r && toMessage(r);
  }

  /** An app setting (JSON text), or null when never set. */
  getSetting(key: string): string | null {
    return (this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  addInbox(i: { projectId: number; kind: InboxKind; sessionIds?: number[]; ticketId?: number | null; requestId?: string; text: string; options?: string[]; meetingId?: number | null }): InboxItem {
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO inbox (project_id, kind, session_ids, ticket_id, request_id, text, options, created_at, meeting_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(i.projectId, i.kind, JSON.stringify(i.sessionIds ?? []), i.ticketId ?? null, i.requestId ?? null, i.text,
        i.options?.length ? JSON.stringify(i.options) : null, Date.now(), i.meetingId ?? null);
    return this.getInbox(Number(lastInsertRowid))!;
  }

  getInbox(id: number): InboxItem | undefined {
    const r = this.db.prepare('SELECT * FROM inbox WHERE id = ?').get(id) as Row | undefined;
    return r && toInbox(r);
  }

  /** Open items, newest first; all projects when projectId is omitted. */
  openInbox(projectId?: number): InboxItem[] {
    const rows = projectId == null
      ? this.db.prepare('SELECT * FROM inbox WHERE resolved_at IS NULL ORDER BY id DESC').all()
      : this.db.prepare('SELECT * FROM inbox WHERE project_id = ? AND resolved_at IS NULL ORDER BY id DESC').all(projectId);
    return (rows as Row[]).map(toInbox);
  }

  resolveInbox(id: number, answer?: string): InboxItem {
    this.db.prepare('UPDATE inbox SET resolved_at = ?, answer = ? WHERE id = ? AND resolved_at IS NULL').run(Date.now(), answer ?? null, id);
    return this.getInbox(id)!;
  }

  addProposal(p: { projectId: number; question: string; lead: string; features: Feature[] }): Proposal {
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO proposals (project_id, question, lead, features, status, created_at) VALUES (?, ?, ?, ?, 'open', ?)")
      .run(p.projectId, p.question, p.lead, JSON.stringify(p.features), Date.now());
    return this.getProposal(Number(lastInsertRowid))!;
  }

  getProposal(id: number): Proposal | undefined {
    const r = this.db.prepare('SELECT * FROM proposals WHERE id = ?').get(id) as Row | undefined;
    return r && toProposal(r);
  }

  listProposals(projectId: number): Proposal[] {
    return (this.db.prepare('SELECT * FROM proposals WHERE project_id = ? ORDER BY id').all(projectId) as Row[]).map(toProposal);
  }

  closeProposal(id: number, status: 'accepted' | 'dismissed', picked: number[] = []): Proposal {
    this.db.prepare('UPDATE proposals SET status = ?, picked = ? WHERE id = ?').run(status, JSON.stringify(picked), id);
    return this.getProposal(id)!;
  }

  addMeeting(m: { projectId: number; title: string; kind: MeetingKind; host: string; participants: string[]; maxReplies: number }): Meeting {
    const r = this.db.prepare(`INSERT INTO meetings (project_id, title, kind, host, participants, max_replies, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`).run(m.projectId, m.title, m.kind, m.host, JSON.stringify(m.participants), m.maxReplies, Date.now());
    return this.getMeeting(Number(r.lastInsertRowid))!;
  }

  getMeeting(id: number): Meeting | undefined {
    const r = this.db.prepare('SELECT * FROM meetings WHERE id = ?').get(id) as Row | undefined;
    return r && toMeeting(r);
  }

  listMeetings(projectId: number): Meeting[] {
    return (this.db.prepare('SELECT * FROM meetings WHERE project_id = ? ORDER BY id DESC').all(projectId) as Row[]).map(toMeeting);
  }

  updateMeeting(id: number, patch: Partial<Pick<Meeting, 'status' | 'outcome' | 'applied' | 'endedAt'>>): Meeting {
    const m = this.getMeeting(id)!;
    const next = { ...m, ...patch };
    this.db.prepare('UPDATE meetings SET status = ?, outcome = ?, applied = ?, ended_at = ? WHERE id = ?')
      .run(next.status, next.outcome ? JSON.stringify(next.outcome) : null, JSON.stringify(next.applied), next.endedAt, id);
    return this.getMeeting(id)!;
  }

  addMeetingMessage(m: { meetingId: number; speaker: string; text: string }): MeetingMessage {
    const r = this.db.prepare('INSERT INTO meeting_messages (meeting_id, speaker, text, at) VALUES (?, ?, ?, ?)').run(m.meetingId, m.speaker, m.text, Date.now());
    return { id: Number(r.lastInsertRowid), meetingId: m.meetingId, speaker: m.speaker, text: m.text, at: Date.now() };
  }

  listMeetingMessages(meetingId: number): MeetingMessage[] {
    return (this.db.prepare('SELECT * FROM meeting_messages WHERE meeting_id = ? ORDER BY id').all(meetingId) as Row[])
      .map((r) => ({ id: r.id, meetingId: r.meeting_id, speaker: r.speaker, text: r.text, at: r.at }));
  }

  /** Sessions that were working (or waiting on a permission) when Crewroom last closed. */
  interruptedSessions(): number[] {
    return (this.db.prepare("SELECT id FROM sessions WHERE status IN ('running', 'waiting') ORDER BY id").all() as { id: number }[]).map((r) => r.id);
  }

  markRunningAsIdle(): number {
    return this.db.prepare("UPDATE sessions SET status = 'idle' WHERE status IN ('running', 'waiting', 'stopped')").run().changes;
  }

  // Strictly later than every session in the project, so "most recently updated" holds within one millisecond.
  private touch(id: number): void {
    this.db
      .prepare(
        `UPDATE sessions SET updated_at = MAX(?, (SELECT MAX(o.updated_at) FROM sessions o WHERE o.project_id = sessions.project_id) + 1)
         WHERE id = ?`,
      )
      .run(Date.now(), id);
  }
}
