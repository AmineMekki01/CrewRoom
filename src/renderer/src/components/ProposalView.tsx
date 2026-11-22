import { useState } from 'react';
import type { Proposal } from '../../../shared/types';

/** The ranked features from an Improve run. Tick the ones to build; they become the spec for a plan. */
export function ProposalView({ proposal, onAccept, onDismiss, onClose }: {
  proposal: Proposal;
  onAccept: (picked: number[], note: string) => void;
  onDismiss: () => void;
  onClose: () => void;
}) {
  const [picked, setPicked] = useState<number[]>([]);
  const [note, setNote] = useState('');
  const toggle = (i: number) => setPicked((p) => (p.includes(i) ? p.filter((x) => x !== i) : [...p, i].sort((a, b) => a - b)));
  return (
    <div className="proposal">
      <div className="board-head">
        <h1>{proposal.lead}'s proposal</h1>
        <button className="linkish" onClick={onClose}>Back to board</button>
      </div>
      {proposal.question && <div className="note">You asked: {proposal.question}</div>}
      <ol className="features">
        {proposal.features.map((f, i) => (
          <li key={i}>
            <label className={`feature ${picked.includes(i) ? 'on' : ''}`}>
              <input type="checkbox" checked={picked.includes(i)} onChange={() => toggle(i)} />
              <span className="feature-body">
                <span className="feature-title">{f.title} <span className={`tag effort-${f.effort}`}>{f.effort}</span></span>
                <span><b>Problem:</b> {f.problem}</span>
                <span><b>How:</b> {f.approach}</span>
                <span className="note"><b>Risks:</b> {f.risks}</span>
              </span>
            </label>
          </li>
        ))}
      </ol>
      <label className="field">Anything to add for the lead? (optional)
        <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder='e.g. "Keep it offline-first"' />
      </label>
      <div className="row-actions">
        <button className="primary" disabled={!picked.length} onClick={() => onAccept(picked, note)}>
          Plan {picked.length || ''} picked feature{picked.length === 1 ? '' : 's'}
        </button>
        <button onClick={onDismiss}>Dismiss proposal</button>
      </div>
    </div>
  );
}
