import { useState } from 'react';
import type { Character } from '../../../shared/types';

/** Start a plan: pick the lead, describe the work. The lead proposes tickets for you to approve. */
export function PlanDialog({ characters, onStart, onCancel }: {
  characters: Character[];
  onStart: (lead: string, spec: string) => void;
  onCancel: () => void;
}) {
  const runnable = characters.filter((c) => !c.unsupported);
  const leads = [...runnable.filter((c) => c.roles.includes('lead')), ...runnable.filter((c) => !c.roles.includes('lead'))];
  const devs = runnable.filter((c) => c.roles.includes('dev'));
  const [lead, setLead] = useState(leads[0]?.name ?? '');
  const [spec, setSpec] = useState('');
  return (
    <div className="new-session">
      <h1>New plan</h1>
      <label className="field">Lead
        <select value={lead} onChange={(e) => setLead(e.target.value)}>
          {leads.map((c) => <option key={c.name} value={c.name}>{c.name}{c.roles.includes('lead') ? '' : ' (not a lead by role)'}</option>)}
        </select>
      </label>
      <label className="field">What should the team build?
        <textarea className="spec" value={spec} onChange={(e) => setSpec(e.target.value)} autoFocus
          placeholder="Describe the feature or paste a spec. The lead reads the code and splits it into tickets." />
      </label>
      <div className="note">
        The lead can assign tickets to: {devs.length ? devs.map((c) => c.name).join(', ') : 'nobody yet (add roles: [dev] to a character)'}.
        Nothing runs until you approve the plan.
      </div>
      <div className="row-actions">
        <button className="primary" disabled={!lead || !spec.trim() || !devs.length} onClick={() => onStart(lead, spec)}>Start planning</button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}
