import { useEffect, useRef, useState } from 'react';
import { sameModelReviewers } from '../../../shared/review';
import type { Character } from '../../../shared/types';
import { fromTemplate, TEMPLATES, type CrewStatus } from '../../../shared/crew';
import { personalityFor } from '../../../shared/characterCopy';
import { Avatar } from './Avatar';
import { Icon } from './Icon';
import { modelName, useModels } from './SettingsView';
import { swarm } from '../api';

const TOOL: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode' };
const message = (e: unknown) => String((e as Error).message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/** The crew (spec §25): who they are and what each is doing; a character's page holds their work, chat, memory and settings. */
export function CrewView({ characters, status, onOpen, onCreated }: {
  characters: Character[]; status: Record<string, CrewStatus>; onOpen: (name: string) => void; onCreated: (name: string) => void;
}) {
  const models = useModels();
  const [adding, setAdding] = useState(false);
  return (
    <div className="page">
      <div className="page-head">
        <h1>Crew</h1>
        <span className="note">Who builds, reviews, tests and designs. Their work, chat, memory and settings live on their page.</span>
        <span className="grow" />
        <button className="primary" onClick={() => setAdding(true)}><Icon name="plus" size={16} /> New character</button>
      </div>
      <div className="crew-grid">
        {characters.map((c) => {
          const st = status[c.name];
          return (
            <button key={c.name} className="crew-card" onClick={() => onOpen(c.name)}>
              <span className="crew-card-head">
                <Avatar name={c.name} />
                <span className="crew-card-name"><b>{c.name}</b>
                  <span className="note">{c.roles.join(', ')} · {TOOL[c.tool]}{c.model ? ` ${modelName(models[c.tool], c.model)}` : ''}</span></span>
              </span>
              <span className="crew-card-doing"><span className={`dot ${st?.state ?? 'idle'}`} aria-hidden />{c.unsupported ? `${c.tool} isn't available yet` : st?.doing ?? 'Free'}</span>
            </button>
          );
        })}
      </div>
      {sameModelReviewers(characters).map((s) => (
        <div key={s.reviewer} className="callout small">
          {s.reviewer} reviews on the same tool and model as {s.devs.join(' and ')}: the same model tends to miss the same mistakes. If you can, put {s.reviewer} on another provider (on {s.reviewer}'s page).
        </div>
      ))}
      <button className="linkish" style={{ alignSelf: 'flex-start' }} onClick={() => swarm.openCharactersFolder()}>Open the characters folder</button>
      {adding && <NewCharacterDialog characters={characters} onClose={() => setAdding(false)} onCreated={(n) => { setAdding(false); onCreated(n); }} />}
    </div>
  );
}

/**
 * A new character from a template, or a copy of one (Duplicate): everything filled in but the name, which is permanent.
 */
export function NewCharacterDialog({ characters, copyOf, copyAccount, onClose, onCreated }: {
  characters: Character[]; copyOf?: Character; /** The copied character's account pin, resolved to an id. */ copyAccount?: number | null;
  onClose: () => void; onCreated: (name: string) => void;
}) {
  // A native modal dialog: focus stays inside, Escape closes it, the page behind is inert, focus returns after.
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    ref.current?.showModal();
    return () => back?.focus?.();
  }, []);
  const [tpl, setTpl] = useState('dev');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const preview = copyOf ? personalityFor(copyOf.personality, copyOf.name, name.trim() || copyOf.name) : fromTemplate(tpl, name.trim() || 'They').personality;
  const create = async () => {
    const n = name.trim();
    try {
      if (characters.some((c) => c.name.toLowerCase() === n.toLowerCase())) throw new Error(`There is already a character called ${n}.`);
      if (copyOf) {
        await swarm.saveCharacter({ name: n, tool: copyOf.tool, model: copyOf.model, chatModel: copyOf.chatModel, roles: copyOf.roles,
          personality: personalityFor(copyOf.personality, copyOf.name, n), account: copyAccount ?? null, backup: copyOf.backup ?? null, returnToMain: copyOf.returnToMain });
      } else {
        const t = fromTemplate(tpl, n);
        await swarm.saveCharacter({ name: n, tool: t.tool, model: t.model, roles: t.roles, personality: t.personality });
      }
      onCreated(n);
    } catch (e) { setError(message(e)); }
  };
  return (
    <dialog ref={ref} className="dialog" aria-label={copyOf ? `Duplicate ${copyOf.name}` : 'New character'}
      onCancel={(e) => { e.preventDefault(); onClose(); }} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <form className="dialog-form" onSubmit={(e) => { e.preventDefault(); void create(); }}>
        <div className="dialog-head">
          <div>
            <h2>{copyOf ? `Duplicate ${copyOf.name}` : 'New character'}</h2>
            <p className="note">{copyOf ? 'Same settings and personality, a new name, no history.' : 'Start from a template: everything is filled in but the name. Change anything after.'}</p>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close"><Icon name="close" /></button>
        </div>
        {!copyOf && (
          <div className="template-grid" role="group" aria-label="Template">
            {TEMPLATES.map((t) => (
              <button key={t.id} type="button" aria-pressed={tpl === t.id} className={`template ${tpl === t.id ? 'on' : ''}`} onClick={() => setTpl(t.id)}>
                <b>{t.name}</b><span className="note">{t.roles.join(', ')}</span><span>{t.blurb}</span>
              </button>
            ))}
          </div>
        )}
        <label className="field">Name
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Sara" autoFocus />
          <span className="note">Names are permanent: sessions, tickets and memory use them.</span>
        </label>
        {preview && <div className="field">Personality<p className="preview">{preview}</p></div>}
        {error && <div className="error-row" role="alert">{error}</div>}
        <div className="settings-actions end">
          <button type="button" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={!name.trim()}>{copyOf ? 'Create copy' : 'Create character'}</button>
        </div>
      </form>
    </dialog>
  );
}
