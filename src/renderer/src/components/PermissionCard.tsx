import type { PermissionRequest } from '../../../shared/types';
import { swarm } from '../api';
import { preview } from '../../../shared/preview';

export function PermissionCard({ r }: { r: PermissionRequest }) {
  return (
    <div className="perm" role="alert">
      <div>Wants to use <strong>{r.toolName}</strong></div>
      <code>{(({ text, truncated }) => text + (truncated ? '\n…' : ''))(preview(JSON.stringify(r.input, null, 2)))}</code>
      <div className="actions">
        <button className="primary" onClick={() => swarm.resolvePermission(r.requestId, 'allow')}>Allow</button>
        <button onClick={() => swarm.resolvePermission(r.requestId, 'deny')}>Deny</button>
      </div>
    </div>
  );
}
