import { useState } from 'react';
import type { RepoChoice, RepoDraft, RepoKind } from '../../../shared/types';

export const KINDS: { id: RepoKind; label: string; hint: string }[] = [
  { id: 'app', label: 'App', hint: 'Something people open: a web or phone frontend' },
  { id: 'service', label: 'Service', hint: 'A backend: an API, an AI service' },
  { id: 'library', label: 'Library', hint: 'Shared code other repos use' },
  { id: 'config', label: 'Config', hint: 'Deployment or pipelines: Helm, ArgoCD, Jenkins' },
];

const tidy = (p: string) => p.replace(/^\/Users\/[^/]+/, '~');

/** The folder you picked holds git repos: choose the ones that make up the project, and what each one is. */
export function RepoPickDialog({ choice, onAdd, onCancel }: { choice: RepoChoice; onAdd: (repos: RepoDraft[]) => void; onCancel: () => void }) {
  const [rows, setRows] = useState(choice.repos.map((r) => ({ ...r, on: true })));
  const set = (i: number, patch: Partial<(typeof rows)[number]>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const picked = rows.filter((r) => r.on);
  const names = picked.map((r) => r.name.trim().toLowerCase());
  const problem = picked.some((r) => !/^[\w.-]{1,40}$/.test(r.name.trim())) ? 'A repo name is letters, digits, dots, dashes or underscores.'
    : new Set(names).size !== names.length ? 'Two repos have the same name.' : null;
  return (
    <div className="new-session repo-pick">
      <h1>Add {choice.dir.split('/').pop()}</h1>
      <div className="note">{tidy(choice.dir)} holds {rows.length} git repo{rows.length === 1 ? '' : 's'}. Pick the ones that make up this project. You can add or remove repos later in Project settings.</div>
      <ul className="repo-rows">
        {rows.map((r, i) => (
          <li key={r.path} className={r.on ? '' : 'off'}>
            <input type="checkbox" checked={r.on} onChange={(e) => set(i, { on: e.target.checked })} aria-label={`Include ${r.name}`} />
            <input className="repo-name" value={r.name} disabled={!r.on} onChange={(e) => set(i, { name: e.target.value })} aria-label={`Name of ${r.path.split('/').pop()}`} />
            <select value={r.kind} disabled={!r.on} onChange={(e) => set(i, { kind: e.target.value as RepoKind })} aria-label={`Kind of ${r.name}`} title={KINDS.find((k) => k.id === r.kind)!.hint}>
              {KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
            </select>
            <span className="note path">{tidy(r.path)}</span>
          </li>
        ))}
      </ul>
      {problem && <div className="error-row" role="alert">{problem}</div>}
      <div className="row-actions">
        <button className="primary" disabled={!picked.length || !!problem} onClick={() => onAdd(picked.map((r) => ({ path: r.path, name: r.name.trim(), kind: r.kind })))}>
          Add project with {picked.length} repo{picked.length === 1 ? '' : 's'}
        </button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}
