import { useState } from 'react';
import type { Character } from '../../../shared/types';

export function NewSessionDialog({ characters, onStart, onCancel }: {
  characters: Character[];
  onStart: (character: string, prompt: string) => void;
  onCancel: () => void;
}) {
  const runnable = characters.filter((c) => !c.unsupported);
  const [character, setCharacter] = useState(runnable[0]?.name ?? '');
  const [prompt, setPrompt] = useState('');
  return (
    <div className="new-session">
      <h1>New session</h1>
      <select value={character} onChange={(e) => setCharacter(e.target.value)} aria-label="Character">
        {characters.map((c) => (
          <option key={c.name} value={c.name} disabled={c.unsupported}>
            {c.name}{c.unsupported ? ` (${c.tool} comes in a later stage)` : ''}
          </option>
        ))}
      </select>
      <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="What should they work on?" aria-label="First message" autoFocus />
      <div style={{ display: 'flex', gap: 8 }}>
        <button className="primary" disabled={!character || !prompt.trim()} onClick={() => onStart(character, prompt)}>Start session</button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}
