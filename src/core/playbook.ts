import type { Db } from './db';
import { SECTIONS, type PlaybookRevision, type SectionId } from '../shared/playbook';

export { SECTIONS };

/**
 * The project playbook: how the crew works on this project, written and kept up to date by the agents themselves.
 * No fixed format beyond a few plain sections, so it fits a web app, a data pipeline, notebooks or a folder of scripts.
 */

const MAX_TEXT = 4000;


interface Row { id: number; project_id: number; section: SectionId; text: string; author: string; reason: string; at: number }
const toRevision = (r: Row): PlaybookRevision => ({ id: r.id, projectId: r.project_id, section: r.section, text: r.text, author: r.author, reason: r.reason, at: r.at });

export class Playbook {
  constructor(private db: Db) {}

  /** The text in use: the latest version of each section that has one, in section order. */
  get(projectId: number): PlaybookRevision[] {
    const rows = this.db.prepare(`SELECT * FROM playbook_revisions r WHERE project_id = ? AND id = (
      SELECT MAX(id) FROM playbook_revisions WHERE project_id = r.project_id AND section = r.section)`).all(projectId) as Row[];
    const order = SECTIONS.map((s) => s.id as string);
    return rows.map(toRevision).filter((r) => r.text).sort((a, b) => order.indexOf(a.section) - order.indexOf(b.section));
  }

  isEmpty(projectId: number): boolean {
    return this.get(projectId).length === 0;
  }

  /** A new version of one section, with who changed it and why. The same text again records nothing. */
  update(projectId: number, section: string, text: string, author: string, reason: string): PlaybookRevision {
    if (!SECTIONS.some((s) => s.id === section)) throw new Error(`no section "${section}": use one of ${SECTIONS.map((s) => s.id).join(', ')}`);
    const t = text.trim();
    if (t.length > MAX_TEXT) throw new Error(`keep a section under ${MAX_TEXT} characters: short steps and exact commands`);
    const now = this.history(projectId, section)[0];
    if (now && now.text === t) return now;
    const r = this.db.prepare('INSERT INTO playbook_revisions (project_id, section, text, author, reason, at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(projectId, section, t, author, reason.trim(), Date.now());
    return this.revision(Number(r.lastInsertRowid))!;
  }

  /** Every version of a section, newest first. */
  history(projectId: number, section: string): PlaybookRevision[] {
    return (this.db.prepare('SELECT * FROM playbook_revisions WHERE project_id = ? AND section = ? ORDER BY id DESC').all(projectId, section) as Row[]).map(toRevision);
  }

  revision(id: number): PlaybookRevision | undefined {
    const r = this.db.prepare('SELECT * FROM playbook_revisions WHERE id = ?').get(id) as Row | undefined;
    return r && toRevision(r);
  }

  /** Brings an older version back, as a new change by the user. */
  restore(projectId: number, revisionId: number): PlaybookRevision {
    const old = this.revision(revisionId);
    if (!old || old.projectId !== projectId) throw new Error('That version is not in this project.');
    return this.update(projectId, old.section, old.text, 'you', `Restored the version from ${new Date(old.at).toLocaleString()}`);
  }

  /** The playbook as it goes into an agent's instructions, with the rule to keep it right. */
  promptText(projectId: number): string {
    const now = this.get(projectId);
    const rule = 'When a step here turned out wrong or incomplete, or you had to work something out (an install, an environment, a flag, a data path), fix the playbook in the same turn with update_playbook: the whole corrected section and the reason. Keep it short: steps and exact commands.';
    if (!now.length) {
      return `## Project playbook\nThe playbook for this project is empty. Before your own task, work out how this project is set up, run and checked (read the README and config files, try the commands), then write each section with update_playbook (sections: ${SECTIONS.map((s) => `${s.id}: ${s.hint}`).join(' · ')}). The next agents rely on it.\n${rule}`;
    }
    const title = (id: string) => SECTIONS.find((s) => s.id === id)!.title;
    return `## Project playbook\nHow the crew works on this project, written by the crew. Follow it; it was right the last time someone checked.\n${rule}\n\n${now.map((s) => `### ${title(s.section)}\n${s.text}`).join('\n\n')}`;
  }
}
