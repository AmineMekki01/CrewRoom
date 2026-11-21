import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function ensure(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export const swarmHome = (): string =>
  ensure(process.env.CREWROOM_HOME ?? path.join(os.homedir(), '.crewroom'));
export const dbPath = (): string => path.join(swarmHome(), 'swarm.db');
export const charactersDir = (): string => ensure(path.join(swarmHome(), 'characters'));
