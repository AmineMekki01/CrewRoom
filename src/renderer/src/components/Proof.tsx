import { useState } from 'react';
import type { ProofLink } from '../../../shared/types';

/** A proof file from Crewroom's evidence folder, served by the app's crewroom-proof protocol. */
export const proofSrc = (p: ProofLink) => `crewroom-proof://proof${encodeURI(p.local)}`;

/** Screenshots as thumbnails (click to enlarge) and videos with controls. */
export function ProofStrip({ proofs }: { proofs: ProofLink[] }) {
  const [open, setOpen] = useState<ProofLink | null>(null);
  if (!proofs.length) return null;
  return (
    <>
      <div className="proof-strip">
        {proofs.map((p) => p.kind === 'image'
          ? <button key={p.local} className="proof-thumb" onClick={() => setOpen(p)} title={p.name}><img src={proofSrc(p)} alt={p.name} /></button>
          : <video key={p.local} className="proof-video" src={proofSrc(p)} controls preload="metadata" title={p.name} />)}
      </div>
      {open && (
        <div className="proof-lightbox" role="dialog" aria-label={open.name} onClick={() => setOpen(null)}>
          <img src={proofSrc(open)} alt={open.name} />
          <span className="note">{open.name} · click to close</span>
        </div>
      )}
    </>
  );
}
