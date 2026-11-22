import { useState } from 'react';
import type { Character } from '../../../shared/types';

/**
 * Start work: from a spec (the lead splits it into tickets) or Improve (the lead and helpers explore the app and
 * propose ranked features for you to pick). Nothing runs on the code until you approve a plan.
 */
export function PlanDialog({ characters, onStart, onImprove, onCancel }: {
  characters: Character[];
  onStart: (lead: string, spec: string) => void;
  onImprove: (lead: string, helpers: string[], question: string) => void;
  onCancel: () => void;
}) {
  const runnable = characters.filter((c) => !c.unsupported);
  const leads = [...runnable.filter((c) => c.roles.includes('lead')), ...runnable.filter((c) => !c.roles.includes('lead'))];
  const devs = runnable.filter((c) => c.roles.includes('dev'));
  const [mode, setMode] = useState<'spec' | 'improve'>('spec');
  const [lead, setLead] = useState(leads[0]?.name ?? '');
  const [text, setText] = useState('');
  const [helpers, setHelpers] = useState<string[]>([]);
  const toggle = (n: string) => setHelpers((h) => (h.includes(n) ? h.filter((x) => x !== n) : h.length < 3 ? [...h, n] : h));

  return (
    <div className="new-session">
      <h1>New plan</h1>
      <div className="segmented" role="tablist">
        <button role="tab" aria-selected={mode === 'spec'} className={mode === 'spec' ? 'on' : ''} onClick={() => setMode('spec')}>From a spec</button>
        <button role="tab" aria-selected={mode === 'improve'} className={mode === 'improve' ? 'on' : ''} onClick={() => setMode('improve')}>Improve the app</button>
      </div>
      <label className="field">Lead
        <select value={lead} onChange={(e) => { setLead(e.target.value); setHelpers((h) => h.filter((x) => x !== e.target.value)); }}>
          {leads.map((c) => <option key={c.name} value={c.name}>{c.name}{c.roles.includes('lead') ? '' : ' (not a lead by role)'}</option>)}
        </select>
      </label>
      {mode === 'improve' && (
        <div className="field">Helpers (up to 3) explore the app too and send their ideas to {lead || 'the lead'}
          <div className="chips">
            {runnable.filter((c) => c.name !== lead).map((c) => (
              <button key={c.name} className={`chip ${helpers.includes(c.name) ? 'on' : ''}`} onClick={() => toggle(c.name)} aria-pressed={helpers.includes(c.name)}>{c.name}</button>
            ))}
          </div>
        </div>
      )}
      <label className="field">{mode === 'spec' ? 'What should the team build?' : 'What do you want to improve?'}
        <textarea className="spec" value={text} onChange={(e) => setText(e.target.value)} autoFocus
          placeholder={mode === 'spec'
            ? 'Describe the feature or paste a spec. The lead reads the code and splits it into tickets.'
            : 'An open question, e.g. "How can we make this app better for people who take a lot of quick notes?"'} />
      </label>
      <div className="note">
        {mode === 'spec'
          ? <>The lead can assign tickets to: {devs.length ? devs.map((c) => c.name).join(', ') : 'nobody yet (add roles: [dev] to a character)'}. Nothing runs until you approve the plan.</>
          : <>They only read and explore, never edit. You get a ranked list of features and pick which ones to plan.</>}
      </div>
      <div className="row-actions">
        {mode === 'spec'
          ? <button className="primary" disabled={!lead || !text.trim() || !devs.length} onClick={() => onStart(lead, text)}>Start planning</button>
          : <button className="primary" disabled={!lead || !text.trim()} onClick={() => onImprove(lead, helpers, text)}>Start exploring</button>}
        <button onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}
